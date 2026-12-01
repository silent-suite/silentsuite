"""Synthetic producer/consumer tests. The provider ledger and journal survive host restarts."""

import base64
from contextlib import nullcontext
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import pytest

from silentsuite_bridge.external_caldav_wire import ReplicaRecord
from silentsuite_bridge.external_caldav_write import source_key
from silentsuite_bridge.external_provider import CalendarInfo, Inventory, ProviderError, Resource
from silentsuite_bridge.external_sync import ExternalSync, ReplicaSnapshot, SyncPaused

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "external-caldav"
URL = "https://calendar.example.invalid/dav/work/"
PRINCIPAL = "https://calendar.example.invalid/principals/test/"
HREF = "/dav/work/imported.ics"
RIGHTS = dict.fromkeys(("read", "create", "update", "delete"), True)
CONNECTION = str(uuid4())
HOST = str(uuid4())
BINDING = dict(connection_id=CONNECTION, host_id=HOST, epoch=1)
COMMON = {"v": 1, "connectionId": CONNECTION, "epoch": 1}
EDITABLE = (FIXTURES / "editable-event.ics").read_bytes()
IDENTITY = "editable-event@example.invalid"
TITLE = "Review the workshop agenda"


class Journal:
    def __init__(self):
        self.data = {}

    def get(self, namespace, key):
        return self.data.get((namespace, key))

    def put(self, namespace, key, value):
        self.data[namespace, key] = value

    def delete(self, namespace, key):
        self.data.pop((namespace, key), None)

    def enumerate(self, namespace):
        return tuple((k, v) for (n, k), v in self.data.items() if n == namespace)

    def transaction(self):
        return nullcontext()

    def password(self):
        return "synthetic"


class Replica:
    def __init__(self):
        self.records = {}
        self.revisions = {}
        self.commits = []
        self.after_commit = None
        self.add(ReplicaRecord("control", "control", dict(COMMON, externalKind="control"),
                               dict(COMMON, ownerHostId=HOST, state="active", sourceKey=source_key(URL, PRINCIPAL),
                                    capabilities=RIGHTS, lastConfirmedExchange=None)))

    def add(self, rec):
        self.records[rec.uid] = rec
        self.revisions[rec.uid] = str(uuid4())

    def snapshot(self):
        records = {uid: record for uid, record in self.records.items() if uid != "control"}
        return ReplicaSnapshot(self.records["control"], self.revisions.copy(), records)

    def prepare_event(self):
        uid = uuid4().hex
        return uid, uid.encode()

    def commit(self, expected, changes, *, prepared=None):
        assert "control" in expected
        assert all(self.revisions.get(uid) == revision for uid, revision in expected.items())
        for uid, rec in changes.items():
            assert uid in expected
            if uid not in self.records:
                assert prepared == uid.encode()
            self.add(rec)
        self.commits.append(set(changes))
        if self.after_commit:
            self.after_commit(changes)


class Provider:
    def __init__(self):
        self.members = {}
        self.writes = []
        self.info = CalendarInfo(URL, PRINCIPAL, RIGHTS, False)
        self.after_dispatch = None
        self.before_authorize = None
        self.fail_inventory = False

    def discover(self):
        return self.info

    def inventory(self, token=None):
        if self.fail_inventory:
            raise ProviderError("incomplete")
        return Inventory(True, {h: r.etag for h, r in self.members.items()}, frozenset(), None)

    def read(self, href):
        if href not in self.members:
            raise ProviderError("missing")
        return self.members[href]

    def new_href(self):
        return "/dav/work/" + uuid4().hex + ".ics"

    def confirm_absent(self, href):
        return href not in self.members

    def seed(self, href=HREF, body=EDITABLE, caps=RIGHTS):
        self.members[href] = Resource(href, body, '"' + uuid4().hex + '"', caps)

    def dispatch(self, action, href, body, etag, authorize):
        if self.before_authorize:
            self.before_authorize()
        if authorize() is not True:
            raise ProviderError("denied")
        rec = self.members.get(href)
        if (rec.etag if rec else None) != etag:
            raise ProviderError("precondition")
        self.writes.append((action, href))
        if action == "delete":
            del self.members[href]
        else:
            self.seed(href, body)
        if self.after_dispatch:
            self.after_dispatch(href)

    def create(self, href, body, *, authorize):
        self.dispatch("create", href, body, None, authorize)

    def update(self, href, body, etag, *, authorize):
        self.dispatch("update", href, body, etag, authorize)

    def delete(self, href, etag, *, authorize):
        self.dispatch("delete", href, None, etag, authorize)


@pytest.fixture
def rig():
    journal, replica, provider = Journal(), Replica(), Provider()
    ExternalSync.initialize(journal, **BINDING)
    return ExternalSync(provider, replica, journal, **BINDING), provider, replica


def _restart(engine):
    return ExternalSync(engine.provider, engine.replica, engine.journal, **BINDING)


def _events(replica):
    return [r for r in replica.records.values() if r.kind == "event"]


def _queue(replica, event, action="update", uid="op", **overrides):
    changes = [{"field": "SUMMARY", "before": TITLE, "after": "Edited"}] if action == "update" else []
    body = dict(COMMON, eventUid=event.uid, action=action, componentKey={"uid": IDENTITY, "recurrenceId": None},
                baseProviderVersion=event.meta["providerVersion"], predecessorOpUid=None,
                changes=changes, state="queued")
    if action == "create":
        component = EDITABLE[EDITABLE.index(b"BEGIN:VEVENT"):EDITABLE.index(b"END:VCALENDAR")]
        body["createVevent"] = base64.b64encode(component).decode("ascii")
    replica.add(ReplicaRecord(uid, "operation", dict(COMMON, externalKind="operation"), dict(body, **overrides)))


def _import(engine, provider, replica, **kwargs):
    provider.seed(**kwargs)
    engine.cycle()
    return _events(replica)[0]


def _pending(replica):
    meta = dict(COMMON, externalKind="event", visibility="pending", providerVersion=None,
                capabilities=dict.fromkeys(RIGHTS, False))
    pending = ReplicaRecord("reserved", "event", meta, b"")
    replica.add(pending)
    return pending


@pytest.mark.parametrize("cut", ["response", "ack"])
def test_restart_after_create_keeps_one_href_and_publishes_one_canonical_version(rig, cut):
    engine, provider, replica = rig
    event = _pending(replica)
    _queue(replica, event, "create")

    def normalize(href):
        current = provider.members[href]
        provider.seed(href, current.body.replace(b"DTSTAMP:20260301", b"DTSTAMP:20260401"))
        if cut == "response":
            raise ProviderError("uncertain")

    def lose_ack(changes):
        if "op" in changes:
            raise ConnectionError()

    provider.after_dispatch = normalize
    if cut == "ack":
        replica.after_commit = lose_ack
    with pytest.raises((ProviderError, ConnectionError)):
        engine.cycle()
    provider.after_dispatch = replica.after_commit = None
    engine = _restart(engine)
    engine.cycle()
    confirmed = replica.records[event.uid]
    acknowledgement = replica.records["op"]
    assert confirmed.body == next(iter(provider.members.values())).body
    assert b"DTSTAMP:20260401" in confirmed.body
    assert confirmed.meta["providerVersion"] == acknowledgement.body["resultProviderVersion"]
    assert acknowledgement.body["state"] == "applied"
    assert {event.uid, "op"} in replica.commits
    prior = list(replica.commits)
    engine.cycle()
    assert replica.commits == prior
    assert len(provider.writes) == len(provider.members) == 1
    assert engine.drain()


def test_timeout_without_observable_create_blocks_replay_and_disconnect(rig):
    engine, provider, replica = rig
    _queue(replica, _pending(replica), "create")

    def disappear(href):
        provider.members.pop(href)
        raise ProviderError("uncertain")

    provider.after_dispatch = disappear
    with pytest.raises(ProviderError, match="uncertain"):
        engine.cycle()
    engine = _restart(engine)
    assert engine.cycle().pending == 1
    assert not engine.drain()
    assert len(provider.writes) == 1
    assert replica.records["op"].body["state"] == "queued"


def test_update_and_delete_touch_only_the_one_mapped_resource(rig):
    engine, provider, replica = rig
    event = _import(engine, provider, replica)
    _queue(replica, event)
    engine.cycle()
    assert provider.read(HREF).body == EDITABLE.replace(TITLE.encode(), b"Edited")
    assert replica.records[event.uid].body == provider.read(HREF).body
    _queue(replica, replica.records[event.uid], "delete", uid="del")
    engine.cycle()
    deleted = replica.records[event.uid]
    assert deleted.meta["visibility"] == "deleted"
    assert b"SUMMARY:Edited" in deleted.body
    assert replica.records["del"].body["resultProviderVersion"] == deleted.meta["providerVersion"]
    assert provider.writes == [("update", HREF), ("delete", HREF)]
    assert engine.drain()


def test_provider_edit_and_late_draft_keep_both_originals(rig):
    engine, provider, replica = rig
    event = _import(engine, provider, replica)
    _queue(replica, event)
    provider.seed(body=EDITABLE.replace(TITLE.encode(), b"Changed upstream"))
    engine.cycle()
    assert replica.records[event.uid].body == provider.read(HREF).body
    assert replica.records["op"].body["changes"][0]["after"] == "Edited"
    assert replica.records["op"].body["state"] == "conflict"
    assert engine.journal.get("originals", event.meta["providerVersion"])
    assert not provider.writes


@pytest.mark.parametrize("action", ["update", "delete"])
@pytest.mark.parametrize("restricted", ["meeting", "acl", "weak", "duplicate"])
def test_restricted_resources_never_dispatch(rig, action, restricted):
    engine, provider, replica = rig
    body = (FIXTURES / "scheduling-event.ics").read_bytes() if restricted == "meeting" else EDITABLE
    caps = dict(RIGHTS, update=False, delete=False) if restricted == "acl" else RIGHTS
    provider.seed(body=body, caps=caps)
    if restricted == "weak":
        provider.members[HREF] = replace(provider.read(HREF), etag=None)
    if restricted == "duplicate":
        provider.seed("/dav/work/another.ics")
    engine.cycle()
    event = _events(replica)[0]
    _queue(replica, event, action)
    engine.cycle()
    assert replica.records["op"].body["state"] in ("conflict", "denied", "unsupported")
    assert provider.read(HREF).body == body
    assert not provider.writes


def test_incomplete_or_suddenly_empty_listing_preserves_both_events(rig):
    engine, provider, replica = rig
    provider.seed()
    provider.seed("/dav/work/another.ics", EDITABLE.replace(IDENTITY.encode(), b"another@example.invalid"))
    engine.cycle()
    originals = _events(replica)
    provider.members.clear()
    provider.fail_inventory = True
    with pytest.raises(ProviderError, match="incomplete"):
        engine.cycle()
    provider.fail_inventory = False
    assert engine.cycle().held == 2
    assert engine.cycle().held == 2
    assert _events(replica) == originals
    assert not provider.writes


def test_epoch_handoff_just_before_dispatch_fences_the_old_host(rig):
    engine, provider, replica = rig
    event = _import(engine, provider, replica)
    _queue(replica, event)

    def transfer():
        old = replica.records["control"]
        replica.add(replace(old, body=dict(old.body, ownerHostId=str(uuid4()), epoch=2)))

    provider.before_authorize = transfer
    with pytest.raises(SyncPaused):
        engine.cycle()
    assert not provider.writes
    assert replica.records["op"].body["state"] == "queued"


def test_a_missing_journal_never_bootstraps_from_a_pending_create(rig):
    engine, provider, replica = rig
    _queue(replica, _pending(replica), "create")
    engine.journal = Journal()
    with pytest.raises(SyncPaused, match="journal_binding"):
        engine.cycle()
    assert not provider.writes


def test_lossy_provider_normalization_preserves_provider_copy_and_conflicts(rig):
    engine, provider, replica = rig
    original = EDITABLE.replace(b"BEGIN:VEVENT", b"X-PRIVATE:kept\r\nBEGIN:VEVENT")
    event = _import(engine, provider, replica, body=original)
    _queue(replica, event)

    def normalize(href):
        provider.seed(href, provider.read(href).body.replace(b"X-PRIVATE:kept\r\n", b""))

    provider.after_dispatch = normalize
    engine.cycle()
    assert replica.records["op"].body["state"] == "conflict"
    assert replica.records[event.uid].body == provider.read(HREF).body
    assert len(provider.writes) == 1


def test_controlled_drain_preserves_an_undispatched_delete(rig):
    engine, provider, replica = rig
    event = _import(engine, provider, replica)
    _queue(replica, event, "delete")
    control = replica.records["control"]
    replica.add(replace(control, body=dict(control.body, state="paused")))
    assert engine.drain()
    assert provider.read(HREF).body == event.body
    assert replica.records["op"].body["state"] == "queued"
    assert not provider.writes


def test_principal_change_and_lost_collection_create_right(rig):
    engine, provider, replica = rig
    _queue(replica, _pending(replica), "create")
    provider.info = replace(provider.info, principal=PRINCIPAL + "other")
    with pytest.raises(SyncPaused, match="provider_binding"):
        engine.cycle()
    provider.info = replace(provider.info, principal=PRINCIPAL, capabilities=dict(RIGHTS, create=False))
    engine.cycle()
    assert not replica.records["control"].body["capabilities"]["create"]
    assert replica.records["op"].body["state"] == "denied"
    assert not provider.writes


def test_regenerated_sdk_revision_after_upstream_write_holds_ack(rig):
    engine, provider, replica = rig
    event = _import(engine, provider, replica)
    _queue(replica, event)

    def advance_revision(href):
        replica.add(event)

    provider.after_dispatch = advance_revision
    assert engine.cycle().held
    assert _restart(engine).cycle().held
    assert replica.records[event.uid] == event
    assert replica.records["op"].body["state"] == "queued"
    assert engine.journal.get("divergent", event.uid)
    assert not engine.drain()
    assert provider.writes == [("update", HREF)]


def test_cycle_in_operation_lineage_preserves_both_proposals(rig):
    engine, provider, replica = rig
    event = _import(engine, provider, replica)
    _queue(replica, event, uid="a", predecessorOpUid="b")
    _queue(replica, event, uid="b", predecessorOpUid="a")
    engine.cycle()
    for uid in ("a", "b"):
        assert replica.records[uid].body["state"] == "conflict"
        assert replica.records[uid].body["changes"][0]["after"] == "Edited"
    assert not provider.writes


@pytest.mark.parametrize("supports_delta", [False, True])
def test_lost_delete_receipt_requires_a_named_tombstone(rig, supports_delta):
    engine, provider, replica = rig
    if supports_delta:
        def inventory(token=None):
            etags = {href: r.etag for href, r in provider.members.items()}
            gone = frozenset([HREF]) if token and not etags else frozenset()
            return Inventory(token is None, etags, gone, "synthetic-token")

        provider.inventory = inventory

    event = _import(engine, provider, replica)
    _queue(replica, event, "delete")

    def lose_response(href):
        raise ProviderError("uncertain")

    provider.after_dispatch = lose_response
    with pytest.raises(ProviderError, match="uncertain"):
        engine.cycle()
    engine = _restart(engine)
    engine.cycle()
    assert provider.writes == [("delete", HREF)]
    assert engine.drain() is supports_delta
    assert replica.records["op"].body["state"] == ("applied" if supports_delta else "queued")
    assert replica.records[event.uid].body == event.body
