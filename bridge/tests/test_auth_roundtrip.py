"""Round-trip tests for the bridge's CalDAV/CardDAV client auth path.

When a CalDAV client (Outlook, Thunderbird, Apple Calendar, DAVx⁵, etc.)
talks to the bridge, it presents HTTP Basic credentials. The bridge does
NOT call out to the Etebase server to validate them — the prior browser
auth flow has already proven the user's identity and stored a PBKDF2
hash of the password locally. This module exercises that local
verification path end-to-end:

    Credentials.set_etebase + set_password_salt + set_password_hash
        ↓ (persist)
    Auth(configuration).login(username, password)
        ↓ (PBKDF2 verify against stored hash)
    returns username on success, "" on failure

Plus the legacy SHA-256 → PBKDF2 auto-upgrade path, which exists so
credentials saved by older bridge versions keep working but get migrated
on next successful login.

The Etebase-side auth flow (login_challenge / signed-response handshake
against the server) is covered by the server-side tests in PR #21 PR B.
"""

from __future__ import annotations

import hashlib
import hmac as hmac_mod
import os
import secrets as secrets_mod
import threading
from unittest.mock import MagicMock

import pytest

from silentsuite_bridge import accounts as accounts_module
from silentsuite_bridge import config
from silentsuite_bridge.accounts import store_authenticated_account
from silentsuite_bridge.radicale import auth as auth_module
from silentsuite_bridge.radicale.auth import Auth
from silentsuite_bridge.radicale.creds import CREDENTIALS_LOCK, Credentials


def _radicale_config_stub():
    """Minimal stand-in for `radicale.config.Configuration` — BaseAuth only
    reads `lc_username` and `strip_domain` from it during __init__."""
    cfg = MagicMock()
    cfg.get.side_effect = lambda section, key: False
    return cfg

USERNAME = "alice@example.com"
PASSWORD = "correct horse battery staple"


@pytest.fixture
def creds_file(tmp_path, monkeypatch):
    """Point both `Credentials()` and `Auth()` at a per-test JSON file."""
    path = tmp_path / "creds.json"
    monkeypatch.setattr(config, "CREDS_FILE", str(path))
    return str(path)


def _seed_pbkdf2_user(
    creds_file: str,
    *,
    username: str = USERNAME,
    password: str = PASSWORD,
    server_url: str = "https://test.silentsuite.io",
    stored_session: str = "fake-session-blob",
):
    """Persist a user with a fresh PBKDF2 password hash, exactly the way
    the browser auth flow does in `auth_browser.py`."""
    creds = Credentials(filename=creds_file)
    creds.set_etebase(username, stored_session, server_url)
    salt = os.urandom(32)
    pwd_hash = hashlib.pbkdf2_hmac(
        "sha256", password.encode(), salt, 600000
    ).hex()
    creds.set_password_salt(username, salt.hex())
    creds.set_password_hash(username, pwd_hash)
    creds.save()
    return creds


def _seed_legacy_sha256_user(
    creds_file: str,
    *,
    username: str = USERNAME,
    password: str = PASSWORD,
):
    """Persist a user with the pre-PBKDF2 unsalted-SHA-256 hash. Earlier
    bridge versions stored hashes this way; the auth path must still
    accept them and silently upgrade on first successful login."""
    creds = Credentials(filename=creds_file)
    creds.set_etebase(username, "fake-session", "https://test.silentsuite.io")
    creds.set_password_hash(username, hashlib.sha256(password.encode()).hexdigest())
    # Note: NO password_salt set — that's how the auth path detects legacy.
    creds.save()
    return creds


@pytest.fixture
def auth(creds_file):
    """An Auth instance. Construct *after* `creds_file` is in place so the
    monkeypatched config.CREDS_FILE is what gets read."""
    return Auth(_radicale_config_stub())


class TestCredentialRequired:
    def test_empty_username_is_rejected(self, auth):
        assert auth.login("", PASSWORD) == ""

    def test_empty_password_is_rejected(self, auth, creds_file):
        _seed_pbkdf2_user(creds_file)
        assert auth.login(USERNAME, "") == ""

    def test_unknown_user_is_rejected(self, auth):
        # No credentials seeded — the user simply doesn't exist locally.
        assert auth.login("ghost@example.com", PASSWORD) == ""

    def test_user_with_no_password_hash_is_rejected(self, auth, creds_file):
        # An account that exists in the credentials file but never had a
        # password hash stored (e.g. a partial/aborted browser auth)
        # must not be allowed in.
        creds = Credentials(filename=creds_file)
        creds.set_etebase(USERNAME, "fake-session", "https://test.silentsuite.io")
        creds.save()

        assert auth.login(USERNAME, PASSWORD) == ""


class TestPbkdf2RoundTrip:
    def test_correct_password_returns_username(self, auth, creds_file):
        _seed_pbkdf2_user(creds_file)
        assert auth.login(USERNAME, PASSWORD) == USERNAME

    def test_wrong_password_returns_empty_string(self, auth, creds_file):
        _seed_pbkdf2_user(creds_file)
        assert auth.login(USERNAME, "wrong-password") == ""

    def test_correct_password_succeeds_repeatedly(self, auth, creds_file):
        # No rate-limit / single-use behaviour — same auth must work again.
        _seed_pbkdf2_user(creds_file)
        assert auth.login(USERNAME, PASSWORD) == USERNAME
        assert auth.login(USERNAME, PASSWORD) == USERNAME
        assert auth.login(USERNAME, PASSWORD) == USERNAME

    def test_password_comparison_uses_constant_time_compare(
        self, auth, creds_file, monkeypatch
    ):
        # The auth path must use a constant-time compare (hmac.compare_digest
        # OR the equivalent-and-safe secrets.compare_digest) to avoid timing
        # side-channel password recovery. If a future refactor accidentally
        # swaps to plain `==`, neither spy fires and the test fails loudly.
        _seed_pbkdf2_user(creds_file)

        calls: list[tuple[str, tuple]] = []
        real_hmac_compare = hmac_mod.compare_digest
        real_secrets_compare = secrets_mod.compare_digest

        def hmac_spy(a, b):
            calls.append(("hmac", (a, b)))
            return real_hmac_compare(a, b)

        def secrets_spy(a, b):
            calls.append(("secrets", (a, b)))
            return real_secrets_compare(a, b)

        monkeypatch.setattr(
            "silentsuite_bridge.radicale.auth.hmac.compare_digest", hmac_spy
        )
        # secrets.compare_digest may not be imported by the auth module today,
        # but patching it defensively means a refactor that switches to it
        # still satisfies this test instead of silently bypassing the check.
        monkeypatch.setattr(secrets_mod, "compare_digest", secrets_spy)

        result = auth.login(USERNAME, PASSWORD)

        assert result == USERNAME
        assert len(calls) == 1, (
            "expected exactly one constant-time compare per login "
            f"(hmac.compare_digest or secrets.compare_digest); got {calls!r}"
        )


class TestLegacySha256Upgrade:
    def test_legacy_sha256_login_succeeds(self, auth, creds_file):
        _seed_legacy_sha256_user(creds_file)
        assert auth.login(USERNAME, PASSWORD) == USERNAME

    def test_legacy_sha256_login_with_wrong_password_fails(self, auth, creds_file):
        _seed_legacy_sha256_user(creds_file)
        assert auth.login(USERNAME, "wrong-password") == ""

    def test_successful_legacy_login_upgrades_hash_to_pbkdf2(
        self, auth, creds_file
    ):
        _seed_legacy_sha256_user(creds_file)
        legacy = Credentials(filename=creds_file)
        old_hash = legacy.get_password_hash(USERNAME)
        assert legacy.get_password_salt(USERNAME) is None  # confirm legacy state

        assert auth.login(USERNAME, PASSWORD) == USERNAME

        # Re-load from disk to verify the upgrade actually persisted.
        upgraded = Credentials(filename=creds_file)
        new_hash = upgraded.get_password_hash(USERNAME)
        new_salt = upgraded.get_password_salt(USERNAME)

        assert new_salt is not None and len(new_salt) == 64  # 32 bytes hex
        assert new_hash != old_hash, "hash must change after PBKDF2 upgrade"
        # And the upgraded hash matches what PBKDF2 would produce.
        expected = hashlib.pbkdf2_hmac(
            "sha256", PASSWORD.encode(), bytes.fromhex(new_salt), 600000
        ).hex()
        assert new_hash == expected

    def test_login_still_works_after_upgrade(self, auth, creds_file):
        _seed_legacy_sha256_user(creds_file)
        # First login triggers the upgrade.
        assert auth.login(USERNAME, PASSWORD) == USERNAME
        # Subsequent login goes through the PBKDF2 path with the new salt.
        assert auth.login(USERNAME, PASSWORD) == USERNAME
        assert auth.login(USERNAME, "wrong-password") == ""


class TestEndToEndAuthSetup:
    """Mirror what `auth_browser.browser_login()` does after a successful
    Etebase login — set the session blob plus a salt + PBKDF2 hash —
    then assert the resulting credentials let a CalDAV client authenticate."""

    def test_browser_auth_then_caldav_login_round_trip(self, auth, creds_file):
        # Step 1: browser_login persists the session + a salted PBKDF2 hash.
        result = store_authenticated_account(
            USERNAME,
            "fake-stored-session-blob",
            "https://test.silentsuite.io",
        )
        creds = Credentials(filename=creds_file)

        # Step 2: a CalDAV client connects with those credentials — the
        # bridge's Auth.login (called by Radicale per request) returns the
        # username if and only if the password matches what was stored.
        assert result.dav_password
        assert auth.login(USERNAME, result.dav_password) == USERNAME
        assert auth.login(USERNAME, PASSWORD) == ""
        assert auth.login("nobody@example.com", result.dav_password) == ""
        assert result.dav_password not in repr(result)
        with open(creds_file, encoding="utf-8") as saved:
            assert result.dav_password not in saved.read()

        # Step 3: the Etebase session blob the sync thread will need is
        # available under the same username — this is the join point
        # between the auth path (this test) and the sync path (covered
        # elsewhere in the bridge tests).
        assert creds.get_etebase(USERNAME) == "fake-stored-session-blob"
        assert creds.get_server_url(USERNAME) == "https://test.silentsuite.io"

    def test_browser_auth_style_save_preserves_existing_account(self, auth, creds_file):
        alice = store_authenticated_account(
            "alice@example.com",
            "alice-session",
            "https://server-a.test",
        )
        bob = store_authenticated_account(
            "bob@example.com",
            "bob-session",
            "https://server-b.test",
        )

        creds = Credentials(filename=creds_file)
        assert creds.list_users() == ["alice@example.com", "bob@example.com"]
        assert creds.get_etebase("alice@example.com") == "alice-session"
        assert auth.login("alice@example.com", alice.dav_password) == "alice@example.com"
        assert auth.login("bob@example.com", bob.dav_password) == "bob@example.com"
        assert auth.login("alice@example.com", bob.dav_password) == ""

    def test_rotate_legacy_password_without_changing_upstream_session(self, auth, creds_file):
        _seed_pbkdf2_user(creds_file)
        previous_session = Credentials(creds_file).get_etebase(USERNAME)
        assert auth.login(USERNAME, PASSWORD) == USERNAME

        first = accounts_module.rotate_dav_password(USERNAME)
        second = accounts_module.rotate_dav_password(USERNAME)

        assert first and second and first != second
        assert auth.login(USERNAME, PASSWORD) == ""
        assert auth.login(USERNAME, first) == ""
        assert auth.login(USERNAME, second) == USERNAME
        assert Credentials(creds_file).get_etebase(USERNAME) == previous_session
        assert accounts_module.rotate_dav_password("unknown@example.com") is None

    def test_reauthentication_migrates_legacy_then_preserves_dav_password(self, auth, creds_file):
        _seed_pbkdf2_user(creds_file)
        server = Credentials(creds_file).get_server_url(USERNAME)
        migrated = store_authenticated_account(USERNAME, "first-session", server)
        signed_in_again = store_authenticated_account(USERNAME, "second-session", server)

        assert migrated.dav_password
        assert signed_in_again.dav_password is None
        assert auth.login(USERNAME, PASSWORD) == ""
        assert auth.login(USERNAME, migrated.dav_password) == USERNAME
        assert Credentials(creds_file).get_etebase(USERNAME) == "second-session"


def test_password_rotation_during_pbkdf2_rejects_stale_authentication(
    creds_file, monkeypatch,
):
    _seed_pbkdf2_user(creds_file)
    auth = Auth(_radicale_config_stub())
    original_pbkdf2 = hashlib.pbkdf2_hmac
    rotated = False

    def rotate_during_hash(name, password, salt, iterations):
        nonlocal rotated
        result = original_pbkdf2(name, password, salt, iterations)
        if not rotated:
            rotated = True
            replacement_salt = os.urandom(32)
            replacement_hash = original_pbkdf2(
                "sha256",
                b"replacement-password",
                replacement_salt,
                600000,
            ).hex()
            replacement = Credentials(filename=creds_file)
            replacement.set_etebase(
                USERNAME,
                "replacement-session",
                "https://test.silentsuite.io",
            )
            replacement.set_password_salt(USERNAME, replacement_salt.hex())
            replacement.set_password_hash(USERNAME, replacement_hash)
            replacement.save()
        return result

    monkeypatch.setattr(
        auth_module.hashlib,
        "pbkdf2_hmac",
        rotate_during_hash,
    )

    assert auth.login(USERNAME, PASSWORD) == ""


def test_password_rotation_during_legacy_upgrade_is_not_overwritten(
    creds_file, monkeypatch,
):
    _seed_legacy_sha256_user(creds_file)
    auth = Auth(_radicale_config_stub())
    original_pbkdf2 = hashlib.pbkdf2_hmac

    def rotate_during_upgrade(name, password, salt, iterations):
        result = original_pbkdf2(name, password, salt, iterations)
        replacement_salt = os.urandom(32)
        replacement = Credentials(filename=creds_file)
        replacement.set_etebase(
            USERNAME,
            "replacement-session",
            "https://test.silentsuite.io",
        )
        replacement.set_password_salt(USERNAME, replacement_salt.hex())
        replacement.set_password_hash(
            USERNAME,
            original_pbkdf2(
                "sha256",
                b"replacement-password",
                replacement_salt,
                600000,
            ).hex(),
        )
        replacement.save()
        return result

    monkeypatch.setattr(
        auth_module.hashlib,
        "pbkdf2_hmac",
        rotate_during_upgrade,
    )

    assert auth.login(USERNAME, PASSWORD) == ""
    persisted = Credentials(filename=creds_file)
    assert persisted.get_etebase(USERNAME) == "replacement-session"


def test_password_rotation_cannot_commit_after_final_check_before_auth_returns(
    creds_file, monkeypatch,
):
    _seed_pbkdf2_user(creds_file)
    auth = Auth(_radicale_config_stub())
    monkeypatch.setattr(
        accounts_module,
        "_password_hash",
        lambda _password: ("00", "11"),
    )
    original_compare = hmac_mod.compare_digest
    rotation_started = threading.Event()
    rotation_completed = threading.Event()
    rotation_thread = None

    def compare_while_rotation_waits(left, right):
        nonlocal rotation_thread

        def rotate():
            rotation_started.set()
            store_authenticated_account(
                USERNAME,
                "replacement-session",
                "https://test.silentsuite.io",
            )
            rotation_completed.set()

        rotation_thread = threading.Thread(target=rotate)
        rotation_thread.start()
        assert rotation_started.wait(1)
        assert not rotation_completed.wait(0.05)
        return original_compare(left, right)

    monkeypatch.setattr(auth_module.hmac, "compare_digest", compare_while_rotation_waits)

    assert auth.login(USERNAME, PASSWORD) == USERNAME
    rotation_thread.join(2)
    assert rotation_completed.is_set()


def _probe_lock_from_other_thread():
    """Return True if another thread can take CREDENTIALS_LOCK right now."""
    result = []

    def probe():
        acquired = CREDENTIALS_LOCK.acquire(blocking=False)
        if acquired:
            CREDENTIALS_LOCK.release()
        result.append(acquired)

    thread = threading.Thread(target=probe)
    thread.start()
    thread.join(5)
    return result == [True]


@pytest.mark.parametrize("seed", [_seed_pbkdf2_user, _seed_legacy_sha256_user])
def test_pbkdf2_runs_without_holding_credentials_lock(creds_file, monkeypatch, seed):
    seed(creds_file)
    auth = Auth(_radicale_config_stub())
    original_pbkdf2 = hashlib.pbkdf2_hmac
    lock_free_during_hash = []

    def probing_pbkdf2(*args, **kwargs):
        lock_free_during_hash.append(_probe_lock_from_other_thread())
        return original_pbkdf2(*args, **kwargs)

    monkeypatch.setattr(auth_module.hashlib, "pbkdf2_hmac", probing_pbkdf2)

    assert auth.login(USERNAME, PASSWORD) == USERNAME
    assert lock_free_during_hash == [True]


def test_pbkdf2_runs_once_per_login_and_never_for_unknown_users(
    creds_file, monkeypatch,
):
    _seed_pbkdf2_user(creds_file)
    auth = Auth(_radicale_config_stub())
    original_pbkdf2 = hashlib.pbkdf2_hmac
    calls = []

    def counting_pbkdf2(*args, **kwargs):
        calls.append(args[0])
        return original_pbkdf2(*args, **kwargs)

    monkeypatch.setattr(auth_module.hashlib, "pbkdf2_hmac", counting_pbkdf2)

    assert auth.login("ghost@example.com", PASSWORD) == ""
    assert calls == []

    for _ in range(3):
        assert auth.login(USERNAME, PASSWORD) == USERNAME
    assert auth.login(USERNAME, "wrong-password") == ""
    assert len(calls) == 4
