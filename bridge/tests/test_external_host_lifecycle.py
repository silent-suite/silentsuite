"""Host enrollment and detachment must respect local locks and uncertain delivery."""

from contextlib import contextmanager, nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from silentsuite_bridge import external_host as host
from silentsuite_bridge.external_host_store import StoreUnavailable
from silentsuite_bridge.external_replica import ReplicaUnavailable


@pytest.mark.parametrize(("fields", "reason"), [
    (["https://calendar.invalid/export?token=example"],
     "The CalDAV calendar URL can’t contain a query string. For an iCal feed link, choose the ical type."),
    (["/work/"], "Enter a valid HTTPS URL for the CalDAV calendar."),
    (["https://calendar.invalid/work/", ""], "Enter the provider username."),
    (["https://calendar.invalid/work/", "bad:name"], "The provider username can’t contain a colon."),
])
def test_connect_stops_at_invalid_field(monkeypatch, capsys, fields, reason):
    monkeypatch.setattr(host.sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(host.sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(host, "Credentials", Mock(return_value=Mock(list_users=lambda: ["owner"])))
    monkeypatch.setattr(host, "_session", Mock(return_value=(None, "server", None, None)))
    monkeypatch.setattr(host, "HostStore", Mock())
    prompts = Mock(side_effect=["1", "connect", "", *fields])  # Enter keeps the caldav type
    monkeypatch.setattr("builtins.input", prompts)
    monkeypatch.setattr(host, "getpass", Mock())

    assert host.cli() == 1
    assert capsys.readouterr().out.splitlines() == ["1. 'owner'", reason]
    assert prompts.call_count == 3 + len(fields)
    host.getpass.assert_not_called()


@pytest.mark.parametrize(("kind", "feed", "reason"), [
    ("ics", None, "Enter caldav or ical."),
    ("ical", "http://indico.invalid/category/1/events.ics?user_token=secret",
     "Enter a valid HTTPS or webcal URL for the iCal feed."),
])
def test_feed_connect_stops_at_invalid_field(monkeypatch, capsys, kind, feed, reason):
    monkeypatch.setattr(host.sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(host.sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(host, "Credentials", Mock(return_value=Mock(list_users=lambda: ["owner"])))
    monkeypatch.setattr(host, "_session", Mock(return_value=(None, "server", None, None)))
    monkeypatch.setattr(host, "HostStore", Mock())
    monkeypatch.setattr("builtins.input", Mock(side_effect=["1", "connect", kind]))
    monkeypatch.setattr(host, "getpass", Mock(return_value=feed))

    assert host.cli() == 1
    out = capsys.readouterr().out
    assert out.splitlines() == ["1. 'owner'", reason] and "secret" not in out
    assert host.getpass.call_count == (feed is not None)


def test_locked_native_store_precedes_authenticated_discovery():
    account, store, provider = Mock(), Mock(), Mock()
    manager = account.get_collection_manager.return_value
    manager.create.return_value.uid = "root"
    manager.get_item_manager.return_value.create.return_value.uid = "control"
    store.account_lock.return_value = nullcontext()

    @contextmanager
    def locked(*_):
        raise StoreUnavailable("locked")
        yield

    store.create.side_effect = locked
    with pytest.raises(StoreUnavailable):
        host.connect(account, "owner", "https://server.invalid", store, provider, "provider-user", "synthetic",
                     current=lambda: True, confirm=lambda _: True)
    provider.discover.assert_not_called()
    account.get_invitation_manager.assert_not_called()
    manager.list.assert_not_called()
    manager.transaction.assert_not_called()


def test_detach_preserves_unknown_dispatch_and_secret_until_drain(monkeypatch):
    profile = {"epoch": 1, "url": "https://dav.invalid/work/", "principal": "https://dav.invalid/me/",
               "username": "worker", "host": "host", "session": "local"}
    scope = SimpleNamespace(account="owner", server="https://server.invalid", connection_id="connection")
    store, journal, replica, engine = Mock(), Mock(), Mock(), Mock()
    journal.get.side_effect = lambda namespace, key: host.json_bytes(profile) if key == "profile" else None
    journal.password.return_value = "synthetic"
    store.open.return_value = nullcontext(journal)
    store.account_lock.return_value = nullcontext()
    snap = SimpleNamespace(control=SimpleNamespace(body={"state": "active"}))
    monkeypatch.setattr(host, "_bound", lambda *_, **kw: (replica, snap))
    monkeypatch.setattr(host, "_control_state", Mock())
    monkeypatch.setattr(host, "CalDAVProvider", Mock())
    monkeypatch.setattr(host, "ExternalSync", Mock(return_value=engine))
    engine.drain.return_value = False
    with pytest.raises(ReplicaUnavailable, match="unresolved_dispatch"):
        host.run_scope(None, scope, store, current=lambda: True, action="disconnect", session_binding="local")
    host._control_state.assert_called_once_with(replica, snap, "paused")
    journal.disconnect.assert_not_called()
    journal.put.assert_not_called()


def test_replaced_login_blocks_cycle_before_provider_construction(monkeypatch):
    store, journal = Mock(), Mock()
    scope = SimpleNamespace(account="owner", server="server")
    store.account_lock.return_value = nullcontext()
    store.open.return_value = nullcontext(journal)
    journal.get.return_value = host.json_bytes({"session": "first"})
    monkeypatch.setattr(host, "CalDAVProvider", Mock())
    with pytest.raises(ReplicaUnavailable, match="login_changed"):
        host.run_scope(None, scope, store, current=lambda: True, session_binding="second")
    host.CalDAVProvider.assert_not_called()
    journal.password.assert_not_called()
