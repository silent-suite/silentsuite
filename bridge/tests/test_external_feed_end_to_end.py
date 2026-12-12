"""An iCal feed reaches DAV clients through the host, the replica and the ordinary sync path."""

import json
from urllib.parse import unquote
from xml.etree import ElementTree as ET

from silentsuite_bridge import config, external_host
from silentsuite_bridge.external_feed import ICalFeedProvider
from silentsuite_bridge.external_host_store import HostStore
from silentsuite_bridge.radicale.creds import Credentials
from tests.dav_fixtures import dav_world  # noqa: F401
from tests.external_caldav_provider_fixture import DAV
from tests.test_carddav_remote_delete_convergence import SYNC_REPORT
from tests.test_external_caldav_end_to_end import _cycle, _install_sdk_storage, _precondition
from tests.test_external_feed import FEED_URL, event, feed
from tests.test_external_host_store import keyring  # noqa: F401
from tests.test_macos_dav_discovery import USERNAME


def _served(world, scope):
    path = f"/{USERNAME}/{scope.replica_uid}/"
    report = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""), {"HTTP_DEPTH": "1"})
    assert report.status == 207, report.body
    served = {}
    for response in ET.fromstring(report.body).findall(DAV + "response"):
        got = world.request("GET", unquote(response.findtext(DAV + "href")))
        if got.status == 404:
            continue
        assert got.status == 200
        uid = next(line for line in got.body.splitlines() if line.startswith(b"UID:"))[4:].decode()
        served[uid] = (unquote(response.findtext(DAV + "href")), got)
    return served


def test_feed_is_mirrored_read_only_and_follows_the_source(dav_world, keyring, monkeypatch, tmp_path):
    world = dav_world
    source = {"raw": feed(event("a"), event("b", "Seminar"), event("c"))}
    monkeypatch.setattr(ICalFeedProvider, "_fetch", lambda provider: source["raw"])
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    _install_sdk_storage(world, monkeypatch)
    account, server, current, binding = external_host._session(USERNAME, Credentials())
    store = HostStore(tmp_path)

    shown = []
    scope = external_host.connect(
        account, USERNAME, server, store, ICalFeedProvider(FEED_URL), None, FEED_URL, current=current,
        confirm=lambda info: shown.append(info.url) or True, session_binding=binding, display_name="Indico",
        kind="ical",
    )
    assert shown == ["https://indico.example.invalid/..."]
    with store.open(scope) as journal:
        profile = json.loads(journal.get("host", "profile"))
        assert profile["kind"] == "ical" and profile["name"] == "Indico"
        assert "secret" not in json.dumps(profile) and "category" not in json.dumps(profile)
        assert journal.password() == FEED_URL

    _cycle()
    served = _served(world, scope)
    assert sorted(served) == ["a", "b", "c"]
    href, got = served["b"]
    assert b"SUMMARY:Seminar" in got.body
    refused = world.request("PUT", href, got.body.replace(b"Seminar", b"Edited"), _precondition(got),
                            content_type="text/calendar")
    assert refused.status in (403, 409), refused.body
    assert world.request("DELETE", href, headers=_precondition(got)).status in (403, 409)

    # Indico regenerates DTSTAMP on every export, renames one event and drops two others.
    source["raw"] = feed(event("b", "Seminar", stamp="20261224T000000Z"))
    _cycle()
    assert _served(world, scope)["b"][1].body == got.body
    source["raw"] = feed(event("b", "Colloquium"), event("d"))
    _cycle()
    served = _served(world, scope)
    assert sorted(served) == ["b", "d"]
    assert b"SUMMARY:Colloquium" in served["b"][1].body

    # A cancelled event that is reinstated shows up again for DAV clients.
    source["raw"] = feed(event("a", "Reinstated"), event("b", "Colloquium"), event("d"))
    _cycle()
    served = _served(world, scope)
    assert sorted(served) == ["a", "b", "d"] and b"SUMMARY:Reinstated" in served["a"][1].body

    status = external_host.run_scope(account, scope, store, current=current, action="status",
                                     session_binding=binding)
    assert status["state"] == "active" and status["lastAttempt"]["result"] == "ok"

    external_host.run_scope(account, scope, store, current=current, action="disconnect", session_binding=binding)
    assert external_host.run_scope(account, scope, store, current=current, action="status",
                                   session_binding=binding) == {"state": "disconnected"}
