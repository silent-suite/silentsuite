"""SilentSuite Bridge dashboard — Radicale web module.

Serves a status dashboard at the bridge root URL showing:
- Connection status (connected/disconnected/error)
- Account info
- CalDAV/CardDAV URLs with copy buttons
- Recent sync log
- Links to per-app setup guides

Integrates with Radicale's web module system.
"""

import hmac
import html
import json
import logging
import secrets
import threading
import time
import urllib.parse
from collections import OrderedDict, deque
from dataclasses import dataclass

from radicale.web import BaseWeb

from .. import activity, config, etebase_transport, sync_reports
from ..local_cache import CacheServerIdentityError
from ..privacy_logging import bounded_exception_class
from ..radicale.creds import CREDENTIALS_LOCK, Credentials
from . import report as _report

logger = logging.getLogger("silentsuite-bridge.web")

# Status code the sync worker records when the server refused an account's
# stored session (HTTP 401), and the dashboard text shown for that account.
REAUTH_REQUIRED = "ReauthRequired"
REAUTH_REQUIRED_TEXT = (
    "This account needs you to sign in again. If you changed your login email, "
    "sign in with the new email. Keep this account until you have checked that "
    "its changes are synced."
)

# Shown next to Sync Now when a sync cannot start.
SYNC_NO_ACCOUNT_TEXT = "Sign in to an account first."
SYNC_NOT_RUNNING_TEXT = "Sync isn't running yet. Try again in a moment, or restart the bridge."

# Global sync log (thread-safe deque)
_sync_log = deque(maxlen=50)
_bridge_status = {
    "state": "starting",  # starting, connected, error, disconnected
    "last_sync": None,
    "error": None,
    "collections": {"calendars": 0, "contacts": 0, "tasks": 0},
    "collections_by_account": {},
    "account_states": {},
    "collections_scope": "all configured accounts",
}
_bridge_status_lock = threading.RLock()
_sync_requests = {}
_sync_requests_lock = threading.RLock()
_sync_request_timeout = 30
_sync_request_retention = 100
_sync_request_terminal_ttl = 300
# Process-local token protects localhost dashboard POSTs from cross-site form/script submissions.
_dashboard_csrf_token = secrets.token_urlsafe(32)
_report_failures = {}
_report_forms = OrderedDict()
_report_activity_forms = OrderedDict()
_report_clear_controls = OrderedDict()
_report_handles_lock = threading.Lock()
_REPORT_HANDLE_LIMIT = 128
_REPORT_CLEAR_LIFETIME = 3600


@dataclass(frozen=True)
class ReportFailure:
    marker: str
    observation: sync_reports.Observation
    recovered_at: float | None = None


@dataclass(frozen=True)
class ReportSelection:
    user: str
    owner: sync_reports.Owner
    expires: float
    context: dict | None = None


def _remember_report_selection(registry, selection):
    key = secrets.token_urlsafe(24)
    with _report_handles_lock:
        now = time.time()
        for stale in [key for key, value in registry.items() if value.expires <= now]:
            del registry[stale]
        registry[key] = selection
        if len(registry) > _REPORT_HANDLE_LIMIT:
            registry.popitem(last=False)
    return key


def _get_report_selection(registry, key):
    if not isinstance(key, str):
        return None
    with _report_handles_lock:
        selection = registry.get(key)
        if selection is not None and time.time() >= selection.expires:
            del registry[key]
            return None
        return selection


def _selection_current(selection):
    return (
        selection is not None
        and time.time() < selection.expires
        and sync_reports.is_current(selection.user, selection.owner)
    )



def _json_response(status, payload):
    return (
        status,
        {"Content-Type": "application/json", "Cache-Control": "no-store"},
        json.dumps(payload).encode(),
    )


def _has_valid_csrf(environ):
    token = environ.get("HTTP_X_SILENTSUITE_CSRF", "")
    return isinstance(token, str) and token.isascii() and hmac.compare_digest(token, _dashboard_csrf_token)


def _management_page(body):
    return (
        200,
        {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Security-Policy": "frame-ancestors 'none'",
            "Referrer-Policy": "no-referrer",
        },
        body.encode("utf-8"),
    )


def _sync_request_status(request_id):
    poll_token = object()
    with _sync_requests_lock:
        request = _sync_requests.get(request_id)
        if request is None:
            return None
        if request.get("terminal_result") is not None:
            return dict(request["terminal_result"])
        targets = list(request["targets"])
        requested_at = request["requested_at"]
        deadline = request["deadline"]
        request.setdefault("pollers", {})[poll_token] = time.monotonic()

    counts = {
        "total": len(targets),
        "pending": 0,
        "running": 0,
        "succeeded": 0,
        "failed": 0,
        "timed_out": 0,
    }
    reauth_required = False
    for target in targets:
        if target["thread"] is None:
            state = "failed"
        else:
            if target.get("status_handle") is not None:
                status = target["thread"].generation_status_for_handle(
                    target["status_handle"]
                )
            else:
                status = target["thread"].generation_status(target["generation"])
            state = status["state"] if status is not None else "failed"
            if state in {"pending", "running"} and not target["thread"].is_alive():
                state = "failed"
            if (
                state == "failed"
                and status is not None
                and status.get("error_code") == REAUTH_REQUIRED
            ):
                reauth_required = True
        counts[state] += 1

    active = counts["pending"] + counts["running"]
    failures = counts["failed"] + counts["timed_out"]
    if active:
        state = "running" if counts["running"] else "pending"
    elif failures and counts["succeeded"]:
        state = "partial_failure"
    elif counts["failed"]:
        state = "failed"
    elif counts["timed_out"]:
        state = "timed_out"
    else:
        state = "succeeded"
    result = {
        "request_id": request_id,
        "state": state,
        "requested_at": requested_at,
        "deadline": deadline,
        "accounts": counts,
        # Tells the open dashboard to reload so the account card shows the
        # sign-in-again notice; which account is never named here.
        "reauth_required": reauth_required,
    }
    with _sync_requests_lock:
        request = _sync_requests.get(request_id)
        if request is None:
            request = {
                "requested_at": requested_at,
                "deadline": deadline,
                "targets": targets,
                "signature": tuple(
                    (id(target["thread"]), target["generation"])
                    for target in targets
                ),
                "terminal_result": None,
                "terminal_at": None,
                "pollers": {},
            }
            _sync_requests[request_id] = request
        request.get("pollers", {}).pop(poll_token, None)
        if request.get("terminal_result") is not None:
            return dict(request["terminal_result"])
        if not active:
            request["terminal_result"] = dict(result)
            request["terminal_at"] = time.time()
    return result


def _prune_sync_requests(now):
    monotonic_now = time.monotonic()
    for request in _sync_requests.values():
        request["pollers"] = {
            token: started_at
            for token, started_at in request.get("pollers", {}).items()
            if monotonic_now - started_at < 60
        }
    for request_id in list(_sync_requests):
        _sync_request_status(request_id)
    terminal = [
        (request_id, request)
        for request_id, request in _sync_requests.items()
        if request.get("terminal_at") is not None and not request.get("pollers")
    ]
    for request_id, request in terminal:
        if now - request["terminal_at"] >= _sync_request_terminal_ttl:
            _sync_requests.pop(request_id, None)
    terminal = sorted(
        (
            (request_id, request)
            for request_id, request in _sync_requests.items()
            if request.get("terminal_at") is not None and not request.get("pollers")
        ),
        key=lambda entry: entry[1]["terminal_at"],
    )
    for request_id, _ in terminal[:-_sync_request_retention]:
        _sync_requests.pop(request_id, None)


def _create_sync_request():
    from ..accounts import list_accounts
    from ..radicale import storage as storage_module

    configured_accounts = list_accounts()
    with storage_module._sync_threads_lock:
        threads = dict(storage_module._sync_threads)
    requested_at = time.time()
    deadline = requested_at + _sync_request_timeout
    targets = []
    live_targets = 0
    for account in configured_accounts:
        thread = threads.get(account)
        if thread is not None and thread.is_alive():
            generation = thread.force_sync(deadline=deadline)
            status_handle = (
                thread.generation_handle(generation)
                if isinstance(thread, storage_module.SyncThread)
                else None
            )
            live_targets += 1
        else:
            thread = None
            generation = None
            status_handle = None
        targets.append({
            "thread": thread,
            "generation": generation,
            "status_handle": status_handle,
        })
    if not live_targets:
        return None

    signature = tuple(
        (id(target["thread"]), target["generation"])
        for target in targets
    )
    request_id = secrets.token_urlsafe(18)
    with _sync_requests_lock:
        _prune_sync_requests(requested_at)
        for existing_id, request in _sync_requests.items():
            if request.get("terminal_result") is None and request["signature"] == signature:
                return _sync_request_status(existing_id)
        _sync_requests[request_id] = {
            "requested_at": requested_at,
            "deadline": deadline,
            "targets": targets,
            "signature": signature,
            "terminal_result": None,
            "terminal_at": None,
        }
    return _sync_request_status(request_id)


# Localhost Host allowlist for defense-in-depth against DNS-rebinding and
# cross-origin attacks on the dashboard (SEC-R7.4). The dashboard is
# loopback-only by default, so only localhost variants are accepted.
#
# As of #720 the Host check is replaced by a strict evidence gate that
# validates the bound listener, accepted local address, and peer.  The
# Host authority is still validated against the listener port to defeat
# port-smuggling.


def _trusted_loopback_evidence(environ) -> bool:
    """Return true only when bridge-owned evidence proves a loopback peer.

    Requires: evidence present and the internal ``_ListenerEvidence`` type,
    ``listener`` and ``accepted_local`` are 2-tuples of (str, int) where the
    ints are non-bool ports in range, ``peer`` is a str, the listener address
    is a loopback literal, the accepted_local address is loopback and its
    port equals the listener port (the request was accepted on the same
    listener that bound it), the peer is a numeric loopback address, and
    ``REMOTE_ADDR`` equals peer. ``ssl`` must be a bool. Malformed or
    untrusted values deny rather than raise — including an uninitialized
    evidence object created via ``object.__new__`` that bypasses
    ``__init__`` (all slots are unset).
    """
    from ipaddress import ip_address

    from ..radicale.server import _ListenerEvidence

    evidence = environ.get("silentsuite_bridge.evidence")
    if evidence is None:
        return False

    # Reject any lookalike object: only the private frozen type is trusted.
    if not isinstance(evidence, _ListenerEvidence):
        return False

    # Reject an uninitialized evidence created via object.__new__ that
    # bypasses __init__: accessing a slot that was never set raises
    # AttributeError, which we treat as untrusted rather than fatal.
    try:
        listener = evidence.listener
        accepted_local = evidence.accepted_local
        peer = evidence.peer
        evidence_ssl = evidence.ssl
    except AttributeError:
        return False

    # Defensive shape check before dereferencing.
    if not (isinstance(listener, tuple) and len(listener) == 2):
        return False
    if not (isinstance(accepted_local, tuple) and len(accepted_local) == 2):
        return False
    if not isinstance(peer, str):
        return False
    if not isinstance(evidence_ssl, bool):
        return False

    listener_host, listener_port = listener
    accepted_host, accepted_port = accepted_local

    # Hosts must be strings.
    if not isinstance(listener_host, str) or not isinstance(accepted_host, str):
        return False

    # Ports must be ints, not bools (bool is a subclass of int), and in range.
    if isinstance(listener_port, bool) or not isinstance(listener_port, int):
        return False
    if isinstance(accepted_port, bool) or not isinstance(accepted_port, int):
        return False
    if not (1 <= listener_port <= 65535) or not (1 <= accepted_port <= 65535):
        return False

    # Accepted-local port must equal the listener port: the request was
    # accepted on the same listener that bound it.
    if accepted_port != listener_port:
        return False

    remote_addr = environ.get("REMOTE_ADDR", "")

    # Listener must be a loopback literal (never wildcard, never remote)
    try:
        if not ip_address(listener_host).is_loopback:
            return False
    except (ValueError, TypeError):
        return False

    # Accepted local must be loopback
    try:
        if not ip_address(accepted_host).is_loopback:
            return False
    except (ValueError, TypeError):
        return False

    # Peer must be numeric loopback
    try:
        if not ip_address(peer).is_loopback:
            return False
    except (ValueError, TypeError):
        return False

    # REMOTE_ADDR must equal peer
    if remote_addr != peer:
        return False

    return True


def _parse_host_authority(raw: str) -> tuple[str | None, int | None]:
    """Parse a Host header strictly; returns (host, port) or (None, None).

    Accepts only: ``localhost`` (exact, lowercase), numeric IPv4 loopback
    (127/8), or numeric IPv6 loopback (::1).  Rejects all other IP literals,
    hostnames, IPv4-mapped IPv6, bracketed non-IPv6, zone ids, commas,
    whitespace anywhere (never stripped: a padded authority is rejected, not
    normalised), and malformed ports.  Brackets are required for IPv6,
    forbidden for IPv4.
    """
    from ipaddress import ip_address, IPv6Address
    if not raw or not isinstance(raw, str):
        return None, None
    if "," in raw or "%" in raw or any(ch.isspace() for ch in raw):
        return None, None

    host: str | None = None
    port: int | None = None

    if raw.startswith("["):
        end = raw.find("]")
        if end <= 1:
            return None, None
        host = raw[1:end]
        rest = raw[end + 1:]
        if rest == "":
            port = None
        elif rest.startswith(":"):
            port = _parse_host_port(rest[1:])
            if port is None:
                return None, None
        else:
            return None, None
        # Must be an IPv6 literal — no localhost or IPv4 in brackets
        try:
            addr = ip_address(host)
        except ValueError:
            return None, None
        if not isinstance(addr, IPv6Address):
            return None, None
        if addr.ipv4_mapped is not None:
            return None, None
        if not addr.is_loopback:
            return None, None
        host_lower = str(addr)  # canonical form
    else:
        colon_count = raw.count(":")
        if colon_count > 1:
            return None, None  # bare IPv6
        if colon_count == 1:
            host, port_str = raw.rsplit(":", 1)
            port = _parse_host_port(port_str)
            if port is None:
                return None, None
        else:
            host = raw
            port = None
        if host is None or not host:
            return None, None
        host_lower = host
        if host == "localhost":
            pass
        else:
            try:
                addr = ip_address(host)
            except ValueError:
                return None, None
            if not addr.is_loopback:
                return None, None
            if isinstance(addr, IPv6Address):
                if addr.ipv4_mapped is not None:
                    return None, None
            host_lower = str(addr)  # canonical form

    return host_lower, port


def _parse_host_port(port_str: str) -> int | None:
    """Parse a port string: 1-5 ASCII digits, 1..65535."""
    if not port_str or len(port_str) > 5 or not port_str.isascii() or not port_str.isdigit():
        return None
    p = int(port_str)
    if not 1 <= p <= 65535:
        return None
    return p


def _dashboard_not_found() -> tuple:
    """Return a plain 404 matching Radicale's disabled-web-module response."""
    return (404, {}, b"Not found")


# Throttled warning: emit at most once per process lifetime per denial reason.
_warned_evidence_missing = False
_warned_authority = False


def _check_dashboard_access(environ) -> tuple | None:
    """Return None if access is granted, or a denial WSGI response tuple."""
    global _warned_evidence_missing, _warned_authority

    # 1. Evidence gate — evidence must exist, be the internal frozen type, and
    #    prove a loopback peer. _trusted_loopback_evidence performs the
    #    type/shape validation so malformed/lookalike objects deny (404) rather
    #    than raise.
    evidence = environ.get("silentsuite_bridge.evidence")
    if evidence is None or not _trusted_loopback_evidence(environ):
        if not _warned_evidence_missing:
            logger.warning("Dashboard request denied: missing or untrusted loopback evidence")
            _warned_evidence_missing = True
        return _dashboard_not_found()

    # 2. Host authority check
    raw = environ.get("HTTP_HOST", "")
    host, port = _parse_host_authority(raw)
    listener_port = evidence.listener[1]

    if host is None:
        if not _warned_authority:
            logger.warning("Dashboard request denied: invalid Host authority")
            _warned_authority = True
        return _dashboard_not_found()

    # Port must match listener port, or when absent default 80/443
    expected_port = port
    if expected_port is None:
        expected_port = 443 if evidence.ssl else 80

    if expected_port != listener_port:
        if not _warned_authority:
            logger.warning("Dashboard request denied: Host port mismatch")
            _warned_authority = True
        return _dashboard_not_found()

    return None


def _csrf_error():
    return _json_response(403, {"error": "Invalid dashboard CSRF token"})


def _read_json_body(environ):
    try:
        content_length = int(environ.get("CONTENT_LENGTH", 0) or 0)
        if content_length < 0:
            raise ValueError("Negative request length")
        if content_length > 64 * 1024:
            return None, _json_response(413, {"error": "Management request is too large"})
        body = environ["wsgi.input"].read(content_length) if content_length else b""
        if len(body) != content_length:
            raise ValueError("Incomplete request")
        return json.loads(body), None
    except (TypeError, ValueError):
        return None, _json_response(400, {"error": "Invalid JSON"})


def _account_mutation_response(action, result):
    if action == "logout":
        if result.existed:
            message = f"Logged out {result.username}. Local bridge cache was kept."
            log_sync_event("info", "Logged out configured account")
        else:
            message = f"No configured account found for {result.username}; nothing changed."
            log_sync_event("info", "Logout requested for unknown account")
        return _json_response(200, {
            "ok": True,
            "username": result.username,
            "existed": result.existed,
            "syncStopped": result.sync_stopped,
            "message": message,
        })

    if result.existed:
        if result.cache_cleanup == "deferred":
            message = (
                f"Removed {result.username}. Credentials were deleted, but local "
                "cache cleanup is deferred until the active sync exits."
            )
            log_message = "Removed account; cache cleanup deferred"
        elif result.cache_cleared:
            message = f"Removed {result.username}. Local bridge cache for this account was deleted."
            log_message = "Removed account and cleared cache"
        else:
            message = f"Removed {result.username}. No local bridge cache rows were found for this account."
            log_message = "Removed account with no cache rows"
        log_sync_event("info", log_message)
    else:
        message = f"No configured account found for {result.username}; nothing changed."
        log_sync_event("info", "Remove requested for unknown account")
    return _json_response(200, {
        "ok": True,
        "username": result.username,
        "existed": result.existed,
        "syncStopped": result.sync_stopped,
        "cacheCleared": result.cache_cleared,
        "cacheCleanup": result.cache_cleanup,
        "message": message,
    })


def _handle_birthdays_state_request(environ):
    """Read-only Birthdays calendar state of one configured account: on, off or unknown."""
    query = urllib.parse.parse_qs(environ.get("QUERY_STRING", ""), keep_blank_values=True)
    values = query.get("username") or [""]
    username = values[0].strip() if len(values) == 1 else ""
    if not username:
        return _json_response(400, {"error": "Account username is required"})
    try:
        from .. import birthdays

        state = birthdays.birthdays_state(username)
    except Exception as exc:  # noqa: BLE001 - never reveal account or request details
        logger.warning("Birthdays state check failed (%s)", bounded_exception_class(exc))
        state = None
    if state not in ("on", "off"):
        state = "unknown"
    return _json_response(200, {"state": state})


def _handle_birthdays_request(environ):
    data, error_response = _read_json_body(environ)
    if error_response:
        return error_response
    if not isinstance(data, dict):
        return _json_response(400, {"error": "A JSON object is required"})
    username = data.get("username") if isinstance(data.get("username"), str) else ""
    username = username.strip()
    if not username:
        return _json_response(400, {"error": "Account username is required"})
    action = data.get("action")
    if action not in ("on", "off"):
        return _json_response(400, {"error": "Action must be on or off"})

    try:
        from .. import birthdays

        outcome = birthdays.set_dashboard_birthdays(username, action)
    except Exception as exc:  # noqa: BLE001 - never reveal account or request details
        logger.warning("Birthdays dashboard action failed (%s)", bounded_exception_class(exc))
        return _json_response(500, {"ok": False, "status": "failed"})

    # Only "done" is completion; anything else (or nothing) is reported as not done.
    status = outcome.get("status") if isinstance(outcome, dict) else None
    if status not in ("done", "skipped", "pending"):
        status = "failed"
    return _json_response(200, {"ok": status == "done", "status": status})


def _handle_account_mutation(environ, action):
    data, error_response = _read_json_body(environ)
    if error_response:
        return error_response

    username = data.get("username") if isinstance(data, dict) else None
    username = (username or "").strip()
    if not username:
        return _json_response(400, {"error": "Account username is required"})

    try:
        from .. import accounts

        if action == "logout":
            result = accounts.logout_account(username)
        else:
            result = accounts.remove_account(username)
    except ValueError as exc:
        return _json_response(400, {"error": str(exc)})
    except Exception:
        logger.warning("Dashboard account %s failed", action)
        return _json_response(500, {"error": f"Failed to {action} account"})

    return _account_mutation_response(action, result)


def _handle_account_login(environ):
    data, error_response = _read_json_body(environ)
    if error_response:
        return error_response
    if not isinstance(data, dict):
        return _json_response(400, {"error": "JSON object is required"})

    email = (data.get("email") or "").strip()
    password = data.get("password") or ""
    server_url = (data.get("serverUrl") or "").strip()
    if not email or not password:
        return _json_response(400, {"error": "Email and password are required"})

    try:
        from ..auth_browser import AuthenticationError, authenticate_and_store_account
        from ..radicale.storage import refresh_sync_thread

        result = authenticate_and_store_account(email, password, server_url)
    except AuthenticationError as exc:
        logger.warning(
            "Dashboard account sign-in failed (%s)",
            bounded_exception_class(exc),
        )
        return _json_response(401, {"error": str(exc)})
    except CacheServerIdentityError as exc:
        return _json_response(400, {"error": str(exc)})
    except ValueError:
        return _json_response(400, {"error": "Invalid account settings"})
    except Exception:
        logger.warning("Dashboard account sign-in failed")
        return _json_response(500, {"error": "Account sign-in failed"})

    sync_started = True
    message = "Account added or re-authenticated. The bridge will start syncing it now."
    try:
        refresh_sync_thread(result.username)
    except Exception as exc:
        sync_started = False
        message = "Account added, but sync could not start automatically. Restart the bridge if sync does not begin."
        logger.warning(
            "Dashboard account sync refresh failed after sign-in (%s)",
            bounded_exception_class(exc),
        )
        log_sync_event("error", "Account sign-in succeeded, but sync did not start automatically")

    log_sync_event("info", "Account added or re-authenticated")
    logger.info("Account added or re-authenticated")
    response = {
        "ok": True,
        "username": result.username,
        "serverUrl": result.server_url,
        "syncStarted": sync_started,
        "message": message,
    }
    if result.dav_password is not None:
        response["davPassword"] = result.dav_password
    return _json_response(200, response)


def log_sync_event(event_type, message):
    """Add an entry to the sync log."""
    _sync_log.appendleft({
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        "type": event_type,
        "message": message,
    })


def update_status(state, error=None, collections=None, account=None, scope=None, sync_failure=None):
    """Update the bridge status."""
    with _bridge_status_lock:
        now = time.strftime("%Y-%m-%d %H:%M:%S")
        if account:
            if state == "error" and sync_failure is not None:
                _report_failures[account] = ReportFailure(secrets.token_urlsafe(24), sync_failure)
            elif state != "connected" or (
                (failure := _report_failures.get(account)) is not None and failure.recovered_at is None
            ):
                _report_failures.pop(account, None)
            account_states = _bridge_status.setdefault("account_states", {})
            account_state = account_states.setdefault(account, {})
            account_state["state"] = state
            account_state["error"] = str(error) if error else None
            # Report diagnostics read only this enum value, set by exact table
            # lookup of the recorded status code; never the free-text error.
            account_state["report_code"] = (
                _report.error_code_for(error) if state == "error" else None
            )
            if state == "connected":
                account_state["last_sync"] = now
            states = list(account_states.values())
            failed = [entry for entry in states if entry["state"] == "error"]
            if failed:
                _bridge_status["state"] = "error"
                _bridge_status["error"] = (
                    "One or more configured accounts failed to sync"
                )
            elif states and all(entry["state"] == "connected" for entry in states):
                _bridge_status["state"] = "connected"
                _bridge_status["error"] = None
                _bridge_status["last_sync"] = max(
                    entry.get("last_sync", now) for entry in states
                )
            else:
                _bridge_status["state"] = "syncing"
                _bridge_status["error"] = None
        else:
            _bridge_status["state"] = state
            if state == "connected":
                _bridge_status["last_sync"] = now
                _bridge_status["error"] = None
            if error:
                _bridge_status["error"] = str(error)
        if collections:
            if account:
                _bridge_status.setdefault("collections_by_account", {})[account] = collections
                _bridge_status["collections"] = _aggregate_collections(
                    _bridge_status["collections_by_account"].values()
                )
                _bridge_status["collections_scope"] = "all configured accounts"
            elif scope:
                _bridge_status["collections"] = collections
                _bridge_status["collections_scope"] = scope
            else:
                _bridge_status["collections"] = collections


def forget_account_status(account):
    """Remove one account's in-memory dashboard status."""
    with _bridge_status_lock:
        _report_failures.pop(account, None)
        account_collections = _bridge_status.setdefault("collections_by_account", {})
        account_collections.pop(account, None)
        account_states = _bridge_status.setdefault("account_states", {})
        account_states.pop(account, None)
        states = list(account_states.values())
        if any(entry["state"] == "error" for entry in states):
            _bridge_status["state"] = "error"
            _bridge_status["error"] = "One or more configured accounts failed to sync"
        elif states and all(entry["state"] == "connected" for entry in states):
            _bridge_status["state"] = "connected"
            _bridge_status["error"] = None
        elif states:
            _bridge_status["state"] = "syncing"
            _bridge_status["error"] = None
        else:
            _bridge_status["state"] = "disconnected"
            _bridge_status["error"] = None
        _bridge_status["collections"] = _aggregate_collections(account_collections.values())


def _aggregate_collections(collections_iterable):
    totals = {"calendars": 0, "contacts": 0, "tasks": 0}
    for collections in collections_iterable:
        for key in totals:
            totals[key] += collections.get(key, 0)
    return totals


def _account_fingerprint(creds, username):
    stored_session = creds.get_etebase(username)
    if not stored_session:
        return None

    server_url = creds.get_server_url(username) or config.ETEBASE_SERVER_URL
    try:
        from etebase import Account, Client, pretty_fingerprint

        account = etebase_transport.restore(Account, Client, server_url, stored_session, offline=True)
        return pretty_fingerprint(account.get_invitation_manager().pubkey)
    except Exception as exc:
        logger.warning(
            "Failed to compute bridge account fingerprint (%s)",
            bounded_exception_class(exc),
        )
        return None


DASHBOARD_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SilentSuite Bridge</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            background: #0a0a0a;
            color: #e0e0e0;
            padding: 40px 20px;
        }
        .container { max-width: 680px; margin: 0 auto; }
        h1 { font-size: 28px; color: #fff; margin-bottom: 4px; }
        .version { color: #888; font-size: 13px; margin-bottom: 32px; }

        .status-card {
            background: #1a1a1a;
            border: 1px solid #333;
            border-radius: 12px;
            padding: 24px;
            margin-bottom: 20px;
        }
        .status-header {
            display: flex;
            align-items: center;
            gap: 12px;
            margin-bottom: 16px;
        }
        .status-dot {
            width: 12px; height: 12px;
            border-radius: 50%;
            flex-shrink: 0;
        }
        .status-dot.connected { background: #4ade80; box-shadow: 0 0 8px #4ade8066; }
        .status-dot.error { background: #ef4444; box-shadow: 0 0 8px #ef444466; }
        .status-dot.starting { background: #fbbf24; box-shadow: 0 0 8px #fbbf2466; }
        .status-dot.disconnected { background: #666; }
        .status-text { font-size: 16px; font-weight: 500; }

        .info-grid {
            display: grid;
            grid-template-columns: 120px 1fr;
            gap: 8px 16px;
            font-size: 14px;
        }
        .info-label { color: #888; }
        .info-value { color: #ccc; }
        .info-value code {
            background: #111;
            padding: 2px 8px;
            border-radius: 4px;
            font-size: 13px;
        }

        .url-section { margin-top: 20px; }
        .url-section h3 {
            font-size: 14px;
            color: #888;
            margin-bottom: 12px;
            text-transform: uppercase;
            letter-spacing: 0.5px;
        }
        .network-details summary {
            color: #888;
            cursor: pointer;
            font-size: 13px;
            margin-bottom: 10px;
        }
        .url-box {
            background: #111;
            border: 1px solid #2a2a2a;
            border-radius: 8px;
            padding: 12px 14px;
            margin-bottom: 8px;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        .url-box label {
            font-size: 12px;
            color: #888;
            display: block;
            margin-bottom: 2px;
        }
        .url-box code { color: #fff; font-size: 13px; }
        .copy-btn {
            background: #333;
            color: #fff;
            border: none;
            border-radius: 6px;
            padding: 6px 12px;
            cursor: pointer;
            font-size: 11px;
        }
        .copy-btn:hover { background: #444; }
        #syncNowBtn:disabled { opacity: 0.5; cursor: default; }
        .account-card {
            background: #111;
            border: 1px solid #2a2a2a;
            border-radius: 10px;
            padding: 14px;
            margin-bottom: 12px;
        }
        .account-card h4 {
            font-size: 15px;
            color: #fff;
            margin-bottom: 8px;
            overflow-wrap: anywhere;
        }
        .account-meta {
            color: #888;
            font-size: 12px;
            margin-bottom: 10px;
            overflow-wrap: anywhere;
        }
        .fingerprint-box {
            background: #0b0b0b;
            border: 1px solid #242424;
            border-radius: 8px;
            padding: 10px 12px;
            margin-bottom: 8px;
        }
        .fingerprint-box label {
            color: #888;
            display: block;
            font-size: 12px;
            margin-bottom: 4px;
        }
        .fingerprint-row {
            display: flex;
            justify-content: space-between;
            align-items: flex-start;
            gap: 12px;
        }
        .fingerprint-row code {
            color: #fff;
            display: block;
            font-size: 12px;
            white-space: pre-wrap;
            word-break: break-word;
        }
        .fingerprint-row code.hidden { color: #888; font-family: inherit; }
        .fingerprint-actions {
            display: flex;
            flex-shrink: 0;
            gap: 6px;
        }
        .fingerprint-help {
            color: #888;
            font-size: 12px;
            line-height: 1.4;
            margin-top: 6px;
        }
        .section-title-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 12px;
            margin-bottom: 12px;
        }
        .section-title-row h3 { margin-bottom: 0; }
        .account-actions {
            display: flex;
            gap: 8px;
            flex-wrap: wrap;
            margin-top: 10px;
        }
        .account-action-btn {
            background: #242424;
            color: #fff;
            border: 1px solid #3a3a3a;
            border-radius: 6px;
            padding: 6px 10px;
            cursor: pointer;
            font-size: 12px;
        }
        .account-action-btn:hover { background: #333; }
        .account-action-btn:disabled { opacity: 0.6; cursor: default; }
        .account-action-btn.primary {
            background: #1a7f37;
            border-color: #238636;
        }
        .account-action-btn.primary:hover { background: #238636; }
        .account-action-btn.danger {
            border-color: #5a2020;
            color: #ff8a8a;
        }
        .account-action-status {
            min-height: 18px;
            color: #888;
            font-size: 12px;
            margin-bottom: 10px;
        }
        .login-panel {
            background: #0f1712;
            border: 1px solid #1f3f2d;
            border-radius: 10px;
            padding: 16px;
            margin-bottom: 14px;
        }
        .login-panel.hidden { display: none; }
        .login-panel h4 {
            color: #fff;
            font-size: 16px;
            margin-bottom: 6px;
        }
        .login-panel p {
            color: #9ca3af;
            font-size: 13px;
            line-height: 1.5;
            margin-bottom: 14px;
        }
        .login-panel label {
            display: block;
            color: #ccc;
            font-size: 13px;
            margin-bottom: 6px;
        }
        .login-panel input {
            width: 100%;
            background: #111;
            border: 1px solid #333;
            border-radius: 8px;
            color: #fff;
            font-size: 15px;
            padding: 10px 12px;
            margin-bottom: 12px;
        }
        .login-panel input:focus {
            border-color: #34d399;
            outline: none;
        }
        .login-panel details { margin-bottom: 12px; }
        .login-panel summary {
            color: #888;
            cursor: pointer;
            font-size: 13px;
            margin-bottom: 10px;
        }
        .login-actions {
            display: flex;
            gap: 8px;
            flex-wrap: wrap;
        }

        .log-section { margin-top: 8px; }
        .log-section h3 {
            font-size: 14px;
            color: #888;
            margin-bottom: 12px;
            text-transform: uppercase;
            letter-spacing: 0.5px;
        }
        .log-entry {
            font-size: 12px;
            font-family: monospace;
            padding: 6px 12px;
            border-bottom: 1px solid #1a1a1a;
            color: #888;
        }
        .log-entry .time { color: #888; margin-right: 8px; }
        .log-entry .type-sync { color: #4ade80; }
        .log-entry .type-error { color: #ef4444; }
        .log-entry .type-info { color: #60a5fa; }
        .log-empty {
            text-align: center;
            padding: 20px;
            color: #888;
            font-size: 13px;
        }

        .error-banner {
            background: #2a1010;
            border: 1px solid #5a2020;
            color: #ff6b6b;
            padding: 14px;
            border-radius: 8px;
            margin-bottom: 20px;
            font-size: 14px;
        }
        .error-banner a { color: inherit; text-decoration: underline; }
    </style>
</head>
<body>
    <script>window.SILENTSUITE_DASHBOARD_CSRF = {{CSRF_TOKEN}};</script>
    <div class="container">
        <h1>SilentSuite Bridge</h1>
        <div class="version">v{{VERSION}}</div>
        <div style="background:#111;border:1px solid #2a2a2a;border-radius:8px;padding:10px 14px;margin-bottom:20px;font-size:13px;color:#888;">
            Tip: Bookmark this page to easily find your connection details.
        </div>

        {{ERROR_BANNER}}

        <div class="status-card">
            <div class="status-header">
                <div class="status-dot {{STATUS_STATE}}"></div>
                <span class="status-text">{{STATUS_TEXT}}</span>
            </div>
            <div class="info-grid">
                <span class="info-label">Last sync</span>
                <span class="info-value">{{LAST_SYNC}}</span>
                <span class="info-label">{{COLLECTIONS_LABEL}}</span>
                <span class="info-value">{{COLLECTIONS}}</span>
                <span class="info-label">Sync interval</span>
                <span class="info-value" id="syncIntervalValue">{{SYNC_INTERVAL_DISPLAY}}</span>
            </div>

            <div class="url-section" id="accountManagement">
                <div class="section-title-row">
                    <h3>Configured Accounts</h3>
                    <button id="addAccountBtn" class="account-action-btn primary">Add / Re-authenticate Account</button>
                </div>
                <div id="accountActionStatus" class="account-action-status" role="status"></div>
                <div id="davPasswordResult" class="login-panel" hidden>
                    <h4>Save your DAV password</h4>
                    <p>Save this password now and use it in your calendar and contacts apps. The bridge only shows it when it is generated.</p>
                    <div class="fingerprint-row">
                        <code id="davPassword"></code>
                        <button type="button" class="copy-btn" onclick="copy(event, 'davPassword')">Copy</button>
                        <button type="button" class="account-action-btn" onclick="finishDavPassword()">Done</button>
                    </div>
                </div>
                <div id="dashboardLoginPanel" class="login-panel {{LOGIN_PANEL_CLASS}}" data-required="{{LOGIN_REQUIRED}}">
                    <h4>{{LOGIN_TITLE}}</h4>
                    <p>{{LOGIN_COPY}}</p>
                    <form id="dashboardLoginForm" onsubmit="submitDashboardLogin(event)">
                        <label for="dashboardEmail">Email</label>
                        <input type="email" id="dashboardEmail" name="email" required autofocus placeholder="you@example.com">
                        <label for="dashboardPassword">Password</label>
                        <input type="password" id="dashboardPassword" name="password" required placeholder="Your account password">
                        <details>
                            <summary>Advanced</summary>
                            <label for="dashboardServerUrl">Server URL</label>
                            <input type="url" id="dashboardServerUrl" name="serverUrl" value="{{SERVER_URL}}" placeholder="https://server.silentsuite.io">
                        </details>
                        <div class="login-actions">
                            <button id="dashboardLoginSubmit" class="account-action-btn primary" type="submit">Sign in</button>
                            {{LOGIN_CANCEL}}
                        </div>
                    </form>
                </div>
                {{ACCOUNT_LIST}}
            </div>

            <details class="url-section network-details">
                <summary>Advanced: network</summary>
                {{NETWORK_CARD}}
            </details>
        </div>

        <div class="status-card" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
            <button id="syncNowBtn" class="copy-btn" style="padding:8px 18px;font-size:13px;background:#1a7f37;color:#fff;" onclick="triggerSync()"{{SYNC_NOW_DISABLED}}>Sync Now</button>
            <span id="syncNowStatus" role="status" style="font-size:12px;color:#888;">{{SYNC_NOW_HINT}}</span>
            <label style="font-size:13px;color:#888;">Sync every</label>
            <select id="syncInterval" onchange="updateInterval()" style="background:#111;color:#ccc;border:1px solid #333;border-radius:6px;padding:6px 10px;font-size:13px;">
                <option value="60">1 min</option>
                <option value="300">5 min</option>
                <option value="900">15 min</option>
                <option value="1800">30 min</option>
                <option value="3600">1 hr</option>
            </select>
            <span id="syncIntervalStatus" style="font-size:12px;color:#888;"></span>
            <span id="syncProgress" style="font-size:12px;color:#888;margin-left:auto;"></span>
        </div>

        <div class="status-card">
            <label style="font-size:13px;color:#ccc;"><input type="checkbox" id="e2eeLockPrefix" onchange="updateE2eeLockPrefix(this)"{{E2EE_LOCK_PREFIX_CHECKED}}> Show a lock (🔒) on events, tasks and contacts in your apps</label>
            <span id="e2eeLockPrefixStatus" style="font-size:12px;color:#888;margin-left:8px;"></span>
            <div class="fingerprint-help">Apps update as items change or after a re-sync.</div>
        </div>

        <div class="status-card" id="outboundSharingSettings">
            <h3 style="font-size:14px;color:#888;margin-bottom:12px;text-transform:uppercase;letter-spacing:0.5px;">Experimental</h3>
            <h4 style="font-size:13px;color:#ccc;margin-bottom:8px;">External sharing</h4>
            <label style="font-size:13px;color:#ccc;"><input type="checkbox" id="outboundSharingEnabled" onchange="updateOutboundSharing(this)"{{OUTBOUND_SHARING_CHECKED}}> Keep my shares up to date from this computer</label>
            <span id="outboundSharingSaveStatus" style="font-size:12px;color:#888;margin-left:8px;"></span>
            <div class="fingerprint-help">While the Bridge runs, it publishes the collections you've shared and saves changes from apps and agents, so no browser tab needs to stay open. It only affects collections you've already shared in the web app.</div>
            <div id="outboundSharingStatus" role="status" style="font-size:12px;color:#888;margin-top:6px;"></div>
        </div>

        {{BIRTHDAYS_SETTINGS}}
        <script>
            (function() {
                var sel = document.getElementById('syncInterval');
                if (!sel) return;
                sel.value = '{{SYNC_INTERVAL}}';
                // fallback if value doesn't match any option
                if (sel.selectedIndex === -1) sel.value = '900';
                // Remember the displayed value so a failed save can restore it.
                sel.setAttribute('data-saved', sel.value);
            })();
            function setAccountStatus(message, isError) {
                var el = document.getElementById('accountActionStatus');
                if (!el) return;
                el.textContent = message || '';
                el.style.color = isError ? '#ff8a8a' : '#888';
            }
            function handleJsonResponse(response) {
                return response.json().then(function(data) {
                    if (!response.ok) {
                        throw new Error(data.error || data.message || 'Request failed');
                    }
                    return data;
                });
            }
            function showLoginPanel() {
                var panel = document.getElementById('dashboardLoginPanel');
                if (!panel) return;
                panel.classList.remove('hidden');
                var email = document.getElementById('dashboardEmail');
                if (email) email.focus();
            }
            function hideLoginPanel() {
                var panel = document.getElementById('dashboardLoginPanel');
                if (panel && panel.getAttribute('data-required') !== 'true') {
                    panel.classList.add('hidden');
                }
            }
            function showDavPassword(password) {
                document.getElementById('dashboardLoginPanel').classList.add('hidden');
                var panel = document.getElementById('davPasswordResult');
                document.getElementById('davPassword').textContent = password;
                panel.hidden = false;
                panel.scrollIntoView({block: 'nearest'});
            }
            function finishDavPassword() {
                document.getElementById('davPassword').textContent = '';
                window.location.replace('/');
            }
            function submitDashboardLogin(event) {
                event.preventDefault();
                var form = document.getElementById('dashboardLoginForm');
                var btn = document.getElementById('dashboardLoginSubmit');
                var formData = new FormData(form);
                btn.disabled = true;
                setAccountStatus('Signing in...', false);
                fetch('/.web/api/accounts/login', {
                    method:'POST',
                    headers:{'Content-Type':'application/json','X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF},
                    body: JSON.stringify({
                        email: formData.get('email'),
                        password: formData.get('password'),
                        serverUrl: formData.get('serverUrl')
                    })
                })
                    .then(handleJsonResponse)
                    .then(function(data) {
                        setAccountStatus(data.message || 'Account added. Reloading dashboard...', false);
                        var password = document.getElementById('dashboardPassword');
                        if (password) password.value = '';
                        if (data.davPassword) {
                            showDavPassword(data.davPassword);
                        } else {
                            setTimeout(function() { window.location.href = '/'; }, 900);
                        }
                    })
                    .catch(function(error) {
                        setAccountStatus(error.message || 'Account sign-in failed.', true);
                        btn.disabled = false;
                    });
            }
            function accountAction(path, button, confirmMessage) {
                var account = button.getAttribute('data-account');
                if (!account || !confirm(confirmMessage.replace('{account}', account))) return;
                button.disabled = true;
                setAccountStatus('Updating account...', false);
                fetch(path, {
                    method:'POST',
                    headers:{'Content-Type':'application/json','X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF},
                    body: JSON.stringify({username: account})
                })
                    .then(handleJsonResponse)
                    .then(function(data) {
                        setAccountStatus(data.message || 'Account updated.', false);
                        setTimeout(function() { location.reload(); }, 900);
                    })
                    .catch(function(error) {
                        setAccountStatus(error.message || 'Account update failed.', true);
                        button.disabled = false;
                    });
            }
            function logoutAccount(button) {
                accountAction(
                    '/.web/api/accounts/logout',
                    button,
                    'Log out {account} on this computer? Bridge credentials are removed and the local cache is kept. ' +
                    'Server-session revocation is separate.'
                );
            }
            function removeAccount(button) {
                accountAction(
                    '/.web/api/accounts/remove',
                    button,
                    'Remove {account}? This deletes local bridge credentials and that account\\'s local decrypted bridge cache on this computer. Other accounts are not affected.'
                );
            }
            // Birthdays calendar (Settings): each box shows what the server says. The state is
            // read fresh (on / off / unknown); unknown leaves the box disabled.
            function readBirthdays(box) {
                var account = box.getAttribute('data-birthdays-account');
                box.disabled = true;
                return fetch('/.web/api/accounts/birthdays?username=' + encodeURIComponent(account || ''), {
                    method:'GET',
                    headers:{'X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF}
                })
                    .then(handleJsonResponse)
                    .then(function(data) {
                        return (data && (data.state === 'on' || data.state === 'off')) ? data.state : 'unknown';
                    }, function() { return 'unknown'; })
                    .then(function(state) {
                        box.checked = state === 'on';
                        box.disabled = state === 'unknown';
                        return state;
                    });
            }
            function setBirthdaysCalendar(box) {
                var account = box.getAttribute('data-birthdays-account');
                var wanted = box.checked ? 'on' : 'off';
                var st = document.getElementById(box.getAttribute('data-birthdays-status'));
                if (st) st.textContent = '';
                box.disabled = true;
                return fetch('/.web/api/accounts/birthdays', {
                    method:'POST',
                    headers:{'Content-Type':'application/json','X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF},
                    body: JSON.stringify({username: account, action: wanted})
                })
                    .then(handleJsonResponse)
                    .then(null, function() { return null; })
                    // Whatever the call returned, show what the server now holds.
                    .then(function() { return readBirthdays(box); })
                    .then(function(state) {
                        if (st && state !== wanted) {
                            st.textContent = wanted === 'on' ? 'Could not turn it on. Try again.' : 'Could not turn it off. Try again.';
                        }
                    });
            }
            function toggleFingerprint(id, button) {
                var el = document.getElementById(id);
                if (!el) return;
                var copyBtn = document.querySelector('[data-copy-target="' + id + '"]');
                var revealed = el.getAttribute('data-revealed') === 'true';
                if (revealed) {
                    el.textContent = 'Hidden until revealed';
                    el.classList.add('hidden');
                    el.setAttribute('data-revealed', 'false');
                    button.textContent = 'Reveal';
                    if (copyBtn) copyBtn.disabled = true;
                } else {
                    el.textContent = el.getAttribute('data-fingerprint') || '';
                    el.classList.remove('hidden');
                    el.setAttribute('data-revealed', 'true');
                    button.textContent = 'Hide';
                    if (copyBtn) copyBtn.disabled = false;
                }
            }
            function clearSyncHistory(button) {
                button.disabled = true;
                fetch('/.web/api/report/clear', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', 'X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF},
                    body: JSON.stringify({selection: button.dataset.reportClear})
                }).then(function(response) {
                    if (!response.ok) throw new Error();
                    button.hidden = true;
                    if (typeof BroadcastChannel === 'function') {
                        var channel = new BroadcastChannel('silentsuite-report-history');
                        channel.postMessage('cleared');
                        channel.close();
                    }
                    document.getElementById('accountActionStatus').textContent = 'Sync report history cleared.';
                }).catch(function() {
                    button.disabled = false;
                    document.getElementById('accountActionStatus').textContent = 'Could not clear sync report history. Reload the dashboard and try again.';
                });
            }
            function pollSyncRequest(requestId, btn) {
                fetch('/.web/api/sync/' + encodeURIComponent(requestId))
                    .then(function(r) {
                        if (!r.ok) throw new Error('Sync status request failed');
                        return r.json();
                    })
                    .then(function(data) {
                        if (data.state === 'succeeded') {
                            btn.textContent = 'Synced';
                            setTimeout(function() { location.reload(); }, 750);
                        } else if (data.state === 'failed' || data.state === 'timed_out' || data.state === 'partial_failure') {
                            if (data.state === 'timed_out') {
                                btn.textContent = 'Timed out';
                            } else if (data.state === 'partial_failure') {
                                btn.textContent = 'Partially failed';
                            } else {
                                btn.textContent = 'Sync failed';
                            }
                            btn.disabled = false;
                            if (data.reauth_required === true) {
                                setTimeout(function() { location.reload(); }, 750);
                            } else {
                                var status = document.getElementById('syncNowStatus');
                                var link = document.createElement('a');
                                link.href = '/.web/#accountManagement';
                                link.textContent = 'See account sync errors';
                                link.addEventListener('click', function(event) {
                                    event.preventDefault();
                                    location.hash = 'accountManagement';
                                    location.reload();
                                });
                                var report = document.createElement('a');
                                report.href = '/.web/report';
                                report.textContent = 'Report this problem';
                                status.replaceChildren(link, ' \u00b7 ', report);
                            }
                        } else {
                            btn.textContent = data.state === 'running' ? 'Syncing...' : 'Queued...';
                            setTimeout(function() { pollSyncRequest(requestId, btn); }, 750);
                        }
                    })
                    .catch(function() { syncNowFailed(btn); });
            }
            // Puts the button back and says why, using the bridge's own reason when it gave one.
            function syncNowFailed(btn, reason) {
                btn.textContent = 'Sync Now';
                btn.disabled = false;
                var st = document.getElementById('syncNowStatus');
                if (st) {
                    st.textContent = reason || "Couldn't reach the bridge. Check that it is still running.";
                    st.style.color = '#f87171';
                }
            }
            function triggerSync() {
                var btn = document.getElementById('syncNowBtn');
                var st = document.getElementById('syncNowStatus');
                if (st) st.textContent = '';
                btn.textContent = 'Requesting...';
                btn.disabled = true;
                fetch('/.web/api/sync', {method:'POST', headers:{'X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF}})
                    .then(function(r) {
                        return r.json().catch(function() { return {}; }).then(function(data) {
                            if (!r.ok || !data.request_id) {
                                syncNowFailed(btn, data.error);
                                return;
                            }
                            pollSyncRequest(data.request_id, btn);
                        });
                    })
                    .catch(function() { syncNowFailed(btn); });
            }
            // Interval saves are serialized: one request in flight at a time, the
            // selector disabled meanwhile, and the latest choice made while a save
            // is pending sent afterwards. Out-of-order responses therefore cannot
            // pair one request's failure with another's "Saved".
            var intervalSave = { pending: null, queued: null, clearTimer: null };
            function updateInterval() {
                var select = document.getElementById('syncInterval');
                var st = document.getElementById('syncIntervalStatus');
                if (intervalSave.pending) {
                    intervalSave.queued = select.value;
                    return intervalSave.pending;
                }
                var val = select.value;
                // Last value the server acknowledged; restored when this save fails.
                var previous = select.getAttribute('data-saved') || '';
                if (intervalSave.clearTimer !== null) {
                    clearTimeout(intervalSave.clearTimer);
                    intervalSave.clearTimer = null;
                }
                select.disabled = true;
                st.textContent = 'Saving...';
                st.style.color = '#888';
                // The promise is returned so the chain can be awaited in tests.
                intervalSave.pending = fetch('/.web/api/settings', {method:'POST', headers:{'Content-Type':'application/json','X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF}, body: JSON.stringify({syncInterval: parseInt(val)})})
                    .then(handleJsonResponse)
                    .then(function(data) {
                        // Reconcile with what the server acknowledged, not what was sent.
                        var acknowledged = String(data.syncInterval);
                        select.setAttribute('data-saved', acknowledged);
                        select.value = acknowledged;
                        // Same wording as the server-rendered status card value.
                        var card = document.getElementById('syncIntervalValue');
                        var n = data.syncInterval;
                        if (card) card.textContent = n >= 3600 ? Math.floor(n / 3600) + ' hr' : n >= 60 ? Math.floor(n / 60) + ' min' : n + ' sec';
                        st.textContent = 'Saved';
                        st.style.color = '#888';
                        intervalSave.clearTimer = setTimeout(function() {
                            intervalSave.clearTimer = null;
                            st.textContent = '';
                        }, 2000);
                    })
                    .catch(function(error) {
                        // Non-2xx (write failed, durability unconfirmed, lock held,
                        // CSRF) or a transport failure: never report "Saved", show
                        // the server's reason, and put the dropdown back.
                        if (previous) select.value = previous;
                        st.textContent = 'Not saved: ' + ((error && error.message) || 'request failed');
                        st.style.color = '#ff8a8a';
                    })
                    .then(function() {
                        intervalSave.pending = null;
                        select.disabled = false;
                        var queued = intervalSave.queued;
                        intervalSave.queued = null;
                        if (queued !== null && queued !== select.getAttribute('data-saved')) {
                            select.value = queued;
                            return updateInterval();
                        }
                    });
                return intervalSave.pending;
            }
            function updateE2eeLockPrefix(box) {
                var st = document.getElementById('e2eeLockPrefixStatus');
                var wanted = box.checked;
                box.disabled = true;
                st.textContent = 'Saving...';
                st.style.color = '#888';
                return fetch('/.web/api/settings', {method:'POST', headers:{'Content-Type':'application/json','X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF}, body: JSON.stringify({e2eeLockPrefix: wanted})})
                    .then(handleJsonResponse)
                    .then(function(data) {
                        box.checked = data.e2eeLockPrefix === true;
                        st.textContent = 'Saved';
                    })
                    .catch(function(error) {
                        box.checked = !wanted;
                        st.textContent = 'Not saved: ' + ((error && error.message) || 'request failed');
                        st.style.color = '#ff8a8a';
                    })
                    .then(function() { box.disabled = false; });
            }
            function outboundSharingStatusText(data) {
                var status = data && data.outboundSharingStatus;
                if (!data || data.outboundSharingEnabled !== true || !status) return '';
                var count = status.shareCount;
                var text = 'Publishing ' + count + (count === 1 ? ' share' : ' shares');
                var last = status.lastSuccessfulUpdateAt ? new Date(status.lastSuccessfulUpdateAt) : null;
                if (last && !isNaN(last.getTime())) {
                    var pad = function(n) { return ('0' + n).slice(-2); };
                    text += ' \u00b7 last update ' + pad(last.getHours()) + ':' + pad(last.getMinutes());
                }
                return text;
            }
            // Numbers each status read; a save also counts, so an answer that started earlier is dropped.
            var outboundSharingReads = 0;
            // Resolves to the setting the Bridge reads back, or null when it could not be read.
            function showOutboundSharingStatus() {
                var read = ++outboundSharingReads;
                return fetch('/.web/api/settings')
                    .then(handleJsonResponse)
                    .then(function(data) {
                        if (read !== outboundSharingReads) return null;
                        var el = document.getElementById('outboundSharingStatus');
                        if (el) el.textContent = outboundSharingStatusText(data);
                        // Another dashboard may have changed the setting: show the saved value.
                        var box = document.getElementById('outboundSharingEnabled');
                        if (box && !box.disabled) box.checked = data.outboundSharingEnabled === true;
                        return data.outboundSharingEnabled === true;
                    })
                    .catch(function() { return null; });
            }
            function updateOutboundSharing(box) {
                var st = document.getElementById('outboundSharingSaveStatus');
                var wanted = box.checked;
                var failure = null;
                outboundSharingReads += 1;
                box.disabled = true;
                st.textContent = 'Saving...';
                st.style.color = '#888';
                return fetch('/.web/api/settings', {method:'POST', headers:{'Content-Type':'application/json','X-SilentSuite-CSRF': window.SILENTSUITE_DASHBOARD_CSRF}, body: JSON.stringify({outboundSharingEnabled: wanted})})
                    .then(handleJsonResponse)
                    .then(function(data) { box.checked = data.outboundSharingEnabled === true; })
                    .catch(function(error) { failure = (error && error.message) || 'request failed'; })
                    .then(showOutboundSharingStatus)
                    .then(function(enabled) {
                        box.disabled = false;
                        if (failure === null) {
                            // A save from another dashboard may have landed after this one.
                            if (enabled !== null) box.checked = enabled;
                            st.textContent = 'Saved';
                            return;
                        }
                        // A failed save can still have changed the file, for example when it was
                        // written but not confirmed on disk. Show what the Bridge reads back.
                        st.style.color = '#ff8a8a';
                        if (enabled === null) {
                            st.textContent = 'Not sure if saved: ' + failure + '. Reload the page to check.';
                        } else {
                            box.checked = enabled;
                            st.textContent = (enabled === wanted ? 'Changed, but not confirmed: ' : 'Not saved: ') + failure;
                        }
                    });
            }
            showOutboundSharingStatus();
            // Live sync-status pill. Polls /api/progress every 2s so users see
            // a running sync without waiting for the 30s full-page refresh.
            function pollProgress() {
                fetch('/.web/api/progress').then(function(r) { return r.json(); }).then(function(p) {
                    var el = document.getElementById('syncProgress');
                    if (!el) return;
                    if (p.is_syncing) {
                        var elapsed = p.sync_started_at ? Math.max(0, Math.round(Date.now() / 1000 - p.sync_started_at)) : null;
                        el.textContent = 'Syncing\u2026' + (elapsed != null ? ' (' + elapsed + 's)' : '');
                        el.style.color = '#4ade80';
                    } else if (p.last_sync_duration != null) {
                        el.textContent = 'Last sync took ' + p.last_sync_duration.toFixed(1) + ' s';
                        el.style.color = '#888';
                    } else {
                        el.textContent = '';
                    }
                }).catch(function() { /* ignore — next poll retries */ });
            }
            var outboundSharingTicks = 0;
            function pollDashboard() {
                pollProgress();
                // Every 10 s while External sharing is on, so a publisher that starts or
                // changes after the page loaded shows up without a reload.
                var box = document.getElementById('outboundSharingEnabled');
                outboundSharingTicks += 1;
                if (outboundSharingTicks % 5 === 0 && box && box.checked && !box.disabled) {
                    showOutboundSharingStatus();
                }
            }
            // The timer reads only while the setting is on; returning to the page reads it either way.
            function readOutboundSharingOnFocus() {
                var box = document.getElementById('outboundSharingEnabled');
                if (box && !box.disabled) showOutboundSharingStatus();
            }
            pollProgress();
            setInterval(pollDashboard, 2000);
            window.addEventListener('focus', readOutboundSharingOnFocus);
            Array.prototype.forEach.call(
                document.querySelectorAll('#birthdaysSettings input[data-birthdays-account]'),
                function(box) { readBirthdays(box); }
            );
            // Bind the 'Add / Re-authenticate Account' button via addEventListener
            // rather than an inline onclick, so the handler does not depend on
            // inline-onclick resolving a global function (the failure mode behind
            // 'showLoginPanel is not defined at HTMLButtonElement.onclick'). #333.
            (function() {
                var addAccountBtn = document.getElementById('addAccountBtn');
                if (addAccountBtn) addAccountBtn.addEventListener('click', showLoginPanel);
            })();
        </script>

        <div class="status-card log-section">
            <h3>Sync Log</h3>
            {{SYNC_LOG}}
        </div>

        <div class="status-card">
            <h3 style="font-size:14px;color:#888;margin-bottom:12px;text-transform:uppercase;letter-spacing:0.5px;">Setup Guides</h3>
            <div style="font-size:14px;line-height:2;color:#ccc;">
                <a href="https://docs.silentsuite.io/user-guide/apps/windows" target="_blank" rel="noopener" style="color:#4ade80;text-decoration:none;">Outlook</a> &middot;
                <a href="https://docs.silentsuite.io/user-guide/apps/thunderbird" target="_blank" rel="noopener" style="color:#4ade80;text-decoration:none;">Thunderbird</a> &middot;
                <a href="https://docs.silentsuite.io/user-guide/apps/macos" target="_blank" rel="noopener" style="color:#4ade80;text-decoration:none;">Apple (macOS)</a> &middot;
                <a href="https://docs.silentsuite.io/user-guide/apps/gnome" target="_blank" rel="noopener" style="color:#4ade80;text-decoration:none;">GNOME Calendar/Contacts</a> &middot;
                <a href="https://docs.silentsuite.io/user-guide/apps/evolution" target="_blank" rel="noopener" style="color:#4ade80;text-decoration:none;">Evolution</a> &middot;
                <a href="https://docs.silentsuite.io/user-guide/apps/kde" target="_blank" rel="noopener" style="color:#4ade80;text-decoration:none;">KDE</a>
            </div>
            <div style="margin-top:12px;font-size:13px;">
                <a href="https://docs.silentsuite.io/user-guide/apps/dav-bridge" target="_blank" rel="noopener" style="color:#4ade80;text-decoration:none;">Full documentation at docs.silentsuite.io &rarr;</a>
            </div>
            <div style="margin-top:12px;font-size:13px;">
                <a href="/.web/report" style="color:#4ade80;text-decoration:none;">Report a problem or request a feature</a>
            </div>
        </div>
    </div>
    <script>
        function copy(event, id) {
            var text = document.getElementById(id).textContent;
            var btn = event.currentTarget;
            if (navigator.clipboard && window.isSecureContext) {
                navigator.clipboard.writeText(text).then(function() {
                    btn.textContent = 'Copied!';
                    setTimeout(function() { btn.textContent = 'Copy'; }, 2000);
                }).catch(function() {
                    fallbackCopy(text, btn);
                });
            } else {
                fallbackCopy(text, btn);
            }
        }
        function fallbackCopy(text, btn) {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); btn.textContent = 'Copied!'; }
            catch(e) { btn.textContent = 'Failed'; }
            document.body.removeChild(ta);
            setTimeout(function() { btn.textContent = 'Copy'; }, 2000);
        }
    </script>
</body>
</html>"""


def _format_interval(seconds: int) -> str:
    """Sync interval in the dashboard's wording: "1 hr", "15 min" or "45 sec"."""
    if seconds >= 3600:
        return f"{seconds // 3600} hr"
    if seconds >= 60:
        return f"{seconds // 60} min"
    return f"{seconds} sec"


def _format_interval_exact(seconds: int) -> str:
    """Sync interval for the log without rounding: "15 min", but "90 s"."""
    if seconds % 3600 == 0:
        return f"{seconds // 3600} hr"
    if seconds % 60 == 0:
        return f"{seconds // 60} min"
    return f"{seconds} s"


def _render_network_card() -> str:
    """Render the Network card as escaped HTML.

    Shows requested AND bound listeners separately even on partial failures,
    with a scheme-qualified client URL for each non-wildcard bound literal
    (respecting per-entry SSL). Wildcard binds are bind-only with no dialable
    URL. The source rule names the three bridge-owned facts (bound listener,
    accepted local address, peer) the dashboard gate checks.
    """
    from ..radicale.server import get_registry

    registry = get_registry()
    bound = registry.bound_listeners()
    requested = config.parse_server_hosts(config.SERVER_HOSTS)
    parts = []

    # Requested listeners — always shown, even when some bound.
    if requested:
        parts.append('<div style="margin-bottom:6px;color:#ccc;">Requested listeners:</div>')
        for r in requested:
            host = html.escape(str(r["host"]))
            port = r["port"]
            kind = r["kind"]
            if kind == "loopback":
                role = "DAV and dashboard"
            elif kind == "wildcard":
                role = "bind address, DAV only"
            elif kind == "invalid":
                role = "not parseable, will not bind"
            else:
                role = "remote DAV only"
            display_host = f"[{host}]" if ":" in host and not host.startswith("[") else host
            label = f"{display_host}:{port}" if port else host
            parts.append(
                f'<div class="url-box">'
                f'<div><label>{label} ({kind} — {role}; requested, not yet confirmed bound)</label></div>'
                f'</div>'
            )

    # Bound listeners — shown separately, with a dialable scheme URL for
    # each non-wildcard literal.
    if bound:
        parts.append('<div style="margin:6px 0;color:#ccc;">Bound listeners:</div>')
        for b in bound:
            host = html.escape(str(b["host"]))
            port = b["port"]
            ssl_on = bool(b.get("ssl", False))
            scheme = "https" if ssl_on else "http"
            ssl_flag = " (TLS)" if ssl_on else ""
            display_host = b["host"]
            if ":" in display_host and not display_host.startswith("["):
                display_host = f"[{display_host}]"
            if config.is_loopback_literal(b["host"]):
                role = "DAV and dashboard"
                url = f"{scheme}://{display_host}:{port}/"
                parts.append(
                    f'<div class="url-box">'
                    f'<div><label>{host}:{port}{ssl_flag} — {role}</label></div>'
                    f'<div><code>{html.escape(url)}</code></div>'
                    f'</div>'
                )
            elif config.is_wildcard_host(b["host"]):
                role = (
                    "bind address, DAV only (not a client URL; DAV clients use "
                    f"{scheme}://&lt;this host's concrete address&gt;:{port}/)"
                )
                parts.append(
                    f'<div class="url-box">'
                    f'<div><label>{host}:{port}{ssl_flag} — {role}</label></div>'
                    f'</div>'
                )
            else:
                role = "remote DAV only"
                url = f"{scheme}://{display_host}:{port}/"
                parts.append(
                    f'<div class="url-box">'
                    f'<div><label>{host}:{port}{ssl_flag} — {role}</label></div>'
                    f'<div><code>{html.escape(url)}</code></div>'
                    f'</div>'
                )
    elif requested:
        parts.append(
            '<div style="margin:6px 0;color:#888;">No listeners bound yet.</div>'
        )
    else:
        parts.append('<div style="color:#888;">No listeners configured</div>')

    failed = registry.failed_count()
    if failed:
        parts.append(
            f'<div style="margin-top:6px;color:#ff8a8a;">'
            f'{failed} listener(s) failed to bind'
            f'</div>'
        )

    parts.append(
        '<div style="margin-top:8px;font-size:12px;color:#888;">'
        'Only this computer can open this page. It answers a request only when '
        'the bridge can show the request arrived on a bound loopback listener '
        '(never a wildcard or remote bind), was accepted on a loopback address on '
        'that listener\'s port, and came from a loopback peer matching '
        'REMOTE_ADDR. The Host header must also name that loopback address and '
        'port, and changes must carry the page\'s CSRF token. Anything else gets '
        'a plain 404 (not found).'
        '</div>'
        '<div style="margin-top:8px;font-size:12px;color:#888;">'
        'Your CalDAV/CardDAV address is a listener address above followed by '
        '/&lt;account email&gt;/.'
        '</div>'
    )
    return "\n".join(parts)


def _recent_failure_link(user, recovery):
    if recovery is None:
        return ""
    observation, recovered_at = recovery
    with _bridge_status_lock:
        state = _bridge_status.get("account_states", {}).get(user, {}).get("state")
        if state == "error":
            return ""
        current = _report_failures.get(user)
        if current is None or (current.observation, current.recovered_at) != recovery:
            current = ReportFailure(secrets.token_urlsafe(24), observation, recovered_at)
            _report_failures[user] = current
    return (
        '<div class="fingerprint-help">'
        f'<a href="/.web/report?failure={current.marker}">Report this problem</a>'
        '</div>'
    )


def _render_dashboard():
    """Render the dashboard HTML with current status."""
    from .. import __version__

    def esc(value):
        return html.escape(str(value))

    sync_reports.prune()
    creds = Credentials()
    users = creds.list_users()

    # Use the registry's bound listeners for DAV URLs when available,
    # preferring loopback and falling back to a bound remote literal when no
    # loopback bound. Only before serving has been attempted do we fall back to
    # the configured LISTEN_ADDRESS/LISTEN_PORT. Once serving was
    # attempted/stopped with no usable listener bound, DAV URLs are not
    # advertised (the dashboard gate would deny them anyway).
    from ..radicale.server import get_registry

    registry = get_registry()
    base_url = registry.dav_base_url(config.SSL_ENABLED)
    if base_url is None:
        if registry.is_started or registry.is_stopped:
            # No usable bound listener after serving was attempted.
            base_url = None
        else:
            base_url = config.local_base_url(config.LISTEN_ADDRESS)

    with _bridge_status_lock:
        state = _bridge_status["state"]
        last_sync = _bridge_status.get("last_sync", "Never")
        cols = dict(_bridge_status.get("collections", {}))
        account_cols = dict(_bridge_status.get("collections_by_account", {}))
        collections_scope = _bridge_status.get("collections_scope") or "all configured accounts"
        status_error = _bridge_status.get("error")
        account_errors = {
            account: entry.get("error")
            for account, entry in _bridge_status.get("account_states", {}).items()
            if entry.get("state") == "error"
        }
        failures = dict(_report_failures)

    if not users:
        state = "disconnected"
        last_sync = None
        cols = {"calendars": 0, "contacts": 0, "tasks": 0}
        account_cols = {}
        collections_scope = "no configured accounts"
        status_error = None

    status_map = {
        "starting": "Starting...",
        "connected": "Connected",
        "error": "Error",
        "disconnected": "Disconnected",
    }
    status_text = status_map.get(state, state)

    filtered_account_cols = [account_cols[user] for user in users if user in account_cols]
    if filtered_account_cols:
        cols = _aggregate_collections(filtered_account_cols)
    def count(n, one, many):
        return f"{n} {one if n == 1 else many}"

    col_text = " \u00b7 ".join([
        count(cols.get("calendars", 0), "calendar", "calendars"),
        count(cols.get("contacts", 0), "address book", "address books"),
        count(cols.get("tasks", 0), "task list", "task lists"),
    ])
    collections_label = f"Collections ({collections_scope})"

    error_banner = ""
    if status_error:
        error_banner = (
            f'<div class="error-banner">{esc(status_error)} '
            '<a href="/.web/report">Report this problem</a></div>'
        )

    # Build sync log HTML
    if _sync_log:
        log_html = ""
        for entry in list(_sync_log)[:20]:
            entry_type = esc(entry['type'])
            type_class = f"type-{entry_type}"
            log_html += (
                f'<div class="log-entry">'
                f'<span class="time">{esc(entry["time"])}</span>'
                f'<span class="{type_class}">[{entry_type}]</span> '
                f'{esc(entry["message"])}'
                f'</div>'
            )
    else:
        log_html = '<div class="log-empty">No sync activity yet</div>'

    if users:
        login_panel_class = "hidden"
        login_required = "false"
        login_cancel = '<button class="account-action-btn" type="button" onclick="hideLoginPanel()">Cancel</button>'
        login_title = "Add or re-authenticate an account"
        login_copy = "Sign in with your SilentSuite account. Existing accounts stay configured; signing in again refreshes credentials for that account."
        account_html = ""
        for index, user in enumerate(users):
            dedicated_dav_password = creds.has_dedicated_dav_password(user)
            dav_password_label = "your Bridge DAV password" if dedicated_dav_password else "your current DAV password"
            # url_id is assigned for EVERY account before any branch so the
            # successful-bind branch (which uses it in the copy button) cannot
            # raise UnboundLocalError when base_url is not None.
            url_id = f"davUrl{index}"
            if base_url is not None:
                dav_url = config.account_dav_url(base_url, user)
                dav_url_html = (
                    '<div class="url-box">'
                    '<div>'
                    '<label>CalDAV/CardDAV URL</label>'
                    f'<code id="{url_id}">{esc(dav_url)}</code>'
                    '<div class="fingerprint-help">Username: your SilentSuite email &middot; '
                    f'Password: {dav_password_label}</div>'
                    '</div>'
                    f'<button class="copy-btn" onclick="copy(event, \'{url_id}\')">Copy</button>'
                    '</div>'
                    '<div style="font-size:12px;color:#f59e0b;margin-top:6px;">For calendar/contact apps only. Copy it into your app &mdash; do not open it in a web browser, which can expose your password in the address bar.</div>'
                )
            else:
                dav_url = ""
                dav_url_html = (
                    '<div class="url-box">'
                    '<div>'
                    '<label>CalDAV/CardDAV URL</label>'
                    '<code>DAV URL unavailable: no usable listener is bound. Check the network card above.</code>'
                    '</div>'
                    '</div>'
                )
            server_url = creds.get_server_url(user)
            fingerprint = _account_fingerprint(creds, user)
            fingerprint_id = f"accountFingerprint{index}"
            if fingerprint:
                fingerprint_html = (
                    '<div class="fingerprint-box">'
                    '<label>Account fingerprint</label>'
                    '<div class="fingerprint-row">'
                    '<div>'
                    f'<code id="{fingerprint_id}" class="hidden" data-revealed="false" '
                    f'data-fingerprint="{esc(fingerprint)}">Hidden until revealed</code>'
                    '<div class="fingerprint-help">Compare this with Android and the web app. '
                    'It is not a recovery secret.</div>'
                    '</div>'
                    '<div class="fingerprint-actions">'
                    f'<button class="copy-btn" onclick="toggleFingerprint(\'{fingerprint_id}\', this)">Reveal</button>'
                    f'<button class="copy-btn" data-copy-target="{fingerprint_id}" '
                    f'onclick="copy(event, \'{fingerprint_id}\')" disabled>Copy</button>'
                    '</div>'
                    '</div>'
                    '</div>'
                )
            else:
                fingerprint_html = (
                    '<div class="fingerprint-box">'
                    '<label>Account fingerprint</label>'
                    '<div class="fingerprint-help">Fingerprint unavailable. Re-authenticate this account if it does not appear.</div>'
                    '</div>'
                )
            account_attr = esc(user)
            ssl_note = (
                '<div style="font-size:12px;color:#60a5fa;margin-top:6px;">'
                "For Apple Internet Accounts, use Advanced setup with SSL and trust the localhost certificate."
                "</div>"
                if config.SSL_ENABLED
                else ""
            )
            history_owner, recovery = sync_reports.dashboard_history(creds, user)
            error_html = ""
            if user in account_errors:
                error = account_errors[user]
                error_text = {
                    REAUTH_REQUIRED: REAUTH_REQUIRED_TEXT,
                    "SyncTimeout": "The sync request timed out.",
                    "DavUnresolvedItemsError": "Some items could not be reconciled with DAV clients.",
                }.get(error, "This account failed to sync.")
                report_url = "/.web/report"
                failure = failures.get(user)
                if (
                    failure is not None
                    and creds.report_generation(user) == failure.observation.owner.generation
                    and sync_reports.is_current(user, failure.observation.owner)
                    and 0 <= time.time() - failure.observation.at < sync_reports.RETENTION
                ):
                    report_url += "?failure=" + failure.marker
                error_html = (
                    '<div class="fingerprint-help">'
                    f'{esc(error_text)} <a href="{report_url}">Report this problem</a>'
                    '</div>'
                )
            else:
                error_html = _recent_failure_link(user, recovery)
            clear_history = ""
            if history_owner is not None:
                control = _remember_report_selection(_report_clear_controls, ReportSelection(
                    user, history_owner, time.time() + _REPORT_CLEAR_LIFETIME,
                ))
                clear_history = (
                    f'<button type="button" class="account-action-btn" data-report-clear="{control}" '
                    'onclick="clearSyncHistory(this)">Clear sync report history</button>'
                )
            account_html += (
                '<div class="account-card">'
                f'<h4>{esc(user)}</h4>'
                f'{error_html}'
                f'<div class="account-meta">Server: <code>{esc(server_url)}</code></div>'
                f'{fingerprint_html}'
                f'{dav_url_html}'
                f'{ssl_note}'
                # DAV password reset stays on the command line: the dashboard admits any
                # loopback connection, which does not prove which OS user is calling.
                # The text names no stored account, so nothing from it ends up in a pasted command.
                '<div class="fingerprint-help">To get a new DAV password, start Bridge in a terminal '
                'with <code>--reset-dav-password</code> followed by this account\'s email.</div>'
                '<div class="account-actions">'
                f'{clear_history}'
                f'<button class="account-action-btn" data-account="{account_attr}" '
                'onclick="logoutAccount(this)">Log out locally</button>'
                f'<button class="account-action-btn danger" data-account="{account_attr}" '
                'onclick="removeAccount(this)">Remove account</button>'
                '</div>'
                '</div>'
            )
    else:
        login_panel_class = ""
        login_required = "true"
        # Nothing to go back to without an account, so no Cancel.
        login_cancel = ""
        login_title = "Set up your bridge account"
        login_copy = "Sign in here to store this account locally, start its sync thread, and reveal your CalDAV/CardDAV URL."
        account_html = '<div class="log-empty">No accounts configured yet. Sign in above to get started.</div>'

    # Logout keeps the decrypted local copy; keep a row so it can still be removed.
    try:
        from ..accounts import list_signed_out_accounts

        signed_out_users = list_signed_out_accounts(credentials=creds)
    except Exception as exc:  # noqa: BLE001 - the dashboard must still render
        logger.warning(
            "Could not list signed-out accounts (%s)",
            bounded_exception_class(exc),
        )
        signed_out_users = []
    for user in signed_out_users:
        account_attr = esc(user)
        account_html += (
            '<div class="account-card">'
            f'<h4>{esc(user)}</h4>'
            '<div class="account-meta">Signed out, local copy kept</div>'
            '<div class="account-actions">'
            f'<button class="account-action-btn danger" data-account="{account_attr}" '
            'onclick="removeAccount(this)">Remove local data</button>'
            '</div>'
            '</div>'
        )

    page = DASHBOARD_HTML
    page = page.replace("{{VERSION}}", esc(__version__))
    page = page.replace("{{ERROR_BANNER}}", error_banner)
    page = page.replace("{{STATUS_STATE}}", esc(state))
    page = page.replace("{{STATUS_TEXT}}", esc(status_text))
    page = page.replace("{{LAST_SYNC}}", esc(last_sync or "Never"))
    page = page.replace("{{COLLECTIONS_LABEL}}", esc(collections_label))
    page = page.replace("{{COLLECTIONS}}", esc(col_text))
    page = page.replace("{{ACCOUNT_LIST}}", account_html)
    page = page.replace("{{SYNC_LOG}}", log_html)
    # JSON-encode the CSRF token so it is always a valid JS string literal
    # (defence-in-depth: no dependency on the token charset for JS-safety).
    page = page.replace("{{CSRF_TOKEN}}", json.dumps(_dashboard_csrf_token))
    page = page.replace("{{LOGIN_PANEL_CLASS}}", login_panel_class)
    page = page.replace("{{LOGIN_REQUIRED}}", login_required)
    page = page.replace("{{LOGIN_CANCEL}}", login_cancel)
    page = page.replace("{{LOGIN_TITLE}}", esc(login_title))
    page = page.replace("{{LOGIN_COPY}}", esc(login_copy))
    page = page.replace("{{SERVER_URL}}", esc(config.ETEBASE_SERVER_URL))
    page = page.replace("{{SYNC_NOW_DISABLED}}", "" if users else " disabled")
    page = page.replace("{{SYNC_NOW_HINT}}", "" if users else esc(SYNC_NO_ACCOUNT_TEXT))

    interval = config.SYNC_INTERVAL
    page = page.replace("{{SYNC_INTERVAL}}", str(interval))
    page = page.replace("{{SYNC_INTERVAL_DISPLAY}}", esc(_format_interval(interval)))
    page = page.replace("{{NETWORK_CARD}}", _render_network_card())
    page = page.replace("{{E2EE_LOCK_PREFIX_CHECKED}}", " checked" if config.E2EE_LOCK_PREFIX else "")
    page = page.replace("{{OUTBOUND_SHARING_CHECKED}}", " checked" if config.outbound_sharing_enabled() else "")
    # Last, so nothing in it (account names) is taken for another placeholder.
    page = page.replace("{{BIRTHDAYS_SETTINGS}}", _render_birthdays_settings(users, esc))

    return page


def _render_birthdays_settings(users, esc):
    """Settings card with one Birthdays calendar checkbox per configured account.

    Every box starts unticked and disabled; the page reads each account's state from the
    server and enables the box only when that state is known."""
    if not users:
        return ""
    rows = ""
    for index, user in enumerate(users):
        box_id = f"birthdaysCalendar{index}"
        status_id = f"birthdaysCalendarStatus{index}"
        rows += (
            '<div style="margin:4px 0;">'
            f'<label style="font-size:13px;color:#ccc;"><input type="checkbox" id="{box_id}" '
            f'data-birthdays-account="{esc(user)}" data-birthdays-status="{status_id}" '
            f'onchange="setBirthdaysCalendar(this)" disabled> {esc(user)}</label>'
            f'<span id="{status_id}" role="status" style="font-size:12px;color:#ff8a8a;margin-left:8px;"></span>'
            '</div>'
        )
    return (
        '<div class="status-card" id="birthdaysSettings">'
        '<h3 style="font-size:14px;color:#888;margin-bottom:12px;text-transform:uppercase;'
        'letter-spacing:0.5px;">Birthdays calendar</h3>'
        f'{rows}'
        '</div>'
    )


def _network_card() -> dict:
    """Return network listener info for the dashboard status API.

    Includes requested AND bound listeners separately, with a
    scheme-qualified ``url`` for each non-wildcard bound literal (respecting
    per-entry SSL). Wildcard binds have ``url: null`` (not a dialable
    endpoint). The rule names the three bridge-owned facts the gate checks.
    """
    from ..radicale.server import get_registry

    registry = get_registry()
    requested = config.parse_server_hosts(config.SERVER_HOSTS)
    bound = registry.bound_listeners()
    dashboard_url = registry.dashboard_url(config.SSL_ENABLED)

    requested_summary = [
        {"host": r["host"], "port": r["port"], "kind": r["kind"]}
        for r in requested
    ]

    def _bound_entry(b: dict) -> dict:
        host = b["host"]
        ssl_on = bool(b.get("ssl", False))
        scheme = "https" if ssl_on else "http"
        if config.is_loopback_literal(host):
            role = "DAV and dashboard"
        elif config.is_wildcard_host(host):
            role = "DAV only (bind address, not a client URL)"
        else:
            role = "DAV only (remote)"
        display_host = host
        if ":" in display_host and not display_host.startswith("["):
            display_host = f"[{display_host}]"
        url = None if config.is_wildcard_host(host) else f"{scheme}://{display_host}:{b['port']}/"
        return {
            "host": host,
            "port": b["port"],
            "ssl": ssl_on,
            "role": role,
            "url": url,
        }

    bound_summary = [_bound_entry(b) for b in bound]

    return {
        "requested": requested_summary,
        "bound": bound_summary,
        "failed_count": registry.failed_count(),
        "dashboard_url": dashboard_url,
        "rule": (
            "Dashboard is served only when bridge-owned evidence proves the "
            "request arrived on a bound loopback listener (never wildcard or "
            "remote), was accepted on a loopback local address on that "
            "listener's port, and came from a loopback peer matching "
            "REMOTE_ADDR; the Host header must be a strict loopback authority "
            "whose port matches the listener, and mutating requests must carry "
            "the CSRF token. Anything else is a plain 404."
        ),
        "account_path_pattern": "/<email>/",
    }


# ---------------------------------------------------------------------------
# Report a problem
# ---------------------------------------------------------------------------

# Local request body cap for the report POST (the relay body limit is 32 KiB;
# the page's JSON adds escaping and the diagnostics object).
_REPORT_REQUEST_MAX_BYTES = 64 * 1024


def _report_diagnostics():
    """Build the report diagnostics in-process from ``_bridge_status``.

    Account names, server URLs and free-text error fields are reduced here
    (counted, compared to the hosted URL, or ignored) and never reach the
    page or the payload.
    """
    from .. import __version__
    from ..update import _is_frozen

    with _bridge_status_lock:
        state = _bridge_status.get("state")
        last_sync = _bridge_status.get("last_sync")
        account_entries = [
            {
                "state": entry.get("state"),
                "report_code": entry.get("report_code"),
                "last_sync": entry.get("last_sync"),
            }
            for entry in _bridge_status.get("account_states", {}).values()
        ]

    account_count = len(account_entries)
    server_urls = [config.ETEBASE_SERVER_URL]
    try:
        creds = Credentials()
        users = creds.list_users()
        account_count = len(users)
        if users:
            server_urls = [creds.get_server_url(user) for user in users]
        else:
            # Same rule as the dashboard: no accounts means Disconnected, not
            # a sync that is still starting.
            state = "disconnected"
    except Exception:
        pass

    return _report.build_diagnostics(
        state=state,
        last_sync=last_sync,
        account_entries=account_entries,
        account_count=account_count,
        server_urls=server_urls,
        app_version=__version__,
        platform=_report.platform_label(),
        frozen=_is_frozen(),
        tray=_report._tray_active,
        ssl=config.SSL_ENABLED,
        now=time.time(),
    )


def _script_json(value):
    """JSON for an inline <script>, safe against tag and line-separator breakouts."""
    return (
        json.dumps(value, ensure_ascii=False)
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _resolve_report_failure(marker):
    if not marker:
        return None
    with _bridge_status_lock:
        match = next(
            ((user, failure) for user, failure in _report_failures.items() if failure.marker == marker),
            None,
        )
    if match is None:
        return None
    user, failure = match
    observation = failure.observation
    frozen = sync_reports.snapshot(user, observation, recovered_at=failure.recovered_at)
    if frozen is None:
        return None
    context, expires = frozen
    with _bridge_status_lock:
        # A newer terminal observation can land during the history read.
        if _report_failures.get(user) != failure:
            return None
    return ReportSelection(user, observation.owner, expires, context)


def _render_report_page(marker=None):
    """Render the ordinary form, with frozen evidence for an exact current failure."""
    from .. import __version__

    diagnostics = _report_diagnostics()
    text = _report.preview_text(diagnostics)
    page = REPORT_HTML
    page = page.replace("{{VERSION}}", html.escape(str(__version__)))
    page = page.replace("{{DISCLOSURE}}", html.escape(_report.DISCLOSURE_TEXT))
    page = page.replace("{{PRIVACY_URL}}", html.escape(_report.PRIVACY_URL))
    page = page.replace("{{PREVIEW}}", html.escape(text))
    page = page.replace("{{CSRF_TOKEN}}", _script_json(_dashboard_csrf_token))
    page = page.replace("{{SUPPORT_EMAIL_JSON}}", _script_json(_report.SUPPORT_EMAIL))
    page = page.replace("{{DIAGNOSTICS_JSON}}", _script_json(diagnostics))
    page = page.replace("{{DIAGNOSTICS_TEXT_JSON}}", _script_json(text))
    frozen_activity = activity.snapshot(time.time(), diagnostics["app_version"])
    activity_key = (
        _remember_report_selection(_report_activity_forms, frozen_activity)
        if frozen_activity is not None else None
    )
    activity_log = frozen_activity.payload if frozen_activity is not None else None
    page = page.replace("{{ACTIVITY_SELECTION}}", _script_json(activity_key))
    page = page.replace("{{ACTIVITY_JSON}}", _script_json(activity_log))
    page = page.replace("{{ACTIVITY_PREVIEW}}",
                        html.escape(_report.preview_text(activity_log)) if activity_log else "")
    page = page.replace("{{ACTIVITY_DISABLED}}", "" if activity_log else "disabled")
    page = page.replace("{{ACTIVITY_EMPTY_CLASS}}", "hidden" if activity_log else "note")
    page = page.replace(
        "{{ACTIVITY_TRIMMED_CLASS}}",
        "note" if frozen_activity is not None and frozen_activity.dropped else "hidden",
    )
    selection = _resolve_report_failure(marker)
    key = _remember_report_selection(_report_forms, selection) if selection is not None else None
    context = selection.context if selection is not None else None
    page = page.replace("{{REPORT_SELECTION}}", _script_json(key))
    page = page.replace("{{SYNC_CONTEXT}}", _script_json(context))
    page = page.replace("{{NO_DESCRIPTION}}", _script_json(_report.NO_DESCRIPTION))
    page = page.replace("{{RELAY_BODY_LIMIT}}", str(_report.MAX_BODY_BYTES))
    page = page.replace("{{SYNC_FIELDS_CLASS}}", "" if context else "hidden")
    page = page.replace("{{SYNC_PREVIEW}}", html.escape(_report.preview_text(context)) if context else "")
    if context is not None:
        page = page.replace("Description (required, up to 4000 characters)",
                            "Description (optional, up to 4000 characters)")
        page = page.replace('id="reportSummary" autocomplete="off"',
                            'id="reportSummary" autocomplete="off" value="Bridge sync failed"')
    return page


def _handle_report_context(environ, *, clear=False):
    data, error = _read_json_body(environ)
    if error is not None:
        return error
    if not isinstance(data, dict) or not data or (
        set(data) != {"selection"} if clear else set(data) - {"selection", "activity_selection"}
    ):
        return _json_response(400, {"ok": False})
    if not clear:
        with CREDENTIALS_LOCK:
            stale = _stale_report_attachments(data)
        if stale:
            return _json_response(409, {"ok": False, "expired": True, **stale})
        return _json_response(200, {"ok": True})

    key = data["selection"]
    selection = _get_report_selection(_report_forms, key)
    if selection is None:
        selection = _get_report_selection(_report_clear_controls, key)
    if not _selection_current(selection):
        return _json_response(409, {"ok": False, "expired": True})
    if not sync_reports.clear(selection.user, selection.owner):
        return _json_response(409, {"ok": False})
    with _report_handles_lock:
        for registry in (_report_forms, _report_clear_controls):
            keys = [key for key, value in registry.items() if value.owner == selection.owner]
            for key in keys:
                del registry[key]
    return _json_response(200, {"ok": True})


def _activity_selection_current(frozen):
    return frozen is not None and activity.is_current(frozen)


def _stale_report_attachments(selections):
    stale = {}
    if "selection" in selections and not _selection_current(
        _get_report_selection(_report_forms, selections["selection"])
    ):
        stale["context_expired"] = True
    if "activity_selection" in selections and not _activity_selection_current(
        _get_report_selection(_report_activity_forms, selections["activity_selection"])
    ):
        stale["activity_expired"] = True
    return stale


def _report_selection_error(stale):
    outcome = "activity_expired" if "activity_expired" in stale else "context_expired"
    return _json_response(409, {"ok": False, "outcome": outcome, **stale})


def _handle_report_send(environ):
    """Validate the page's report and POST it to the relay exactly once.

    Nothing about the report is logged or printed. Validation errors return
    before any network access.
    """
    try:
        content_length = int(environ.get("CONTENT_LENGTH", 0) or 0)
    except (TypeError, ValueError):
        content_length = -1
    if content_length < 0:
        return _json_response(400, {"ok": False, "outcome": "invalid", "error": "Invalid JSON"})
    if content_length > _REPORT_REQUEST_MAX_BYTES:
        return _json_response(413, {"ok": False, "outcome": "invalid", "error": "The report is too large to send."})
    raw = environ["wsgi.input"].read(content_length) if content_length else b""
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return _json_response(400, {"ok": False, "outcome": "invalid", "error": "Invalid JSON"})
    if not isinstance(data, dict):
        return _json_response(400, {"ok": False, "outcome": "invalid", "error": "Invalid report."})
    key = data.pop("selection", None)
    activity_key = data.pop("activity_selection", None)
    include_context = data.pop("include_sync_context", False)
    if type(include_context) is not bool:
        return _json_response(400, {"ok": False, "outcome": "invalid", "error": "Invalid sync history selection."})
    if activity_key is not None and not isinstance(activity_key, str):
        return _json_response(400, {"ok": False, "outcome": "invalid", "error": "Invalid Bridge activity selection."})
    include_activity = activity_key is not None
    selections = {}
    if include_context:
        selections["selection"] = key
    if include_activity:
        selections["activity_selection"] = activity_key
    selection = _get_report_selection(_report_forms, key)
    frozen_activity = _get_report_selection(_report_activity_forms, activity_key)
    if (include_context and selection is None) or (include_activity and frozen_activity is None):
        with CREDENTIALS_LOCK:
            return _report_selection_error(_stale_report_attachments(selections))
    try:
        body = _report.serialize_payload(_report.build_payload(
            data, sync_context=selection.context if include_context and selection else None,
            activity_log=frozen_activity.payload if frozen_activity else None,
            guided=selection is not None,
        ))
    except _report.ReportError as exc:
        return _json_response(400, {"ok": False, "outcome": "invalid", "error": str(exc)})

    if selections:
        # Authorize the exact body against current credentials at dispatch.
        # Leave the credential lock free during the remote POST.
        with CREDENTIALS_LOCK:
            stale = _stale_report_attachments(selections)
        if stale:
            return _report_selection_error(stale)
    outcome = _report.send_report(
        body, transport=_report_transport, has_sync_context=include_context, has_activity=include_activity,
    )
    if outcome in {_report.OUTCOME_UNSUPPORTED_SYNC_CONTEXT, _report.OUTCOME_UNSUPPORTED_ATTACHMENT}:
        return _json_response(400, {"ok": False, "outcome": outcome})
    if outcome == _report.OUTCOME_SENT:
        return _json_response(200, {"ok": True, "outcome": outcome})
    return _json_response(502, {"ok": False, "outcome": outcome})


# Injectable relay transport for tests; None uses urllib.
_report_transport = None


REPORT_HTML = r"""<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Report a problem - SilentSuite Bridge</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            background: #0a0a0a;
            color: #e0e0e0;
            padding: 40px 20px;
        }
        .container { max-width: 680px; margin: 0 auto; }
        h1 { font-size: 28px; color: #fff; margin-bottom: 4px; }
        .version { color: #888; font-size: 13px; margin-bottom: 24px; }
        .card {
            background: #1a1a1a;
            border: 1px solid #333;
            border-radius: 12px;
            padding: 24px;
            margin-bottom: 20px;
        }
        a { color: #4ade80; text-decoration: none; }
        label { display: block; font-size: 13px; color: #aaa; margin: 14px 0 6px; }
        .kind label { display: inline; margin-right: 16px; color: #ccc; font-size: 14px; }
        .check label { display: inline; color: #ccc; font-size: 14px; }
        input[type=text], input[type=email], textarea {
            width: 100%;
            background: #111;
            color: #fff;
            border: 1px solid #333;
            border-radius: 8px;
            padding: 10px 12px;
            font-size: 14px;
            font-family: inherit;
        }
        textarea { min-height: 160px; resize: vertical; }
        .note { color: #888; font-size: 12px; margin-top: 4px; }
        pre {
            background: #111;
            border: 1px solid #2a2a2a;
            border-radius: 8px;
            padding: 12px;
            font-size: 12px;
            color: #ccc;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            margin-top: 8px;
        }
        .disclosure { font-size: 13px; color: #bbb; line-height: 1.5; margin: 18px 0; }
        .actions { display: flex; gap: 10px; flex-wrap: wrap; }
        button {
            background: #333;
            color: #fff;
            border: none;
            border-radius: 8px;
            padding: 10px 16px;
            cursor: pointer;
            font-size: 14px;
        }
        button.primary { background: #059669; }
        button:disabled { opacity: 0.5; cursor: default; }
        .message { margin-top: 14px; font-size: 14px; }
        .message.error { color: #ff6b6b; }
        .hidden { display: none; }
    </style>
</head>
<body>
    <div class="container">
        <h1>Report a problem</h1>
        <div class="version">SilentSuite Bridge v{{VERSION}} &middot; <a href="/.web/">Back to dashboard</a></div>

        <div class="card hidden" id="reportThanks">Thanks, your report was sent.</div>

        <div class="card" id="reportForm">
            <div class="kind">
                <input type="radio" name="kind" id="kindProblem" value="problem" checked>
                <label for="kindProblem">Problem</label>
                <input type="radio" name="kind" id="kindFeature" value="feature">
                <label for="kindFeature">Feature request</label>
            </div>

            <label for="reportSummary">Summary (required, up to 120 characters)</label>
            <input type="text" id="reportSummary" autocomplete="off">

            <label for="reportDescription">Description (required, up to 4000 characters)</label>
            <textarea id="reportDescription"></textarea>

            <label for="reportContact">Reply email (optional)</label>
            <input type="email" id="reportContact" autocomplete="email">
            <div class="note">I recommend adding one. Any address works, even an alias. Then I can tell you when it's fixed, or ask you about it if I can't work out the problem myself.</div>

            <div class="check" style="margin-top:16px;">
                <input type="checkbox" id="includeDiagnostics" checked>
                <label for="includeDiagnostics">Include diagnostic info</label>
            </div>
            <div id="diagnosticsPreview">
                <div class="note">This exact text will be sent with your report:</div>
                <pre id="diagnosticsText">{{PREVIEW}}</pre>
            </div>

            <div class="check" style="margin-top:16px;">
                <input type="checkbox" id="includeActivity" autocomplete="off" {{ACTIVITY_DISABLED}}>
                <label for="includeActivity">Include recent Bridge setup and sync details</label>
            </div>
            <div class="{{ACTIVITY_EMPTY_CLASS}}" id="activityEmpty">
                No recent setup or sync details are available from this running Bridge.
            </div>
            <div class="hidden" id="activityPreview">
                <div class="note">Recorded by this running Bridge in the last 7 days, for all accounts. No names, addresses or file contents. Activity from separate commands is unavailable here. Counts are grouped by hour and capped at 255. The text below is exactly what you’ll share.</div>
                <div class="{{ACTIVITY_TRIMMED_CLASS}}">Some older details were not kept, to keep this report small.</div>
                <pre id="activityText">{{ACTIVITY_PREVIEW}}</pre>
            </div>

            <div class="{{SYNC_FIELDS_CLASS}}" id="syncContextFields">
                <div class="check" style="margin-top:16px;">
                    <input type="checkbox" id="includeSyncContext" checked>
                    <label for="includeSyncContext">Include this sync failure and recent sync history</label>
                </div>
                <div id="syncContextPreview">
                    <div class="note">This includes the selected failure and up to one week of sync history for this account.</div>
                    <pre>{{SYNC_PREVIEW}}</pre>
                </div>
                <button type="button" id="clearSyncContext">Clear sync report history</button>
            </div>

            <p class="disclosure">{{DISCLOSURE}} <a href="{{PRIVACY_URL}}" target="_blank" rel="noopener">Privacy policy</a></p>

            <div class="actions">
                <button type="button" class="primary" id="reportSend">Send</button>
                <button type="button" id="reportEmail">Email instead</button>
                <button type="button" id="reportCopy">Copy</button>
            </div>
            <div class="note" role="status" id="reportSize"></div>
            <div class="message" role="status" id="reportMessage"></div>
        </div>
    </div>
    <script>
        (function() {
            var CSRF = {{CSRF_TOKEN}};
            var SUPPORT_EMAIL = {{SUPPORT_EMAIL_JSON}};
            // Frozen when the page was rendered; sent unchanged and shown above.
            var DIAGNOSTICS = {{DIAGNOSTICS_JSON}};
            var DIAGNOSTICS_TEXT = {{DIAGNOSTICS_TEXT_JSON}};
            var SELECTION = {{REPORT_SELECTION}};
            var context = {{SYNC_CONTEXT}};
            var ACTIVITY_SELECTION = {{ACTIVITY_SELECTION}};
            var activity = {{ACTIVITY_JSON}};
            var NO_DESCRIPTION = {{NO_DESCRIPTION}};
            var BODY_LIMIT = {{RELAY_BODY_LIMIT}};

            var include = document.getElementById('includeDiagnostics');
            var preview = document.getElementById('diagnosticsPreview');
            var includeActivity = document.getElementById('includeActivity');
            var activityPreview = document.getElementById('activityPreview');
            var includeSync = document.getElementById('includeSyncContext');
            var syncFields = document.getElementById('syncContextFields');
            var syncPreviewPanel = document.getElementById('syncContextPreview');
            var clearBtn = document.getElementById('clearSyncContext');
            var sendBtn = document.getElementById('reportSend');
            var message = document.getElementById('reportMessage');
            var diagnosticsTouched = false;
            var sendLocked = false;
            var rejectedSync = false;
            var rejectedActivity = false;
            var historyChannel = SELECTION && typeof BroadcastChannel === 'function'
                ? new BroadcastChannel('silentsuite-report-history') : null;

            function kind() {
                return document.getElementById('kindFeature').checked ? 'feature' : 'problem';
            }
            function field(id) { return document.getElementById(id).value; }
            function syncIncluded() {
                return context !== null && kind() === 'problem' && includeSync.checked;
            }
            function activityIncluded() {
                return activity !== null && includeActivity.checked;
            }
            function description() {
                var value = field('reportDescription');
                return SELECTION && kind() === 'problem' && /^[ \t\n\r]*$/.test(value) ? NO_DESCRIPTION : value;
            }
            function finalBody() {
                var body = {
                    schema: 1,
                    kind: kind(),
                    surface: 'bridge',
                    summary: field('reportSummary'),
                    description: description()
                };
                var contact = field('reportContact').trim();
                if (contact) body.contact_email = contact;
                if (include.checked) body.diagnostics = DIAGNOSTICS;
                if (syncIncluded()) body.sync_context = context;
                if (activityIncluded()) body.activity_log = activity;
                return new TextEncoder().encode(JSON.stringify(body));
            }
            function syncPreview() {
                preview.classList.toggle('hidden', !include.checked);
                activityPreview.classList.toggle('hidden', !activityIncluded());
                syncFields.classList.toggle('hidden', context === null || kind() !== 'problem');
                syncPreviewPanel.classList.toggle('hidden', !syncIncluded());
                var oversized = finalBody().byteLength > BODY_LIMIT;
                document.getElementById('reportSize').textContent = oversized
                    ? 'This report is too large to send. Shorten it or untick an attachment.' : '';
                sendBtn.disabled = sendLocked || oversized ||
                    (rejectedSync && syncIncluded()) || (rejectedActivity && activityIncluded());
            }
            function localRequest(action, data) {
                return fetch('/.web/api/report' + action, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', 'X-SilentSuite-CSRF': CSRF},
                    body: JSON.stringify(data)
                });
            }
            function dropContext(text) {
                context = null;
                includeSync.checked = false;
                syncPreviewPanel.querySelector('pre').textContent = '';
                showMessage(text, false);
                syncPreview();
            }
            function dropExpired(data) {
                if (data.context_expired) dropContext('This sync history is no longer available.');
                if (data.activity_expired) {
                    activity = null;
                    includeActivity.checked = false;
                    includeActivity.disabled = true;
                    document.getElementById('activityText').textContent = '';
                    document.getElementById('activityEmpty').classList.remove('hidden');
                    syncPreview();
                }
            }
            function selections(includedOnly) {
                var keys = {};
                if (includedOnly ? syncIncluded() : context !== null) keys.selection = SELECTION;
                if (includedOnly ? activityIncluded() : activity !== null) keys.activity_selection = ACTIVITY_SELECTION;
                return keys;
            }
            function refreshContext() {
                var keys = selections(false);
                if (!Object.keys(keys).length) return;
                localRequest('/context', keys).then(async function(response) {
                    if (response.status === 409) dropExpired(await response.json());
                }).catch(function() {});
            }
            if (historyChannel) historyChannel.addEventListener('message', refreshContext);
            window.addEventListener('focus', refreshContext);

            function withCurrentContext(action) {
                var keys = selections(true);
                if (!Object.keys(keys).length) { action(); return; }
                localRequest('/context', keys).then(async function(response) {
                    if (response.status === 409) {
                        dropExpired(await response.json());
                        showMessage('Some report details are no longer available. Review the report and try again.', true);
                    } else if (!response.ok) {
                        showMessage('Could not check the report details. Try again or untick them.', true);
                    } else if (JSON.stringify(keys) === JSON.stringify(selections(true))) {
                        action();
                    } else {
                        showMessage('The selected report details changed. Review them and try again.', true);
                    }
                }).catch(function() {
                    showMessage('Could not check the report details. Try again or untick them.', true);
                });
            }
            function showMessage(text, isError) {
                message.textContent = text;
                message.className = isError ? 'message error' : 'message';
            }
            function reportText() {
                var lines = [
                    'Kind: ' + (kind() === 'feature' ? 'Feature request' : 'Problem'),
                    'Surface: bridge',
                    'Summary: ' + field('reportSummary'),
                    '',
                    'Description:',
                    description()
                ];
                var contact = field('reportContact').trim();
                if (contact) lines.push('', 'Reply email: ' + contact);
                if (include.checked) lines.push('', 'Diagnostics:', DIAGNOSTICS_TEXT);
                if (syncIncluded()) lines.push('', '--- Sync context ---', JSON.stringify(context, null, 2));
                if (activityIncluded()) lines.push('', '--- Activity log ---', JSON.stringify(activity, null, 2));
                return lines.join('\n');
            }

            document.getElementById('kindProblem').addEventListener('change', function() {
                if (!diagnosticsTouched) include.checked = true;
                syncPreview();
            });
            document.getElementById('kindFeature').addEventListener('change', function() {
                if (!diagnosticsTouched) include.checked = false;
                includeSync.checked = false;
                syncPreview();
            });
            include.addEventListener('change', function() {
                diagnosticsTouched = true;
                syncPreview();
            });

            includeSync.addEventListener('change', syncPreview);
            includeActivity.checked = false;
            includeActivity.addEventListener('change', syncPreview);
            document.getElementById('reportForm').addEventListener('input', syncPreview);
            clearBtn.addEventListener('click', function() {
                clearBtn.disabled = true;
                localRequest('/clear', {selection: SELECTION}).then(function(response) {
                    if (!response.ok) throw new Error();
                    dropContext('Sync report history cleared.');
                    if (historyChannel) historyChannel.postMessage('cleared');
                }).catch(function() {
                    clearBtn.disabled = false;
                    showMessage('Could not clear sync report history. Open the report again from the dashboard.', true);
                });
            });

            document.getElementById('reportEmail').addEventListener('click', function() {
                withCurrentContext(function() {
                    var subject = '[Bridge ' + (kind() === 'feature' ? 'feature request' : 'problem') + '] ' + field('reportSummary');
                    window.location.href = 'mailto:' + SUPPORT_EMAIL +
                        '?subject=' + encodeURIComponent(subject) +
                        '&body=' + encodeURIComponent(reportText());
                });
            });

            function copyReport() {
                var text = reportText();
                function fallback() {
                    var area = document.createElement('textarea');
                    area.value = text;
                    document.body.appendChild(area);
                    area.select();
                    var ok = false;
                    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
                    document.body.removeChild(area);
                    showMessage(ok ? 'Copied.' : 'Copy failed; select the text and copy it manually.', !ok);
                }
                if (navigator.clipboard && window.isSecureContext) {
                    navigator.clipboard.writeText(text).then(function() {
                        showMessage('Copied.', false);
                    }, fallback);
                } else {
                    fallback();
                }
            }

            document.getElementById('reportCopy').addEventListener('click', function() {
                withCurrentContext(copyReport);
            });

            sendBtn.addEventListener('click', function() {
                if (sendBtn.disabled) return;
                sendLocked = true;
                syncPreview();
                showMessage('Sending...', false);
                var request = {
                    kind: kind(),
                    summary: field('reportSummary'),
                    description: description(),
                    contact_email: field('reportContact').trim(),
                    diagnostics: include.checked ? DIAGNOSTICS : null,
                    selection: SELECTION,
                    include_sync_context: syncIncluded(),
                    activity_selection: activityIncluded() ? ACTIVITY_SELECTION : null
                };
                localRequest('', request).then(async function(response) {
                    var data = await response.json();
                    if (response.status === 200 && data.outcome === 'sent') {
                        document.getElementById('reportForm').classList.add('hidden');
                        document.getElementById('reportThanks').classList.remove('hidden');
                    } else if (response.status === 400 &&
                               ['unsupported_sync_context', 'unsupported_attachment'].includes(data.outcome)) {
                        rejectedSync = request.include_sync_context;
                        rejectedActivity = request.activity_selection !== null;
                        sendLocked = false;
                        var text = rejectedActivity
                            ? 'The report service rejected the added details. Copy or Email instead, or untick them and press Send again.'
                            : 'The report service rejected sync history. Copy or Email instead, or untick sync history and press Send again.';
                        showMessage(text, true);
                    } else if (response.status === 409) {
                        sendLocked = false;
                        dropExpired(data);
                        showMessage('Some report details are no longer available. Review the report and press Send again.', true);
                    } else if ((response.status === 400 || response.status === 413) && data.outcome === 'invalid') {
                        sendLocked = false;
                        showMessage(data.error || 'Please check the form.', true);
                    } else {
                        throw new Error();
                    }
                    syncPreview();
                }).catch(function() {
                    showMessage("We couldn't confirm your report was sent. Use Email instead or Copy to send it another way.", true);
                });
            });

            syncPreview();
        })();
    </script>
</body>
</html>
"""


class Web(BaseWeb):
    """SilentSuite Bridge dashboard web module for Radicale."""

    def __init__(self, configuration):
        super().__init__(configuration)

    def get(self, environ, base_prefix, path, user, *context):
        response = self._get(environ, path)
        return (*response, None) if context else response

    def _get(self, environ, path):
        """Serve the dashboard for Radicale's web endpoint."""
        # #720 loopback evidence gate — evidence, then Host, then CSRF
        denial = _check_dashboard_access(environ)
        if denial is not None:
            return denial

        if path in ("", "/", "/.web", "/.web/"):
            return _management_page(_render_dashboard())

        if path == "/.web/report":
            query = urllib.parse.parse_qs(environ.get("QUERY_STRING", ""))
            marker = query.get("failure", [None])[0]
            return _management_page(_render_report_page(marker))

        # API endpoint for JSON status
        if path == "/.web/api/status":
            with _bridge_status_lock:
                status = dict(_bridge_status)
                status["collections"] = dict(_bridge_status.get("collections", {}))
                status["collections_by_account"] = dict(
                    _bridge_status.get("collections_by_account", {})
                )
            data = {
                "status": status,
                "network": _network_card(),
                "log": list(_sync_log)[:20],
            }
            return (
                200,
                {"Content-Type": "application/json"},
                json.dumps(data).encode(),
            )

        if path.startswith("/.web/api/sync/"):
            request_id = path.removeprefix("/.web/api/sync/")
            data = _sync_request_status(request_id)
            if data is None:
                return _json_response(404, {"error": "Sync request not found"})
            return _json_response(200, data)

        # Live sync progress — polled by the dashboard while a sync is running.
        if path == "/.web/api/progress":
            from ..radicale.storage import _sync_threads, _sync_threads_lock
            is_syncing = False
            sync_started_at = None
            last_sync_duration = None
            latest_completed_sync = None
            with _sync_threads_lock:
                threads = list(_sync_threads.values())
            for thread in threads:
                if getattr(thread, "is_syncing", False):
                    is_syncing = True
                    started_at = getattr(thread, "sync_started_at", None)
                    if started_at is not None:
                        if sync_started_at is None or started_at < sync_started_at:
                            sync_started_at = started_at

                completed_at = getattr(thread, "last_sync", None)
                if (
                    getattr(thread, "last_sync_duration", None) is not None
                    and completed_at is not None
                    and (latest_completed_sync is None or completed_at > latest_completed_sync)
                ):
                    latest_completed_sync = completed_at
                    last_sync_duration = thread.last_sync_duration
            data = {
                "is_syncing": is_syncing,
                "sync_started_at": sync_started_at,
                "last_sync_duration": last_sync_duration,
            }
            with _bridge_status_lock:
                data["collections"] = dict(_bridge_status.get("collections", {}))
            return (
                200,
                {"Content-Type": "application/json"},
                json.dumps(data).encode(),
            )

        # Diagnostic: dump all cached items
        if path == "/.web/api/dump":
            if not config.DASHBOARD_DUMP_ENABLED:
                return (404, {}, b"Not found")
            if not _has_valid_csrf(environ):
                return _csrf_error()
            from ..local_cache import db, models
            try:
                with db.atomic_connection():
                    result = {"collections": []}
                    for col in models.CollectionEntity.select():
                        items = col.items
                        result["collections"].append({
                            "dirty": col.dirty,
                            "new": col.new,
                            "deleted": col.deleted,
                            "dav_revision": col.dav_revision,
                            "item_count": items.count(),
                            "item_states": {
                                "dirty": items.where(
                                    models.ItemEntity.dirty
                                ).count(),
                                "new": items.where(
                                    models.ItemEntity.new
                                ).count(),
                                "deleted": items.where(
                                    models.ItemEntity.deleted
                                ).count(),
                            },
                        })
                return (
                    200,
                    {"Content-Type": "application/json"},
                    json.dumps(result, indent=2).encode(),
                )
            except Exception as e:
                logger.warning(
                    "Dashboard dump failed (%s)",
                    bounded_exception_class(e),
                )
                return (
                    500,
                    {"Content-Type": "application/json"},
                    json.dumps({"error": "Failed to dump dashboard diagnostics"}).encode(),
                )

        # API endpoint for current settings
        if path == "/.web/api/settings":
            from ..outbound_sharing import sharing_status

            sharing_enabled = config.outbound_sharing_enabled()
            data = {
                "syncInterval": config.SYNC_INTERVAL,
                "e2eeLockPrefix": config.E2EE_LOCK_PREFIX,
                config.OUTBOUND_SHARING_SETTING: sharing_enabled,
                "outboundSharingStatus": sharing_status(sharing_enabled),
            }
            return _json_response(200, data)

        # Read-only Birthdays calendar state of one account (Settings card)
        if path == "/.web/api/accounts/birthdays":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            return _handle_birthdays_state_request(environ)

        return (404, {}, b"Not found")

    def post(self, environ, base_prefix, path, user, *context):
        response = self._post(environ, path)
        return (*response, None) if context else response

    def _post(self, environ, path):
        """Handle POST requests for API endpoints."""
        # #720 loopback evidence gate — evidence, then Host, then CSRF
        denial = _check_dashboard_access(environ)
        if denial is not None:
            return denial

        # Trigger immediate sync
        if path == "/.web/api/sync":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            request = _create_sync_request()
            if request is None:
                from ..accounts import list_accounts

                return _json_response(503, {
                    "ok": False,
                    "error": SYNC_NOT_RUNNING_TEXT if list_accounts() else SYNC_NO_ACCOUNT_TEXT,
                })
            log_sync_event("info", "Manual sync triggered from dashboard")
            return _json_response(202, {"ok": True, **request})

        # Inline dashboard account login/setup
        if path == "/.web/api/accounts/login":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            return _handle_account_login(environ)

        # Local account actions
        if path == "/.web/api/accounts/logout":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            return _handle_account_mutation(environ, "logout")

        if path == "/.web/api/accounts/remove":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            return _handle_account_mutation(environ, "remove")

        # Turn one account's Birthdays calendar on or off (#738)
        if path == "/.web/api/accounts/birthdays":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            return _handle_birthdays_request(environ)

        if path in ("/.web/api/report/context", "/.web/api/report/clear"):
            if not _has_valid_csrf(environ):
                return _csrf_error()
            return _handle_report_context(environ, clear=path.endswith("/clear"))

        # Report a problem: the only route that contacts the report relay.
        if path == "/.web/api/report":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            return _handle_report_send(environ)

        # Update settings
        if path == "/.web/api/settings":
            if not _has_valid_csrf(environ):
                return _csrf_error()
            data, error_response = _read_json_body(environ)
            if error_response:
                return error_response
            if not isinstance(data, dict):
                return _json_response(400, {"error": "Settings must be a JSON object"})
            # Checked before any write so a bad value never leaves a half-applied update.
            sharing = config.OUTBOUND_SHARING_SETTING
            for key in ("e2eeLockPrefix", sharing):
                if key in data and not isinstance(data[key], bool):
                    return _json_response(400, {"error": f"{key} must be true or false"})

            if "syncInterval" in data:
                new_interval = int(data["syncInterval"])
                if new_interval < 30:
                    new_interval = 30  # enforce minimum

                # Save through the shared safe writer: settings.json also holds
                # the durable network profile, which a failed write must not destroy.
                try:
                    config.save_settings({"syncInterval": new_interval})
                except config.SettingsDurabilityError:
                    return _json_response(
                        500,
                        {"error": "settings.json was replaced but not confirmed durable; retry to confirm the sync interval"},
                    )
                except config.SettingsLockError:
                    # Another writer (for example --install-autostart) held the
                    # settings lock; nothing was read or written.
                    return _json_response(
                        503,
                        {"error": "Another bridge process is updating settings.json; the sync interval was not changed, retry shortly"},
                    )
                except (config.SettingsFileError, OSError):
                    return _json_response(
                        500,
                        {"error": "Could not write settings.json; the sync interval was not changed"},
                    )

                # Update running config
                config.SYNC_INTERVAL = new_interval

                # Update all running SyncThreads
                from ..radicale.storage import _sync_threads, _sync_threads_lock

                with _sync_threads_lock:
                    threads = list(_sync_threads.values())
                for thread in threads:
                    if thread.is_alive():
                        thread.set_interval(new_interval)

                log_sync_event("info", f"Sync interval changed to {_format_interval_exact(new_interval)}")

            if "e2eeLockPrefix" in data:
                enabled = data["e2eeLockPrefix"]
                try:
                    config.save_settings({"e2eeLockPrefix": enabled})
                except config.SettingsDurabilityError:
                    return _json_response(
                        500,
                        {"error": "settings.json was replaced but not confirmed durable; retry to confirm the lock setting"},
                    )
                except config.SettingsLockError:
                    return _json_response(
                        503,
                        {"error": "Another bridge process is updating settings.json; the lock setting was not changed, retry shortly"},
                    )
                except (config.SettingsFileError, OSError):
                    return _json_response(
                        500,
                        {"error": "Could not write settings.json; the lock setting was not changed"},
                    )
                config.E2EE_LOCK_PREFIX = enabled

            saved = {"ok": True, "syncInterval": config.SYNC_INTERVAL}
            if "e2eeLockPrefix" in data:
                saved["e2eeLockPrefix"] = config.E2EE_LOCK_PREFIX
            if sharing in data:
                try:
                    config.save_settings({sharing: data[sharing]})
                except config.SettingsDurabilityError:
                    return _json_response(500, {"error": "External sharing setting was not confirmed durable"})
                except config.SettingsLockError:
                    return _json_response(503, {"error": "Another Bridge process is updating settings. Retry shortly."})
                except (config.SettingsFileError, OSError):
                    return _json_response(500, {"error": "Could not save the external sharing setting"})
                saved[sharing] = config.outbound_sharing_enabled()
            return _json_response(200, saved)

        return (404, {}, b"Not found")
