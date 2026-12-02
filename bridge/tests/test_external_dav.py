"""Linked calendar request conditions, hidden records and durable SDK submission."""

from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock
from xml.etree import ElementTree as ET

import pytest

from silentsuite_bridge import config, external_dav
from silentsuite_bridge.external_caldav_wire import ReplicaRecord
from silentsuite_bridge.local_cache import models, opaque_dav_href
from tests.dav_fixtures import dav_world  # noqa: F401
from tests.test_carddav_remote_delete_convergence import SYNC_REPORT
from tests.test_external_ical import _fixture
from tests.test_macos_dav_discovery import DAV, USERNAME

COL = f"/{USERNAME}/linked/"
HREF = COL + opaque_dav_href("event", ".ics")
CAPS = dict.fromkeys(("read", "create", "update", "delete"), True)


@pytest.fixture
def linked(dav_world, monkeypatch):
    world = dav_world
    world.add_collection(uid="linked", kind=config.EXTERNAL_CALENDAR_TYPE)
    control = ReplicaRecord("control", "control", {"epoch": 1}, {"state": "active", "capabilities": dict(CAPS)})
    live = ReplicaRecord("event", "event", dict(epoch=1, visibility="live", providerVersion="first",
                                               capabilities=dict(CAPS)), _fixture())
    records = {live.uid: live}
    for uid, fields in [
        ("hidden", {"capabilities": dict(CAPS, read=False)}),
        ("old", {"epoch": 2}),
        ("pending", {"visibility": "pending", "providerVersion": None}),
        ("deleted", {"visibility": "deleted"}),
    ]:
        records[uid] = replace(live, uid=uid, meta=dict(live.meta, **fields))
    records["operation"] = ReplicaRecord("operation", "operation", {"epoch": 1}, {
        "action": "update", "state": "queued", "eventUid": "some-other-event",
    })
    snap = SimpleNamespace(control=control, records=records, revisions=dict.fromkeys([control.uid, *records], "rev"))
    replica = SimpleNamespace(uid="linked", header=SimpleNamespace(connection_id="conn"),
                              snapshot=lambda: snap, snapshot_for_display=lambda: snap,
                              prepare_operation=Mock(), submit_operation=Mock())

    def discover(account, username, *, current):
        assert current() is True and username == USERNAME
        return [replica]

    monkeypatch.setattr(external_dav.LinkedReplica, "discover", discover)
    return world, replica, snap


def put(world, path, body, **headers):
    return world.request("PUT", path, body, headers, content_type="text/calendar")


def test_report_and_etag_are_scoped_to_confirmed_visible_events(linked):
    world, replica, snap = linked
    got = world.request("GET", HREF)
    assert got.status == 200 and got.body == _fixture()
    report = world.request("REPORT", COL, SYNC_REPORT.replace(b"{token}", b""))
    assert report.status == 207
    root = ET.fromstring(report.body)
    assert len(root.findall(DAV + "response")) == 1
    token = root.findtext(DAV + "sync-token").encode()
    for uid in ("control", "operation", "hidden", "old", "pending", "deleted"):
        assert world.request("GET", COL + opaque_dav_href(uid, ".ics")).status == 404
    snap.records["event"].meta["providerVersion"] = "second"
    again = world.request("GET", HREF)
    assert again.body == got.body and again.headers["ETag"] != got.headers["ETag"]
    changed = world.request("REPORT", COL, SYNC_REPORT.replace(b"{token}", token))
    assert changed.status == 207 and len(ET.fromstring(changed.body).findall(DAV + "response")) == 1
    edit = got.body.replace(b"Review the workshop agenda", b"Revised agenda")
    assert put(world, HREF, edit, HTTP_IF_MATCH=got.headers["ETag"]).status == 412
    replica.prepare_operation.assert_not_called()


def test_previously_advertised_uid_becoming_opaque_never_reports_a_delete(linked):
    world, replica, snap = linked
    snap.revisions["future-record"] = "future-rev"
    report = world.request("REPORT", COL, SYNC_REPORT.replace(b"{token}", b""))
    assert report.status == 207
    token = ET.fromstring(report.body).findtext(DAV + "sync-token").encode()
    ledger = models.ExternalDavToken.select().order_by(models.ExternalDavToken.id).dicts()
    advertised = list(ledger)
    assert [row["token"].encode() for row in advertised] == [token]
    assert world.request("GET", COL + opaque_dav_href("future-record", ".ics")).status == 404
    snap.records.pop("event")
    assert world.request("GET", HREF).status == 503
    for previous in (b"", token):
        assert world.request("REPORT", COL, SYNC_REPORT.replace(b"{token}", previous)).status == 503
        assert list(ledger.clone()) == advertised
    replica.prepare_operation.assert_not_called()


def test_readable_mixed_inventory_cannot_be_used_to_prepare_writes(linked):
    world, replica, snap = linked
    snap.revisions["future-record"] = "future-rev"
    replica.snapshot = Mock(side_effect=external_dav.ReplicaUnavailable("unreadable_item"))
    got = world.request("GET", HREF)
    assert got.status == 200 and got.body == _fixture()
    assert put(world, HREF, got.body, HTTP_IF_MATCH=got.headers["ETag"]).status == 503
    replica.prepare_operation.assert_not_called()
    assert not models.ExternalDavSubmission.select().exists()


@pytest.mark.parametrize("headers", [{}, {"HTTP_IF_MATCH": "*"}, {"HTTP_IF_MATCH": '"stale"'}])
def test_existing_event_needs_the_served_base(linked, headers):
    world, replica, _ = linked
    assert put(world, HREF, _fixture(), **headers).status == 412
    assert world.request("DELETE", HREF, headers=headers).status == 412
    assert world.request("GET", HREF).body == _fixture()
    replica.prepare_operation.assert_not_called()
    assert not models.ExternalDavSubmission.select().exists()


def test_create_survives_unknown_dispatch_outcome_and_reuses_href(linked):
    world, replica, snap = linked
    href = COL + "client.ics"
    body = _fixture().replace(b"editable-event@", b"new-event@")
    assert put(world, href, body).status == 412
    payload = b"synthetic-encrypted-sdk-cache"
    replica.prepare_operation.return_value = SimpleNamespace(event_uid="prepared-event", operation_uid="prepared-op",
                                                             payload=payload)

    def ambiguous_dispatch(saved):
        assert not world.database.in_transaction()
        assert models.ExternalDavAlias.get().event_uid == "prepared-event"
        assert models.ExternalDavSubmission.get().payload == saved == payload
        raise TimeoutError()

    replica.submit_operation.side_effect = ambiguous_dispatch
    assert put(world, href, body, HTTP_IF_NONE_MATCH="*").status == 503
    kwargs = replica.prepare_operation.call_args.kwargs
    assert kwargs["create_vevent"] == body[body.index(b"BEGIN:VEVENT"):body.index(b"END:VCALENDAR")]
    world.database.close()
    replica.submit_operation.side_effect = None
    assert put(world, href, body, HTTP_IF_NONE_MATCH="*").status == 202
    assert replica.prepare_operation.call_count == 1
    assert replica.submit_operation.call_args.args == (payload,)
    assert models.ExternalDavSubmission.get().submitted
    assert world.request("GET", href).status == 404
    snap.records["prepared-event"] = replace(snap.records["event"], uid="prepared-event", body=body)
    assert world.request("GET", href).body == body


def test_normalized_put_queues_only_supported_field_delta(linked):
    world, replica, snap = linked
    event = snap.records["event"]
    marker = b"X-PROVIDER-OPTION:retained\r\n"
    snap.records["event"] = replace(event, body=event.body.replace(b"BEGIN:VEVENT", marker + b"BEGIN:VEVENT"))
    got = world.request("GET", HREF)
    submitted = (got.body.replace(marker, b"")
                 .replace(b"example.invalid//Synthetic CalDAV Fixtures", b"example.invalid//Desktop Calendar")
                 .replace(b"DTSTAMP:20260301", b"DTSTAMP:20260302")
                 .replace(b"SUMMARY:Review the workshop agenda", b"SUMMARY;VALUE=TEXT:Revised agenda"))
    replica.prepare_operation.return_value = SimpleNamespace(operation_uid="edit-op", event_uid=event.uid,
                                                             payload=b"edit-envelope")
    assert put(world, HREF, submitted, HTTP_IF_MATCH=got.headers["ETag"]).status == 202
    assert replica.prepare_operation.call_args.kwargs == {
        "action": "update", "event_uid": event.uid,
        "component_key": {"uid": "editable-event@example.invalid", "recurrenceId": None},
        "changes": [{"field": "SUMMARY", "before": "Review the workshop agenda", "after": "Revised agenda"}],
    }
    assert world.request("GET", HREF).body == got.body


def test_delete_and_permission_change_without_dirty_native_rows(linked):
    world, replica, snap = linked
    got = world.request("GET", HREF)
    headers = {"HTTP_IF_MATCH": got.headers["ETag"]}
    event = snap.records["event"]
    event.meta["capabilities"]["delete"] = False
    assert world.request("DELETE", HREF, headers=headers).status == 403
    event.meta["capabilities"]["delete"] = True
    replica.prepare_operation.return_value = SimpleNamespace(operation_uid="delete-op", event_uid=event.uid,
                                                             payload=b"delete-envelope")
    assert world.request("DELETE", HREF, headers=headers).status == 202
    assert replica.prepare_operation.call_args.kwargs == {
        "action": "delete", "event_uid": event.uid, "changes": [],
        "component_key": {"uid": "editable-event@example.invalid", "recurrenceId": None},
    }
    assert world.request("GET", HREF).body == got.body
    assert not models.ItemEntity.select().exists()
    assert not models.DavChange.select().exists()


def test_disconnected_or_moved_collection_cannot_queue_edits(linked):
    world, replica, snap = linked
    world.add_collection(uid="native", kind="etebase.vevent")
    native = f"/{USERNAME}/native/destination.ics"
    for src, dst in ((HREF, native), (native, HREF)):
        for method in ("MOVE", "COPY"):
            response = world.request(method, src, headers={"HTTP_DESTINATION": "http://127.0.0.1:37358" + dst})
            assert response.status == 405
    assert world.request("DELETE", COL).status == 403
    snap.control.body["state"] = "disconnected"
    assert put(world, HREF, _fixture(), HTTP_IF_MATCH='"old"').status == 403
    assert not models.ExternalDavSubmission.select().exists()
    replica.prepare_operation.assert_not_called()


def test_session_check_binds_account_server_and_generation(dav_world):
    service = SimpleNamespace(username=USERNAME, stored_session="fake-session", remote_url="https://server.test",
                              _session_is_current=lambda: True)
    assert external_dav._current(service) is True
    service.remote_url = "https://different.example.invalid"
    assert external_dav._current(service) is False
    service.remote_url = "https://server.test"
    service._session_is_current = lambda: False
    assert external_dav._current(service) is False
    service._session_is_current = lambda: True
    service.stored_session = "previous-session"
    assert external_dav._current(service) is False
