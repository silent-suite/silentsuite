"""Contract coverage for the Bridge's full-detail publisher."""

import json
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import msgpack
import pytest
from etebase import CollectionAccessLevel

from silentsuite_bridge import config, outbound_sharing, scheduler_busy, sharing_approvals
from tests.test_scheduler_busy import TOKEN, stored_session

CORPUS = Path(__file__).resolve().parents[2] / "packages" / "core" / "fixtures" / "item-format"
FLOATING = (
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:floating\r\n"
    "DTSTART:20260313T090000\r\nDURATION:PT30M\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
)


def _native_item(uid, raw, meta=None):
    return SimpleNamespace(
        uid=uid, etag=uid + "-revision", content=raw, meta=meta or {},
        deleted=False, missing_content=False, verify=lambda: True,
    )


@pytest.fixture
def owner(monkeypatch):
    monkeypatch.setattr(scheduler_busy, "session_endpoint", lambda _: ("https://sync.example.invalid/", TOKEN))
    monkeypatch.setattr(outbound_sharing, "_require_idle", lambda *_: None)
    monkeypatch.setattr(outbound_sharing, "_cached_envelopes", lambda _: [])
    sources, managers = [], {}
    for kind, resource in (
        ("events", FLOATING.encode()),
        ("tasks", (CORPUS / "ics/todo-categories.ics").read_bytes()),
        ("contacts", (CORPUS / "vcf/contact-categories-escaping.vcf").read_bytes()),
        ("notes", b"Body\r\n"),
    ):
        source_uid = kind + "-source"
        root = _native_item(source_uid, b"")
        member = _native_item(kind + "-item", resource, {"name": "Renamed", "mtime": 0})
        typed_note = _native_item("structured-note", b"internal bytes", {"type": "structured"})
        members = [root, member, typed_note] if kind == "notes" else [root, member]
        collection = SimpleNamespace(
            uid=source_uid, etag=root.etag, stoken=kind + "-token", item=root,
            deleted=False, access_level=CollectionAccessLevel.Admin, verify=lambda: True,
            collection_type=outbound_sharing.COLLECTION_TYPES[kind],
        )
        items = Mock()
        items.list.return_value = SimpleNamespace(done=True, stoken="paging-cursor", data=members)
        items.fetch.return_value = member
        managers[source_uid] = collection, items
        sources.append({"uid": source_uid, "kind": kind, "token": collection.stoken})
    grant = {
        "id": "sample-grant", "mode": "full", "sourceUid": "events-source", "sourceToken": "composite-token",
        "generation": 4, "sources": sources, "phase": "unpublished", "accessLevel": "read_write",
    }
    state = {"grant": grant, "work": [], "full": [{
        "sourceUid": "notes-source", "sourceKind": "notes", "nativeUid": "notes-item",
        "nativeEtag": "prior-revision", "href": "initial-title-123abc.md",
    }]}
    collection_manager = SimpleNamespace(
        fetch=Mock(side_effect=lambda uid: managers[uid][0]),
        get_item_manager=lambda collection: managers[collection.uid][1],
        cache_save=Mock(return_value=b""),
    )
    approvals = {"sample-grant": [sharing_approvals.Approval(
        "full", "read_write", frozenset((source["uid"], source["kind"]) for source in sources),
    )]}
    monkeypatch.setattr(sharing_approvals, "load", Mock(side_effect=lambda *_: approvals))
    session = SimpleNamespace(
        etebase=SimpleNamespace(get_collection_manager=lambda: collection_manager),
        _assert_session_current=Mock(),
    )
    calls = []

    def request(endpoint, method, path, body):
        assert endpoint == ("https://sync.example.invalid/", TOKEN)
        assert path.endswith("?kinds=1")
        path = path.removesuffix("?kinds=1")
        calls.append((method, path, json.loads(body) if isinstance(body, bytes) else body))
        if path == "/capability":
            return {"enabled": True, "kinds": list(outbound_sharing.COLLECTION_TYPES)}
        if path == "/grants":
            return {"grants": [grant, {"mode": "scheduler", "id": "scheduler-grant"}]}
        if path == "/grants/sample-grant/state":
            return state
        if path.endswith("/commit"):
            return {"committed": True}
        if path.endswith("/unavailable"):
            return {"grant": {**grant, "generation": grant["generation"] + 1}}
        return {}

    return SimpleNamespace(
        session=session, request=request, state=state, calls=calls, managers=managers,
        approvals=approvals, collections=collection_manager,
    )


def test_publisher_sends_atomic_snapshot_and_reuses_note_href(owner):
    publisher = outbound_sharing.Publisher()
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert publisher.status[0] == 1
    assert publisher.status[1] is not None

    method, path, payload = owner.calls[-1]
    assert (method, path) == ("POST", "/grants/sample-grant/publish")
    assert payload["sourceToken"] == "composite-token"
    assert payload["generation"] == 4
    assert [row["sourceUid"] for row in payload["full"]] == [
        "events-source", "tasks-source", "contacts-source", "notes-source",
    ]
    assert payload["full"][0]["content"] == FLOATING
    assert payload["full"][-1] == {
        "sourceUid": "notes-source", "nativeUid": "notes-item", "nativeEtag": "notes-item-revision",
        "href": "initial-title-123abc.md",
        "content": '---\ntitle: "Renamed"\nmodified: 1970-01-01T00:00:00.000Z\n---\nBody\r\n',
    }
    assert payload["skipped"] == [
        {"sourceUid": "notes-source", "nativeUid": "structured-note", "nativeEtag": "structured-note-revision"},
    ]
    assert "internal bytes" not in repr(owner.calls)
    assert not any("scheduler-grant" in call[1] for call in owner.calls)


def test_invalid_item_reports_only_fixed_reason(owner):
    owner.managers["events-source"][1].fetch.return_value.content = b"private malformed event"
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert owner.calls[-1] == (
        "POST", "/grants/sample-grant/unavailable",
        {"generation": 4, "sourceToken": "composite-token", "reason": "invalid_item"},
    )
    assert "private malformed event" not in repr(owner.calls)


def test_json_capacity_is_checked_before_posting_snapshot(owner, monkeypatch):
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    snapshot = owner.calls[-1][2]
    raw_bytes = sum(len(row["content"].encode()) for row in snapshot["full"])
    owner.calls.clear()
    monkeypatch.setattr(outbound_sharing, "MAX_BYTES", raw_bytes)
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert [path for method, path, _ in owner.calls if method == "POST"] == ["/grants/sample-grant/unavailable"]
    assert owner.calls[-1][2]["reason"] == "share_too_large"


@pytest.mark.parametrize("code", ["stale", "work_pending"])
def test_snapshot_conflict_is_repolled_with_backoff(owner, monkeypatch, code):
    clock = [100]
    monkeypatch.setattr(outbound_sharing.time, "monotonic", lambda: clock[0])
    publisher = outbound_sharing.Publisher()

    def request(*args):
        reply = owner.request(*args)
        if args[2].endswith("/publish?kinds=1"):
            raise scheduler_busy._Refused(409, code)
        return reply

    for now in (100, 102, 116):
        clock[0] = now
        publisher.poll(owner.session, lambda: None, Mock(), request=request)
    paths = [call[1] for call in owner.calls]
    assert paths.count("/grants/sample-grant/state") == 3
    assert paths.count("/grants/sample-grant/publish") == 2
    assert not any(path.endswith("/unavailable") for path in paths)


def test_source_token_race_skips_publication_and_failure(owner):
    owner.managers["tasks-source"][0].stoken = "moved-ahead"
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert all(method == "GET" for method, *_ in owner.calls)


def _work(source_kind, **overrides):
    return {
        "id": "live-intent", "kind": "create", "sourceUid": source_kind + "-source", "sourceKind": source_kind,
        "href": "incoming" + outbound_sharing.EXTENSIONS[source_kind], "nativeUid": None, "nativeEtag": None,
        "expiresAt": datetime.fromtimestamp(time.time() + 30, timezone.utc).isoformat(),
        **overrides,
    }


def _pack_item(item, base, deleted=False):
    revision = [item.etag, b"encrypted-meta", deleted, [["chunk-id", b"encrypted-chunk"]]]
    packed = msgpack.packb([item.uid, 1, None, revision, base], use_bin_type=True)
    return msgpack.packb([1, packed], use_bin_type=True)


def test_create_note_commits_encrypted_bytes_to_destination(owner):
    owner.state["work"] = [_work("notes", content='---\r\ntitle: "Recipient"\r\n---\r\nExact\r\n')]
    manager = owner.managers["notes-source"][1]
    created = _native_item("new-item", b"")
    manager.create.return_value = created
    manager.cache_save.return_value = _pack_item(created, None)
    on_commit = Mock()

    outbound_sharing.Publisher().poll(owner.session, lambda: None, on_commit, request=owner.request)

    meta, raw = manager.create.call_args.args
    assert set(meta) == {"name", "mtime"}
    assert meta["name"] == "Recipient"
    assert raw == b"Exact\r\n"
    method, path, payload = owner.calls[-1]
    assert (method, path) == ("POST", "/grants/sample-grant/work/live-intent/commit")
    assert payload["sourceUid"] == "notes-source"
    assert payload["item"]["etag"] is None
    assert payload["item"]["content"]["chunks"] == [["chunk-id", "ZW5jcnlwdGVkLWNodW5r"]]
    assert "Recipient" not in repr(payload) and "Exact" not in repr(payload)
    on_commit.assert_called_once_with()


def test_replacement_refuses_stale_binding(owner):
    owner.state["work"] = [_work(
        "notes", kind="replace", href="initial-title-123abc.md", nativeUid="notes-item",
        nativeEtag="unbound-revision", content="changed",
    )]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert owner.calls[-1] == (
        "POST", "/grants/sample-grant/work/live-intent/reject",
        {"generation": 4, "sourceUid": "notes-source", "reason": "conflict"},
    )


def test_disabling_mid_poll_prevents_followup_requests(owner):
    running = True

    def check():
        if not running:
            raise outbound_sharing._PausedError()

    def request(*args):
        nonlocal running
        reply = owner.request(*args)
        if args[2].endswith("/state?kinds=1"):
            running = False
        return reply

    with pytest.raises(outbound_sharing._PausedError):
        outbound_sharing.Publisher().poll(owner.session, check, Mock(), request=request)
    assert [method for method, *_ in owner.calls] == ["GET", "GET", "GET"]


def test_disabled_poll_never_restores_a_session(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "SETTINGS_FILE", str(tmp_path / "settings.json"))
    session = Mock()
    monkeypatch.setattr(outbound_sharing, "etesync_for_user", session)
    stopped = Event()
    monkeypatch.setattr(stopped, "wait", lambda _: stopped.set())
    outbound_sharing.run_publisher("test-owner@example.invalid", stopped, Mock())
    session.assert_not_called()


def test_status_is_aggregate_and_ignores_stopped_publishers(monkeypatch):
    alive = Event()
    stopped = Event()
    stopped.set()
    monkeypatch.setattr(outbound_sharing, "_publishers", {
        "first": (alive, SimpleNamespace(status=(2, 0))),
        "second": (alive, SimpleNamespace(status=(1, 120))),
        "signed-out": (stopped, SimpleNamespace(status=(5, 180))),
    })
    assert outbound_sharing.sharing_status(True) == {
        "shareCount": 3, "lastSuccessfulUpdateAt": "1970-01-01T00:02:00+00:00",
    }
    assert outbound_sharing.sharing_status(False) == {"shareCount": 0, "lastSuccessfulUpdateAt": None}


def test_encrypted_wire_matches_pinned_native_sdk():
    # The pytest fixture mocks Etebase. Exercise the real SDK offline in a subprocess.
    code = """
import base64
import msgpack
import sys
from etebase import Account, Client
from silentsuite_bridge.outbound_sharing import _encrypted_wire

account = Account.restore(Client("synthetic", "https://sync.example.invalid/"), sys.argv[1], None)
collections = account.get_collection_manager()
notes = collections.create("etebase.md.note", {"name": "Fixture notebook"}, b"")
items = collections.get_item_manager(notes)
item = items.create({"name": "Fixture", "field": 3}, b"First")
new_wire = _encrypted_wire(items, item, None, False)
assert new_wire["etag"] is None
version, body = msgpack.unpackb(items.cache_save(item))
fields = msgpack.unpackb(bytes(body))
fields[-1] = base = item.etag
packed = msgpack.packb(fields, use_bin_type=True)
item = items.cache_load(msgpack.packb([version, list(packed)], use_bin_type=True))
item.content = b"Replacement"
item.meta = {**item.meta, "mtime": 1}
wire = _encrypted_wire(items, item, base, False)
assert wire["uid"] == new_wire["uid"]
assert wire["etag"] == base != wire["content"]["uid"]
assert wire["content"]["chunks"]
for _, chunk in wire["content"]["chunks"]:
    assert b"Replacement" not in base64.b64decode(chunk)
restored = items.cache_load(items.cache_save(item))
assert restored.content == b"Replacement"
assert restored.meta == {"name": "Fixture", "field": 3, "mtime": 1}
item.delete()
deleted = _encrypted_wire(items, item, base, True)
assert deleted["etag"] == base and deleted["content"]["deleted"]
"""
    result = subprocess.run(
        [sys.executable, "-c", code, stored_session("https://sync.example.invalid/", TOKEN)],
        capture_output=True, text=True, timeout=30,
    )
    assert result.returncode == 0, result.stderr


def _posts(calls):
    return [(path, body) for method, path, body in calls if method == "POST"]


@pytest.mark.parametrize("approval", [
    None,
    sharing_approvals.Approval("full", "read_write", frozenset({("events-source", "events")})),
    sharing_approvals.Approval("scheduler", "read_write", frozenset(
        (uid, kind) for uid, kind in (
            ("events-source", "events"), ("tasks-source", "tasks"),
            ("contacts-source", "contacts"), ("notes-source", "notes"),
        )
    )),
    sharing_approvals.Approval("full", "read_only", frozenset(
        (uid, kind) for uid, kind in (
            ("events-source", "events"), ("tasks-source", "tasks"),
            ("contacts-source", "contacts"), ("notes-source", "notes"),
        )
    )),
    sharing_approvals.Approval("full", "read_write", frozenset(
        (uid, kind) for uid, kind in (
            ("events-source", "events"), ("tasks-source", "notes"),
            ("contacts-source", "contacts"), ("notes-source", "notes"),
        )
    )),
], ids=["missing", "fewer-sources", "other-mode", "narrower-access", "other-kind"])
def test_unapproved_grant_reads_no_source_and_reports_once_per_generation(owner, monkeypatch, approval):
    owner.approvals["sample-grant"] = [approval] if approval else []
    clock = [100]
    monkeypatch.setattr(outbound_sharing.time, "monotonic", lambda: clock[0])
    publisher = outbound_sharing.Publisher()
    for now in (100, 102, 116, 140):
        clock[0] = now
        publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    owner.collections.fetch.assert_not_called()
    assert _posts(owner.calls) == [("/grants/sample-grant/unavailable", {
        "generation": 4, "sourceToken": "composite-token", "reason": "source_unavailable",
    })]
    assert publisher.status[0] == 0

    # The reply advanced the generation, which counts as already reported.
    owner.state["grant"]["generation"] = 5
    clock[0] = 160
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert len(_posts(owner.calls)) == 1
    owner.state["grant"]["generation"] = 6
    clock[0] = 180
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert len(_posts(owner.calls)) == 2


def test_confirmed_grant_publishes_after_a_refusal(owner, monkeypatch):
    approved = owner.approvals.pop("sample-grant")
    clock = [100]
    monkeypatch.setattr(outbound_sharing.time, "monotonic", lambda: clock[0])
    publisher = outbound_sharing.Publisher()
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    owner.approvals["sample-grant"] = approved
    clock[0] = 116
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert [path for path, _ in _posts(owner.calls)] == [
        "/grants/sample-grant/unavailable", "/grants/sample-grant/publish",
    ]
    assert publisher.status[0] == 1


def test_read_only_listing_within_a_read_write_approval_publishes(owner):
    owner.state["grant"]["accessLevel"] = "read_only"
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert [path for path, _ in _posts(owner.calls)] == ["/grants/sample-grant/publish"]


def test_unapproved_work_is_never_committed(owner):
    owner.approvals["sample-grant"] = []
    owner.state["work"] = [_work("notes", content="Body")]
    manager = owner.managers["notes-source"][1]
    on_commit = Mock()
    outbound_sharing.Publisher().poll(owner.session, lambda: None, on_commit, request=owner.request)
    manager.create.assert_not_called()
    owner.collections.fetch.assert_not_called()
    on_commit.assert_not_called()
    # The pending change is refused first, since the server does not take the report while it waits.
    assert _posts(owner.calls) == [
        ("/grants/sample-grant/work/live-intent/reject",
         {"generation": 4, "sourceUid": "notes-source", "reason": "unavailable"}),
        ("/grants/sample-grant/unavailable",
         {"generation": 4, "sourceToken": "composite-token", "reason": "source_unavailable"}),
    ]


def test_failed_unapproved_report_is_retried_in_the_same_generation(owner, monkeypatch):
    owner.approvals["sample-grant"] = []
    clock = [100]
    monkeypatch.setattr(outbound_sharing.time, "monotonic", lambda: clock[0])
    failing = True

    def request(*args):
        if args[2].endswith("/unavailable?kinds=1") and failing:
            owner.calls.append(("POST", "/grants/sample-grant/unavailable", None))
            raise scheduler_busy._Refused(409, None)
        return owner.request(*args)

    publisher = outbound_sharing.Publisher()
    for now in (100, 102):
        clock[0] = now
        publisher.poll(owner.session, lambda: None, Mock(), request=request)
    assert [body for _, body in _posts(owner.calls)] == [None]
    failing = False
    for now in (116, 140):
        clock[0] = now
        publisher.poll(owner.session, lambda: None, Mock(), request=request)
    assert [body for _, body in _posts(owner.calls)] == [None, {
        "generation": 4, "sourceToken": "composite-token", "reason": "source_unavailable",
    }]
    owner.collections.fetch.assert_not_called()


def test_unreadable_approvals_publish_nothing_and_report_nothing(owner):
    sharing_approvals.load.side_effect = sharing_approvals.ApprovalsUnavailableError()
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    owner.collections.fetch.assert_not_called()
    assert _posts(owner.calls) == []


def _rejection(owner):
    method, path, body = owner.calls[-1]
    assert (method, path) == ("POST", "/grants/sample-grant/work/live-intent/reject")
    return body["reason"]


def _event(uid):
    return FLOATING.replace("UID:floating", "UID:" + uid)


def test_created_event_uid_must_be_unused_in_the_collection(owner):
    manager = owner.managers["events-source"][1]
    created = _native_item("new-item", b"")
    manager.create.return_value = created
    manager.cache_save.return_value = _pack_item(created, None)

    owner.state["work"] = [_work("events", content=_event("floating"))]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "conflict"
    manager.create.assert_not_called()

    owner.state["work"] = [_work("events", content=_event("another"))]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert owner.calls[-1][1] == "/grants/sample-grant/work/live-intent/commit"


def test_unreadable_neighbour_rejects_the_change_as_unavailable(owner):
    manager = owner.managers["events-source"][1]
    manager.fetch.return_value.content = b"private malformed event"
    created = _native_item("new-item", b"")
    manager.create.return_value = created
    manager.cache_save.return_value = _pack_item(created, None)
    owner.state["work"] = [_work("events", content=_event("another"))]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "unavailable"
    manager.create.assert_not_called()
    assert "private malformed event" not in repr(owner.calls)


@pytest.mark.parametrize("overrides", [
    {"sourceUid": "unknown-source"},
    {"sourceKind": "tasks"},
    {"kind": "rename"},
    {"href": "../escape.md"},
    {"href": "wrong-extension.ics"},
])
def test_mismatched_work_rows_are_rejected_as_conflicts(owner, overrides):
    owner.state["work"] = [_work("notes", content="Body", **overrides)]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "conflict"
    owner.managers["notes-source"][1].create.assert_not_called()


def test_unaddressable_work_row_is_left_alone(owner):
    owner.state["work"] = [_work("notes", content="Body", id="not/an id")]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert all(method == "GET" for method, *_ in owner.calls)


def test_local_pending_edits_reject_the_change_as_unavailable(owner, monkeypatch):
    def pending(*_):
        raise outbound_sharing._PendingEditsError()

    monkeypatch.setattr(outbound_sharing, "_require_idle", pending)
    owner.state["work"] = [_work("notes", content="Body")]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "unavailable"
    owner.collections.fetch.assert_not_called()


def test_moved_source_rejects_the_change_as_conflict(owner):
    owner.managers["notes-source"][0].stoken = "moved-ahead"
    owner.state["work"] = [_work("notes", content="Body")]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "conflict"


def test_oversized_commit_is_rejected_as_unavailable(owner, monkeypatch):
    manager = owner.managers["notes-source"][1]
    created = _native_item("new-item", b"")
    manager.create.return_value = created
    manager.cache_save.return_value = _pack_item(created, None)
    monkeypatch.setattr(outbound_sharing, "MAX_BYTES", 64)
    owner.state["work"] = [_work("notes", content="Body")]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "unavailable"


# The published copy of the created note carries this frontmatter before the body.
_NOTE_LIMIT = 512 * 1024
_FRONTMATTER = len('---\ntitle: "incoming"\nmodified: 2026-01-01T00:00:00.000Z\n---\n')


def test_note_that_fits_with_its_frontmatter_is_committed(owner):
    manager = owner.managers["notes-source"][1]
    created = _native_item("new-item", b"")
    manager.create.return_value = created
    manager.cache_save.return_value = _pack_item(created, None)
    owner.state["work"] = [_work("notes", content="a" * (_NOTE_LIMIT - _FRONTMATTER))]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert owner.calls[-1][1] == "/grants/sample-grant/work/live-intent/commit"
    meta, raw = manager.create.call_args.args
    published, _ = outbound_sharing.project("notes", raw, meta)
    assert len(published.encode()) == _NOTE_LIMIT


@pytest.mark.parametrize("size", [_NOTE_LIMIT - _FRONTMATTER + 1, _NOTE_LIMIT])
def test_note_that_fits_only_without_frontmatter_is_rejected_before_writing(owner, size):
    manager = owner.managers["notes-source"][1]
    owner.state["work"] = [_work("notes", content="a" * size)]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "unsupported"
    manager.create.assert_not_called()
    assert not any(path.endswith("/commit") for _, path, _ in owner.calls)


@pytest.mark.parametrize("status,code,reason", [
    (413, "capacity", "share_too_large"),
    (413, None, "share_too_large"),
    (400, "invalid_request", "invalid_item"),
    (422, None, "invalid_item"),
    (422, "item_too_large", None),
    (400, "invalid_item", None),
    (409, "stale", None),
    (500, None, None),
])
def test_publish_refusals_match_the_web_publisher(owner, status, code, reason):
    def request(*args):
        if args[2].endswith("/publish?kinds=1"):
            owner.calls.append(("POST", "/grants/sample-grant/publish", None))
            raise scheduler_busy._Refused(status, code)
        return owner.request(*args)

    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=request)
    unavailable = [body["reason"] for path, body in _posts(owner.calls) if path.endswith("/unavailable")]
    assert unavailable == ([reason] if reason else [])


def test_one_failing_grant_does_not_stop_the_others(owner):
    broken = {**owner.state["grant"], "id": "broken-grant"}

    def request(endpoint, method, path, body):
        if path == "/grants?kinds=1":
            owner.calls.append((method, "/grants", None))
            return {"grants": [broken, owner.state["grant"]]}
        if path.startswith("/grants/broken-grant/"):
            raise OSError("network failure")
        return owner.request(endpoint, method, path, body)

    assert outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=request) == (
        outbound_sharing.POLL_INTERVAL
    )
    assert [path for path, _ in _posts(owner.calls)] == ["/grants/sample-grant/publish"]


def test_status_counts_only_grants_with_an_established_approval(owner, monkeypatch):
    # A recently published read-only share needs no work, yet its approval is still established.
    owner.state["grant"].update(
        accessLevel="read_only", phase="fresh", lastPublishedAt=datetime.now(timezone.utc).isoformat(),
    )
    publisher = outbound_sharing.Publisher()
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert publisher.status[0] == 1
    owner.collections.fetch.assert_not_called()

    owner.approvals["sample-grant"] = []
    unapproved = outbound_sharing.Publisher()
    unapproved.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert unapproved.status[0] == 0


def test_unreadable_approvals_count_no_share_and_are_retried_later(owner, monkeypatch):
    clock = [100]
    monkeypatch.setattr(outbound_sharing.time, "monotonic", lambda: clock[0])
    publisher = outbound_sharing.Publisher()
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert publisher.status[0] == 1

    sharing_approvals.load.side_effect = sharing_approvals.ApprovalsUnavailableError()
    clock[0] = 200
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert publisher.status[0] == 0
    loads = sharing_approvals.load.call_count
    clock[0] = 205
    publisher.poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert sharing_approvals.load.call_count == loads


def test_status_follows_every_approval_load_across_grants(owner, monkeypatch):
    # A due read-write share and a recently published read-only share that needs no work.
    fresh = {
        **owner.state["grant"], "id": "fresh-grant", "accessLevel": "read_only", "phase": "fresh",
        "lastPublishedAt": datetime.now(timezone.utc).isoformat(),
    }
    owner.approvals["fresh-grant"] = owner.approvals["sample-grant"]

    def request(endpoint, method, path, body):
        if path == "/grants?kinds=1":
            return {"grants": [owner.state["grant"], fresh]}
        return owner.request(endpoint, method, path, body)

    clock = [100]
    monkeypatch.setattr(outbound_sharing.time, "monotonic", lambda: clock[0])
    publisher = outbound_sharing.Publisher()

    def poll(now):
        clock[0] = now
        publisher.poll(owner.session, lambda: None, Mock(), request=request)
        return publisher.status[0]

    assert poll(100) == 2
    # The renewal of the due share finds the approvals unreadable: neither share counts.
    sharing_approvals.load.side_effect = sharing_approvals.ApprovalsUnavailableError()
    assert poll(120) == 0
    # They are readable again but no longer cover the read-only share.
    sharing_approvals.load.side_effect = lambda *_: owner.approvals
    del owner.approvals["fresh-grant"]
    assert poll(140) == 1
    # The owner confirms it again; the next renewal of the other share picks that up.
    owner.approvals["fresh-grant"] = owner.approvals["sample-grant"]
    assert poll(160) == 2


def _envelope(key):
    # The shape of a cached collection envelope whose third field is the wrapped collection key.
    return msgpack.packb([1, msgpack.packb(["collection", 1, key], use_bin_type=True)], use_bin_type=True)


@pytest.mark.parametrize("cached_uid,published", [("events-source", True), ("other-collection", False)])
def test_source_key_stored_for_another_collection_is_not_used(owner, monkeypatch, cached_uid, published):
    owner.collections.cache_save.side_effect = lambda collection: _envelope(collection.uid.encode())
    monkeypatch.setattr(outbound_sharing, "_cached_envelopes", lambda _: [(cached_uid, _envelope(b"events-source"))])
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    if published:
        assert [path for path, _ in _posts(owner.calls)] == ["/grants/sample-grant/publish"]
    else:
        assert _posts(owner.calls) == [("/grants/sample-grant/unavailable", {
            "generation": 4, "sourceToken": "composite-token", "reason": "source_unavailable",
        })]
        owner.managers["events-source"][1].list.assert_not_called()


@pytest.mark.parametrize("meta", [None, ["listed"], "text"])
def test_note_without_map_metadata_is_published_untitled(owner, meta):
    owner.managers["notes-source"][1].list.return_value.data[1].meta = meta
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    method, path, payload = owner.calls[-1]
    assert path == "/grants/sample-grant/publish"
    assert payload["full"][-1]["content"] == "---\n---\nBody\r\n"


class _FetchedNote:
    """The bound note as the SDK fetches it: setting its content makes a new revision."""

    def __init__(self, meta):
        self.uid, self.etag, self._content, self.meta = "notes-item", "notes-item-revision", b"Body\r\n", meta
        self.deleted = self.missing_content = False

    def verify(self):
        return True

    @property
    def content(self):
        return self._content

    @content.setter
    def content(self, value):
        self._content, self.etag = value, "replacement-revision"


def _replaceable_note(owner, meta):
    manager = owner.managers["notes-source"][1]
    owner.state["full"][0]["nativeEtag"] = "notes-item-revision"
    fetched = _FetchedNote(meta)
    manager.fetch.return_value = fetched
    manager.cache_save.side_effect = lambda item, **_: _pack_item(item, "notes-item-revision")
    return fetched


def _replacement(content):
    return _work(
        "notes", kind="replace", href="initial-title-123abc.md", nativeUid="notes-item",
        nativeEtag="notes-item-revision", content=content,
    )


@pytest.mark.parametrize("meta", [[["name", "Listed"]], "text", 3])
def test_replacement_refuses_metadata_that_is_not_a_map(owner, meta):
    fetched = _replaceable_note(owner, meta)
    owner.state["work"] = [_replacement("Changed")]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "unsupported"
    assert fetched.meta == meta and fetched.content == b"Body\r\n"


def test_replacement_of_a_note_without_metadata_adds_only_its_time(owner):
    fetched = _replaceable_note(owner, None)
    owner.state["work"] = [_replacement("Changed")]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert owner.calls[-1][1] == "/grants/sample-grant/work/live-intent/commit"
    assert set(fetched.meta) == {"mtime"} and fetched.content == b"Changed"


def _published_size(owner, operation, body, generation):
    """The byte size of the refresh that follows the committed change, measured on its own."""
    # The commit advances the generation, and the refresh after it carries the new one.
    owner.state["grant"]["generation"] = generation + 1
    manager = owner.managers["notes-source"][1]
    page = manager.list.return_value
    members = list(page.data)
    full = list(owner.state["full"])
    if operation == "create":
        members.append(_native_item("new-item", body.encode(), {"name": "incoming", "mtime": 0}))
        owner.state["full"].append({
            "sourceUid": "notes-source", "sourceKind": "notes", "nativeUid": "new-item",
            "nativeEtag": "new-item-revision", "href": "incoming.md",
        })
    else:
        members[1] = _native_item("notes-item", body.encode(), {"name": "Renamed", "mtime": 0})
        members[1].etag = "replacement-revision"
    manager.list.return_value = SimpleNamespace(done=True, stoken=page.stoken, data=members)
    sizes = []

    def request(endpoint, method, path, payload):
        if path.endswith("/publish?kinds=1"):
            sizes.append(len(payload))
            raw = sum(len(row["content"].encode()) for row in json.loads(payload)["full"])
            # Escaped newlines make the publication larger than the items it carries.
            assert raw < len(payload) - len(body) // 4
        return owner.request(endpoint, method, path, payload)

    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=request)
    manager.list.return_value = page
    owner.state["full"][:] = full
    owner.state["grant"]["generation"] = generation
    owner.calls.clear()
    return sizes[0]


def _prepare_change(owner, operation, body):
    if operation == "create":
        manager = owner.managers["notes-source"][1]
        created = _native_item("new-item", b"")
        manager.create.return_value = created
        manager.cache_save.return_value = _pack_item(created, None)
        owner.state["work"] = [_work("notes", content=body)]
    else:
        # Replacing the note's body leaves only the new one in the publication.
        _replaceable_note(owner, {"name": "Renamed", "mtime": 0})
        owner.state["work"] = [_replacement(body)]


@pytest.mark.parametrize("operation", ["create", "replace"])
@pytest.mark.parametrize("over", [False, True], ids=["fits", "one-byte-over"])
@pytest.mark.parametrize("generation", [4, 9], ids=["same-digits", "one-more-digit"])
def test_change_that_would_push_the_share_over_its_cap_is_refused(owner, monkeypatch, operation, over, generation):
    body = "abc\n" * 2048
    size = _published_size(owner, operation, body, generation)
    monkeypatch.setattr(outbound_sharing, "MAX_BYTES", size - over)
    _prepare_change(owner, operation, body)
    on_commit = Mock()
    outbound_sharing.Publisher().poll(owner.session, lambda: None, on_commit, request=owner.request)
    if over:
        assert _rejection(owner) == "unsupported"
        assert not any(path.endswith("/commit") for _, path, _ in owner.calls)
        on_commit.assert_not_called()
    else:
        assert owner.calls[-1][1] == "/grants/sample-grant/work/live-intent/commit"
        on_commit.assert_called_once_with()


class _PagedOptions:
    """FetchOptions that keep the cursor, so a test listing can be served in pages."""

    cursor = None

    def stoken(self, value):
        self.cursor = value
        return self

    def limit(self, _):
        return self

    def with_collection(self, _):
        return self


@pytest.mark.parametrize("operation,committed", [("create", False), ("replace", True)])
def test_create_that_would_overrun_the_source_scan_is_refused(owner, monkeypatch, operation, committed):
    # Two pages of two rows: the root, the bound note, the structured note and a deleted note.
    monkeypatch.setattr(outbound_sharing, "PAGE_SIZE", 2)
    monkeypatch.setattr(outbound_sharing, "MAX_PAGES", 2)
    monkeypatch.setattr(outbound_sharing, "FetchOptions", _PagedOptions)
    manager = owner.managers["notes-source"][1]
    deleted = _native_item("deleted-note", b"")
    deleted.deleted = True
    rows = [*manager.list.return_value.data, deleted]

    def page(options):
        start = int(options.cursor or 0)
        return SimpleNamespace(done=start + 2 >= len(rows), stoken=str(start + 2), data=rows[start:start + 2])

    manager.list.side_effect = page
    _prepare_change(owner, operation, "Small")
    on_commit = Mock()
    outbound_sharing.Publisher().poll(owner.session, lambda: None, on_commit, request=owner.request)
    if committed:
        # A replacement adds no row, so the full last page still publishes.
        assert owner.calls[-1][1] == "/grants/sample-grant/work/live-intent/commit"
        on_commit.assert_called_once_with()
    else:
        assert _rejection(owner) == "unsupported"
        assert not any(path.endswith("/commit") for _, path, _ in owner.calls)


@pytest.mark.parametrize("content", ["---\n# Heading\n---\nBody", "---\nproject: Orion\n---\nBody"])
def test_recipient_note_with_a_header_the_export_does_not_write_is_rejected(owner, content):
    owner.state["work"] = [_work("notes", content=content)]
    outbound_sharing.Publisher().poll(owner.session, lambda: None, Mock(), request=owner.request)
    assert _rejection(owner) == "unsupported"
    owner.managers["notes-source"][1].create.assert_not_called()
