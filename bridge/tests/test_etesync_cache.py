"""Per-account Etebase session coordination regressions."""

import os
import threading
from unittest.mock import MagicMock, patch

import pytest

from silentsuite_bridge import config, local_cache
from silentsuite_bridge.local_cache.models import CollectionEntity
from silentsuite_bridge.radicale import etesync_cache
from silentsuite_bridge.radicale.creds import CREDENTIALS_LOCK, Credentials


def test_wedged_account_session_does_not_block_another_account(monkeypatch):
    monkeypatch.setattr(
        etesync_cache._etesync_cache,
        "etesync_for_user",
        lambda user: (object(), False),
    )
    first_entered = threading.Event()
    release_first = threading.Event()
    second_entered = threading.Event()

    def hold_first_account():
        with etesync_cache.etesync_for_user("first@example.com"):
            first_entered.set()
            release_first.wait(2)

    def enter_second_account():
        with etesync_cache.etesync_for_user("second@example.com"):
            second_entered.set()

    first = threading.Thread(target=hold_first_account)
    second = threading.Thread(target=enter_second_account)
    first.start()
    assert first_entered.wait(1)
    second.start()
    try:
        assert second_entered.wait(0.2)
    finally:
        release_first.set()
        first.join(1)
        second.join(1)


def test_same_account_session_remains_serialized(monkeypatch):
    monkeypatch.setattr(
        etesync_cache._etesync_cache,
        "etesync_for_user",
        lambda user: (object(), False),
    )
    first_entered = threading.Event()
    release_first = threading.Event()
    second_entered = threading.Event()

    def hold_account():
        with etesync_cache.etesync_for_user("same@example.com"):
            first_entered.set()
            release_first.wait(2)

    def reenter_account():
        with etesync_cache.etesync_for_user("same@example.com"):
            second_entered.set()

    first = threading.Thread(target=hold_account)
    second = threading.Thread(target=reenter_account)
    first.start()
    assert first_entered.wait(1)
    second.start()
    try:
        assert not second_entered.wait(0.1)
    finally:
        release_first.set()
        first.join(1)
        second.join(1)
    assert second_entered.is_set()


def test_same_account_read_session_bypasses_wedged_exclusive_session(monkeypatch):
    shared = object()
    local_reader = object()
    monkeypatch.setattr(
        etesync_cache._etesync_cache,
        "etesync_for_user",
        lambda user: (shared, False),
    )
    monkeypatch.setattr(
        etesync_cache._etesync_cache,
        "fresh_for_user",
        lambda user: (local_reader, True),
        raising=False,
    )
    exclusive_entered = threading.Event()
    release_exclusive = threading.Event()
    reader_result = []

    def hold_exclusive_session():
        with etesync_cache.etesync_for_user("same@example.com"):
            exclusive_entered.set()
            release_exclusive.wait(2)

    def open_local_reader():
        with etesync_cache.etesync_for_user(
            "same@example.com", exclusive=False
        ) as result:
            reader_result.append(result)

    exclusive = threading.Thread(target=hold_exclusive_session)
    reader = threading.Thread(target=open_local_reader)
    exclusive.start()
    assert exclusive_entered.wait(1)
    reader.start()
    try:
        reader.join(0.2)
        assert reader_result == [(local_reader, True)]
    finally:
        release_exclusive.set()
        exclusive.join(1)
        reader.join(1)


def test_exclusive_session_wait_has_a_bounded_timeout(monkeypatch):
    monkeypatch.setattr(
        etesync_cache._etesync_cache,
        "etesync_for_user",
        lambda user: (object(), False),
    )
    entered = threading.Event()
    release = threading.Event()

    def hold_session():
        with etesync_cache.etesync_for_user("same@example.com"):
            entered.set()
            release.wait(2)

    holder = threading.Thread(target=hold_session)
    holder.start()
    assert entered.wait(1)
    try:
        with pytest.raises(etesync_cache.EteSyncBusyError):
            with etesync_cache.etesync_for_user(
                "same@example.com", timeout=0.01
            ):
                pass
    finally:
        release.set()
        holder.join(1)


def test_forget_user_does_not_wait_for_wedged_exclusive_session(monkeypatch):
    monkeypatch.setattr(
        etesync_cache._etesync_cache,
        "etesync_for_user",
        lambda user: (object(), False),
    )
    forgotten = threading.Event()
    monkeypatch.setattr(
        etesync_cache._etesync_cache,
        "forget_user",
        lambda user: forgotten.set(),
    )
    entered = threading.Event()
    release = threading.Event()

    def hold_session():
        with etesync_cache.etesync_for_user("same@example.com"):
            entered.set()
            release.wait(2)

    holder = threading.Thread(target=hold_session)
    holder.start()
    assert entered.wait(1)
    try:
        etesync_cache.forget_etesync_user("same@example.com")
        assert forgotten.wait(0.1)
        with etesync_cache.account_maintenance(
            "same@example.com", timeout=0
        ) as available:
            assert available is False
    finally:
        release.set()
        holder.join(1)


def test_forget_user_invalidates_live_session_epoch():
    cache = etesync_cache.EteSyncCache("/tmp/creds", "/tmp/cache")
    cache.creds = MagicMock()
    cache.creds.get_etebase.return_value = "stored-session"
    cache.creds.get_server_url.return_value = "https://server.example"
    old_session = MagicMock(stored_session="stored-session")
    replacement_session = MagicMock(stored_session="stored-session")

    with patch.object(
        etesync_cache,
        "Etebase",
        side_effect=[old_session, replacement_session],
    ):
        assert cache.etesync_for_user("same@example.com")[0] is old_session
        assert old_session._session_is_current() is True

        cache.forget_user("same@example.com")

        assert old_session._session_is_current() is False
        assert cache.etesync_for_user("same@example.com")[0] is replacement_session
        assert replacement_session._session_is_current() is True


def test_fresh_session_construction_is_atomic_with_epoch_binding():
    cache = etesync_cache.EteSyncCache("/tmp/creds", "/tmp/cache")
    cache.creds = MagicMock()
    cache.creds.get_etebase.return_value = "stored-session"
    cache.creds.get_server_url.return_value = "https://server.example"
    constructing = threading.Event()
    release = threading.Event()
    forgotten = threading.Event()
    session = MagicMock(stored_session="stored-session")

    def construct(*_args, **_kwargs):
        constructing.set()
        assert release.wait(1)
        return session

    with patch.object(etesync_cache, "Etebase", side_effect=construct):
        opener = threading.Thread(
            target=lambda: cache.fresh_for_user("same@example.com")
        )
        invalidator = threading.Thread(
            target=lambda: (
                cache.forget_user("same@example.com"),
                forgotten.set(),
            )
        )
        opener.start()
        assert constructing.wait(1)
        invalidator.start()
        assert not forgotten.wait(0.05)
        release.set()
        opener.join(1)
        invalidator.join(1)

    assert forgotten.is_set()
    assert session._session_is_current() is False


def test_fresh_session_waits_for_atomic_credential_mutation():
    cache = etesync_cache.EteSyncCache("/tmp/creds", "/tmp/cache")
    cache.creds = MagicMock()
    cache.creds.get_etebase.return_value = "stored-session"
    cache.creds.get_server_url.return_value = "https://server.example"
    constructed = threading.Event()

    def construct(*_args, **_kwargs):
        constructed.set()
        return MagicMock(stored_session="stored-session")

    with patch.object(etesync_cache, "Etebase", side_effect=construct):
        with CREDENTIALS_LOCK:
            opener = threading.Thread(
                target=lambda: cache.fresh_for_user("same@example.com")
            )
            opener.start()
            assert not constructed.wait(0.05)
        opener.join(1)

    assert constructed.is_set()


@pytest.mark.parametrize(
    "server_b",
    [
        "http://server.example:8443/caldav",
        "https://another.example:8443/caldav",
        "https://server.example:9443/caldav",
        "https://server.example:8443/other",
    ],
)
def test_restore_requires_matching_server_even_with_same_session(
    tmp_path, monkeypatch, server_b,
):
    path = tmp_path / "cache.sqlite"
    creds_path = tmp_path / "creds.json"
    monkeypatch.setattr(config, "DATABASE_FILE", str(path))
    monkeypatch.setattr(local_cache.db.database_proxy, "obj", None)
    account = MagicMock()
    monkeypatch.setattr(local_cache, "Account", account)
    col_mgr = account.restore.return_value.get_collection_manager.return_value
    username = "same@example.com"
    server_a = "https://server.example:8443/caldav"
    creds = Credentials(str(creds_path))
    creds.set_etebase(username, "stored-session", server_a)
    creds.save()
    os.utime(creds_path, (1, 1))
    cache = etesync_cache.EteSyncCache(str(creds_path), str(path))
    session, created = cache.etesync_for_user(username)
    assert created
    with local_cache.db.atomic_connection():
        CollectionEntity.create(
            local_user=session.user, uid="contacts-a", eb_col=b"a-envelope", dirty=True,
        )

    creds.set_etebase(username, "stored-session", server_a + "/")
    creds.save()
    os.utime(creds_path, (2, 2))
    assert cache.etesync_for_user(username) == (session, False)

    creds.set_etebase(username, "stored-session", server_b)
    creds.save()
    with pytest.raises(local_cache.CacheServerIdentityError, match="different server"):
        cache.fresh_for_user(username)
    with pytest.raises(local_cache.CacheServerIdentityError, match="different server"):
        cache.etesync_for_user(username)
    col_mgr.cache_load.assert_not_called()
