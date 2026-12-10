"""Write/read contract, audience checks, CAS and replay at the Python SDK boundary."""

import base64
import hashlib
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock

import msgpack
import pytest
from etebase import CollectionAccessLevel

from silentsuite_bridge.external_caldav_wire import ReplicaRecord, decode_replica_header, decode_replica_record
from silentsuite_bridge.external_caldav_write import header_bytes, record_bytes, source_key
from silentsuite_bridge.external_replica import LinkedReplica, ReplicaUnavailable

from .dav_fixtures import SdkItem, SnapshotStore
from .test_external_caldav_wire import COLLECTION, VECTORS, _body_bytes, _frame


def _record(name):
    vector = next(v for v in VECTORS["records"] if v["name"] == name)
    raw = _frame(vector, _body_bytes(vector["body"]))
    header = decode_replica_header(COLLECTION["type"], COLLECTION["text"].encode())
    return header, decode_replica_record(header, vector["uid"], raw)


@pytest.mark.parametrize("vector", [v for v in VECTORS["records"] if v["kind"]], ids=lambda v: v["name"])
def test_writes_frozen_vectors(vector):
    header, _ = _record("control")
    body = _body_bytes(vector["body"])
    frame = _frame(vector, body)
    record = decode_replica_record(header, vector["uid"], frame)
    assert header_bytes(header) == COLLECTION["text"].encode()
    assert decode_replica_record(header, vector["uid"], record_bytes(header, record)) == record
    if vector["kind"] == "event":
        assert record_bytes(header, record).endswith(body)


def test_source_key_frames_both_identities():
    assert source_key("ab", "c") == hashlib.sha256(b"\0\0\0\2ab\0\0\0\1c").hexdigest()
    assert source_key("ab", "c") != source_key("a", "bc")


@pytest.fixture
def sdk(monkeypatch):
    header, control = _record("control")
    _, event = _record("event")
    admin = CollectionAccessLevel.Admin
    root = SimpleNamespace(uid="root", meta={"name": "Work"}, content=header_bytes(header), deleted=False,
                           collection_type=COLLECTION["type"], access_level=admin, item=SdkItem("root", {}, b"root"),
                           verify=lambda: True)
    records = {r.uid: SdkItem(r.uid, {}, record_bytes(header, r)) for r in (control, event)}
    monkeypatch.setattr(SdkItem, "missing_content", False, raising=False)

    def page(records):
        return SimpleNamespace(data=deepcopy(list(records)), done=True)

    manager = Mock()
    manager.list.side_effect = lambda kinds, opts: page([root])
    member = SimpleNamespace(username="owner", access_level=admin)
    members = [member]
    manager.get_member_manager.return_value.list.side_effect = lambda opts: page(members)
    items = manager.get_item_manager.return_value
    items.list.side_effect = lambda opts: page(records.values())
    items.fetch.side_effect = lambda uid: deepcopy(records[uid])
    ids = iter(["op-one", "pending-one", "op-two", "pending-two"])
    items.create.side_effect = lambda meta, data: SdkItem(next(ids), meta, data)
    blobs = SnapshotStore()
    items.cache_save.side_effect = blobs.save
    items.cache_load.side_effect = blobs.load

    def transaction(writes, deps):
        assert {root.item.uid, control.uid} <= {i.uid for i in deps} | {i.uid for i in writes}
        records.update({i.uid: deepcopy(i) for i in writes})

    items.transaction.side_effect = transaction
    invites = Mock()
    invites.pubkey = b"x" * 32
    invites.fetch_user_profile.return_value.pubkey = invites.pubkey
    invites.list_outgoing.side_effect = lambda opts: page([])
    account = SimpleNamespace(get_collection_manager=lambda: manager, get_invitation_manager=lambda: invites)
    current = Mock(return_value=True)
    replica, = LinkedReplica.discover(account, "owner", current=current)
    return SimpleNamespace(replica=replica, records=records, items=items, control=control, event=event,
                           members=members, invites=invites, root=root, manager=manager, current=current, page=page)


def test_prepared_create_replays_after_ack_without_second_transaction(sdk):
    _, example = _record("create")
    prepared = sdk.replica.prepare_operation(sdk.replica.snapshot(), action="create", changes=[],
                                             component_key=example.body["componentKey"],
                                             create_vevent=base64.b64decode(example.body["createVevent"]))
    assert b"BEGIN:VEVENT" not in prepared.payload
    assert sdk.replica.submit_operation(prepared.payload) == prepared.operation_uid
    snap = sdk.replica.snapshot()
    proposal = snap.records[prepared.operation_uid]
    assert snap.records[prepared.event_uid].meta["visibility"] == "pending"
    assert proposal.body["eventUid"] == prepared.event_uid
    sdk.records[proposal.uid].content = record_bytes(
        sdk.replica.header, replace(proposal, body=dict(proposal.body, state="conflict")))
    assert sdk.replica.submit_operation(prepared.payload) == prepared.operation_uid
    sdk.items.transaction.assert_called_once()


@pytest.mark.parametrize("deleted", [False, True])
def test_root_failing_integrity_check_is_unavailable_not_missing(sdk, deleted):
    sdk.root.verify = lambda: False
    sdk.root.deleted = deleted
    for read in (sdk.replica.snapshot, sdk.replica.snapshot_for_display):
        with pytest.raises(ReplicaUnavailable) as raised:
            read()
        assert str(raised.value) == "invalid_collection"


@pytest.mark.parametrize("shared", [False, True])
def test_inventory_with_a_wrapped_key_stored_for_two_collections_is_unavailable(sdk, shared):
    # Byte-identical wrapped keys in etebase 0.6.1's cache_save shape (see test_collection_list_sync).
    def envelope(wrapped):
        fields = [["item"], 0, wrapped, b"collection-type", None]
        return msgpack.packb([1, list(msgpack.packb(fields, use_bin_type=True))], use_bin_type=True)

    other = deepcopy(sdk.root)
    other.uid = "other"
    other.deleted = True  # skipped by the inventory otherwise, so only the key check can refuse it
    sdk.manager.list.side_effect = lambda kinds, opts: sdk.page([sdk.root, other])
    wraps = {"root": b"wrap-root", "other": b"wrap-root" if shared else b"wrap-other"}
    sdk.manager.cache_save.side_effect = lambda collection: envelope(wraps[collection.uid])
    if not shared:
        sdk.replica.snapshot()
        return
    for read in (sdk.replica.snapshot, sdk.replica.snapshot_for_display):
        with pytest.raises(ReplicaUnavailable) as raised:
            read()
        assert str(raised.value) == "invalid_collection"
    sdk.items.transaction.assert_not_called()


@pytest.mark.parametrize("change", ["shared", "invite", "owner", "session", "unknown", "duplicate"])
def test_snapshot_refuses_unverified_inventory(sdk, change):
    if change == "shared":
        sdk.members.append(SimpleNamespace(username="guest", access_level=CollectionAccessLevel.ReadOnly))
    elif change == "invite":
        sdk.invites.list_outgoing.side_effect = lambda opts: sdk.page([SimpleNamespace(collection=sdk.root.uid)])
    elif change == "owner":
        sdk.invites.fetch_user_profile.return_value.pubkey = b"y" * 32
    elif change == "session":
        sdk.current.return_value = False
    elif change == "unknown":
        sdk.records["bad"] = SdkItem("bad", {}, b"invalid")
    else:
        second = deepcopy(sdk.root)
        second.uid = "second"
        sdk.manager.list.side_effect = lambda kinds, opts: sdk.page([sdk.root, second])
    with pytest.raises(ReplicaUnavailable):
        sdk.replica.snapshot()
    if change != "unknown":
        with pytest.raises(ReplicaUnavailable):
            sdk.replica.snapshot_for_display()
    sdk.items.transaction.assert_not_called()


def test_display_keeps_supported_sibling_and_reserves_unknown_revision(sdk):
    opened = sdk.replica.snapshot()
    _, example = _record("create")
    prepared = sdk.replica.prepare_operation(opened, action="create", changes=[],
                                             component_key=example.body["componentKey"],
                                             create_vevent=base64.b64decode(example.body["createVevent"]))
    future = next(v for v in VECTORS["records"] if v["name"] == "unknown-version")
    item = SdkItem("future", {}, _frame(future, _body_bytes(future["body"])))
    sdk.records[item.uid] = item
    expected_revisions = {uid: record.etag for uid, record in sdk.records.items()}
    view = sdk.replica.snapshot_for_display()
    assert view.records == {sdk.event.uid: sdk.event}
    assert view.control == sdk.control
    assert view.revisions == expected_revisions
    with pytest.raises(ReplicaUnavailable, match="unreadable_item"):
        sdk.replica.prepare_event()
    with pytest.raises(ReplicaUnavailable, match="unreadable_item"):
        sdk.replica.submit_operation(prepared.payload)
    with pytest.raises(ReplicaUnavailable, match="unreadable_item"):
        sdk.replica.commit(view.revisions, {sdk.event.uid: sdk.event})
    sdk.items.transaction.assert_not_called()


def test_previously_visible_uid_remains_observed_when_opaque(sdk):
    before = sdk.replica.snapshot_for_display()
    item = sdk.records[sdk.event.uid]
    item.content = b"unrecognized"
    after = sdk.replica.snapshot_for_display()
    assert item.uid in before.records and item.uid not in after.records
    assert after.revisions.keys() == before.revisions.keys()
    assert before.revisions[item.uid] != after.revisions[item.uid] == item.etag
    assert after.revisions.keys() - after.records.keys() - {after.control.uid} == {item.uid}
    sdk.items.transaction.assert_not_called()


def test_display_refuses_invalid_control_and_incomplete_item_listing(sdk):
    valid_control = sdk.records[sdk.control.uid]
    sdk.records[sdk.control.uid] = SdkItem(sdk.control.uid, {}, b"invalid")
    with pytest.raises(ReplicaUnavailable, match="invalid_control"):
        sdk.replica.snapshot_for_display()
    sdk.records[sdk.control.uid] = valid_control
    # A decoded event from a partial page cannot establish an authoritative view.
    sdk.items.list.side_effect = lambda _: SimpleNamespace(data=[sdk.records[sdk.event.uid]], done=False, stoken=None)
    with pytest.raises(ReplicaUnavailable, match="incomplete_listing"):
        sdk.replica.snapshot_for_display()


def test_stale_event_or_control_revision_cannot_publish(sdk):
    snap = sdk.replica.snapshot()
    event = sdk.event
    updated = ReplicaRecord(event.uid, "event", dict(event.meta, visibility="deleted"), event.body)
    expected = {event.uid: snap.revisions[event.uid], sdk.control.uid: snap.revisions[sdk.control.uid]}
    sdk.records[sdk.control.uid].meta["changed"] = True
    with pytest.raises(ReplicaUnavailable, match="stale_revision"):
        sdk.replica.commit(expected, {event.uid: updated})
    sdk.items.transaction.assert_not_called()
