"""Account-management helpers for SilentSuite Bridge."""

from __future__ import annotations

import hashlib
import logging
import os
import secrets
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import activity, config
from .local_cache import (
    CacheServerIdentityError,
    cache_server_identity,
    cached_user_server_identity,
    clear_cached_user,
    list_cached_users,
    require_cache_server_identity,
)
from .privacy_logging import bounded_exception_class
from .radicale.creds import CREDENTIALS_LOCK, Credentials
from .radicale.etesync_cache import account_maintenance, forget_etesync_user
from .radicale.storage import stop_sync_thread

_account_lock = threading.RLock()
_pending_cache_cleanups = set()
_account_epochs = {}
logger = logging.getLogger("silentsuite-bridge.accounts")


def _clear_cache_cleanup_marker(username, creds_path):
    if not creds_path:
        return
    with CREDENTIALS_LOCK:
        creds = Credentials(creds_path)
        if username in creds.list_cache_cleanups():
            creds.clear_cache_cleanup(username)
            creds.save()


def _cache_cleanup_still_wanted(username, creds_path):
    """Recheck the durable marker; a sign-in from another process clears it."""
    if not creds_path:
        return True
    with CREDENTIALS_LOCK:
        return username in Credentials(creds_path).list_cache_cleanups()


def _schedule_deferred_cache_cleanup(username, *, creds_path=None):
    with _account_lock:
        epoch = _account_epochs.get(username, 0)
        cleanup_key = (username, epoch)
        if cleanup_key in _pending_cache_cleanups:
            return
        _pending_cache_cleanups.add(cleanup_key)

    def cleanup():
        try:
            while True:
                with _account_lock:
                    if _account_epochs.get(username, 0) != epoch:
                        return
                try:
                    with account_maintenance(username, timeout=1) as available:
                        if not available:
                            time.sleep(1)
                            continue
                        with _account_lock:
                            if _account_epochs.get(username, 0) != epoch:
                                return
                            if not _cache_cleanup_still_wanted(username, creds_path):
                                return
                            clear_cached_user(username)
                            _clear_cache_cleanup_marker(username, creds_path)
                            return
                except Exception as exc:
                    logger.warning(
                        "Deferred cache cleanup failed (%s); retrying",
                        bounded_exception_class(exc),
                    )
                    time.sleep(1)
        finally:
            with _account_lock:
                _pending_cache_cleanups.discard(cleanup_key)

    threading.Thread(
        target=cleanup,
        name="silentsuite-cache-cleanup",
        daemon=True,
    ).start()


def resume_pending_cache_cleanups(*, credentials=None):
    """Attempt durable cache deletions synchronously before startup may exit."""
    creds = credentials or Credentials()
    creds_path = getattr(creds, "filename", None)
    deferred = []
    for username in creds.list_cache_cleanups():
        try:
            with account_maintenance(username, timeout=1) as available:
                if not available:
                    deferred.append(username)
                    continue
                clear_cached_user(username)
                _clear_cache_cleanup_marker(username, creds_path)
        except Exception as exc:
            logger.warning(
                "Startup cache cleanup failed (%s); deferring",
                bounded_exception_class(exc),
            )
            deferred.append(username)
    for username in deferred:
        _schedule_deferred_cache_cleanup(username, creds_path=creds_path)
    return not deferred


@dataclass(frozen=True)
class AccountOperationResult:
    """Result for local account mutations."""

    username: str
    existed: bool
    sync_stopped: bool = True
    cache_cleared: bool = False
    cache_cleanup: str = "not_requested"
    dav_password: str | None = field(default=None, repr=False)


def _normalize_username(username: str) -> str:
    normalized = (username or "").strip()
    if not normalized:
        raise ValueError("Account username is required")
    return normalized


def _password_hash(password: str) -> tuple[str, str]:
    salt = os.urandom(32)
    password_hash = hashlib.pbkdf2_hmac(
        "sha256", password.encode(), salt, 600000,
    ).hex()
    return salt.hex(), password_hash


def _reload_credentials(credentials: Credentials) -> None:
    if getattr(credentials, "filename", None):
        credentials.load()


def _external_calendar_idle(server, username):
    """After sign-out, report a cycle still holding the admission lock as shutting down."""
    from .external_host_store import HostStore, StoreError

    store = HostStore(Path(config.DATA_DIR))
    try:
        if store.scopes(server, username):
            with store.account_lock(server, username):
                pass
    except StoreError:
        return False
    return True


def _check_sign_in_server(creds, username, requested):
    existed = username in creds.list_users()
    retained, identity = cached_user_server_identity(username)
    if retained:
        require_cache_server_identity(
            identity, requested, allow_legacy=creds.get_etebase(username) is not None,
        )
    elif username in creds.list_cache_cleanups():
        raise CacheServerIdentityError(
            "Removal of this account's local data is still in progress. "
            "Wait for it to finish before signing in."
        )
    if existed and cache_server_identity(creds.get_server_url(username)) != requested:
        raise ValueError("An existing account cannot be moved to a different server")
    return existed


def store_authenticated_account(
    username: str,
    stored_session: str,
    server_url: str | None = None,
    *,
    credentials: Credentials | None = None,
) -> AccountOperationResult:
    """Add or update one authenticated account without touching others."""
    normalized = _normalize_username(username)
    if server_url is None:
        server_url = config.ETEBASE_SERVER_URL
    requested = cache_server_identity(server_url)

    candidate = secrets.token_urlsafe(24)
    salt_hex, password_hash = _password_hash(candidate)
    with _account_lock:
        creds = credentials or Credentials()
        with CREDENTIALS_LOCK:
            _reload_credentials(creds)
            existed = _check_sign_in_server(creds, normalized, requested)
        if existed:
            stop_sync_thread(normalized)
        with CREDENTIALS_LOCK:
            # Recheck the cache after stopping sync. Keep the credentials snapshot
            # so save() still detects a concurrent same-account change.
            _check_sign_in_server(creds, normalized, requested)
            previous_owner = creds.report_generation(normalized)
            creds.set_etebase(normalized, stored_session, server_url)
            dav_password = None
            if not creds.has_dedicated_dav_password(normalized):
                creds.set_dav_password(normalized, salt_hex, password_hash)
                dav_password = candidate
            creds.clear_cache_cleanup(normalized)
            creds.save()
            activity.forget(previous_owner)
            activity.observe("account_signed_in", creds.report_generation(normalized))
            if existed:
                forget_etesync_user(normalized)
        _account_epochs[normalized] = _account_epochs.get(normalized, 0) + 1

    return AccountOperationResult(username=normalized, existed=existed, dav_password=dav_password)


def rotate_dav_password(username: str) -> str | None:
    """Replace one configured account's DAV password without changing its session."""
    normalized = _normalize_username(username)
    password = secrets.token_urlsafe(24)
    salt_hex, password_hash = _password_hash(password)
    with _account_lock, CREDENTIALS_LOCK:
        creds = Credentials()
        if not creds.get_etebase(normalized):
            return None
        creds.set_dav_password(normalized, salt_hex, password_hash)
        creds.save()
    return password


def list_accounts(*, credentials: Credentials | None = None) -> list[str]:
    """Return configured account usernames."""
    with _account_lock:
        creds = credentials or Credentials()
        return creds.list_users()


def list_signed_out_accounts(*, credentials: Credentials | None = None) -> list[str]:
    """Return logged-out accounts whose local cache was kept.

    Accounts already queued for cache deletion are left out.
    """
    with _account_lock:
        creds = credentials or Credentials()
        hidden = set(creds.list_users()) | set(creds.list_cache_cleanups())
        return [user for user in list_cached_users() if user not in hidden]


def logout_account(
    username: str,
    *,
    credentials: Credentials | None = None,
    cache_cleanup_pending: bool = False,
) -> AccountOperationResult:
    """Remove local credential/session material while retaining cache rows."""
    normalized = _normalize_username(username)

    with _account_lock:
        creds = credentials or Credentials()
        with CREDENTIALS_LOCK:
            _reload_credentials(creds)
            existed = normalized in creds.list_users()
            server = creds.get_server_url(normalized)

        sync_stopped = stop_sync_thread(normalized)
        from .web import forget_account_status

        forget_account_status(normalized)

        with CREDENTIALS_LOCK:
            owner = creds.report_generation(normalized)
            if existed:
                creds.delete(normalized)
            if cache_cleanup_pending:
                creds.mark_cache_cleanup(normalized)
            if existed or cache_cleanup_pending:
                creds.save()
            if existed:
                activity.forget(owner)
            forget_etesync_user(normalized)

    return AccountOperationResult(
        username=normalized,
        existed=existed,
        sync_stopped=sync_stopped and _external_calendar_idle(server, normalized),
    )


def remove_account(
    username: str,
    *,
    credentials: Credentials | None = None,
) -> AccountOperationResult:
    """Remove local credentials plus that account's local decrypted cache."""
    normalized = _normalize_username(username)
    with _account_lock:
        creds_path = (
            getattr(credentials, "filename", None)
            if credentials is not None
            else config.CREDS_FILE
        )
        logout_result = logout_account(
            normalized,
            credentials=credentials,
            cache_cleanup_pending=True,
        )
        _account_epochs[normalized] = _account_epochs.get(normalized, 0) + 1
        with account_maintenance(normalized, timeout=0) as available:
            if available:
                try:
                    cache_cleared = clear_cached_user(normalized)
                except Exception as exc:
                    logger.warning(
                        "Immediate cache cleanup failed (%s); deferring",
                        bounded_exception_class(exc),
                    )
                    cache_cleared = False
                    cache_cleanup = "deferred"
                    _schedule_deferred_cache_cleanup(
                        normalized,
                        creds_path=creds_path,
                    )
                else:
                    cache_cleanup = "cleared" if cache_cleared else "not_found"
                    _clear_cache_cleanup_marker(normalized, creds_path)
            else:
                cache_cleared = False
                cache_cleanup = "deferred"
                _schedule_deferred_cache_cleanup(
                    normalized,
                    creds_path=creds_path,
                )

    if logout_result.existed:
        activity.observe("account_removed")
    return AccountOperationResult(
        username=normalized,
        existed=logout_result.existed or cache_cleared or cache_cleanup == "deferred",
        sync_stopped=logout_result.sync_stopped,
        cache_cleared=cache_cleared,
        cache_cleanup=cache_cleanup,
    )
