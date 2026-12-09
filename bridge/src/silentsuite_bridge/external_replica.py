"""Owner-private Etebase collections and revision-checked external calendar edits."""

import base64
import hmac
from dataclasses import dataclass, replace

import msgpack
from etebase import CollectionAccessLevel, FetchOptions

from . import external_ical as ical
from .external_caldav_wire import (
    COLLECTION_TYPE, ReplicaRecord, is_listed_event, read_replica_header, read_replica_record,
)
from .external_caldav_write import record_bytes
from .external_sync import ReplicaSnapshot, _request_body


class ReplicaUnavailable(RuntimeError):
    """Fixed reasons only. SDK exceptions may contain private data."""


def require(condition, reason):
    if not condition:
        raise ReplicaUnavailable(reason)


def _pages(fetch, cursor="stoken"):
    token = None
    seen = set()
    for _ in range(1024):
        options = FetchOptions().limit(256)
        if token is not None:
            getattr(options, cursor)(token)
        response = fetch(options)
        yield from response.data
        require(not tuple(getattr(response, "removed_memberships", ())), "membership_changed")
        if response.done:
            return
        token = getattr(response, cursor)
        require(token and token not in seen, "incomplete_listing")
        seen.add(token)
    raise ReplicaUnavailable("incomplete_listing")


def _owner(account, username, current):
    require(current() is True, "session_changed")
    manager = account.get_invitation_manager()
    own = bytes(manager.pubkey)
    require(len(own) == 32 and hmac.compare_digest(own, manager.fetch_user_profile(username).pubkey),
            "account_changed")
    return manager


def _inventory(account, username, current):
    invitations = _owner(account, username, current)
    invited = {i.collection for i in _pages(invitations.list_outgoing, "iterator")}
    manager = account.get_collection_manager()
    entries = {}
    from .local_cache import collection_keys_are_distinct, collection_verifies

    listed = list(_pages(lambda options: manager.list([COLLECTION_TYPE], options)))
    # Replica records are written with these keys: a wrapped key stored for two collections is refused.
    require(collection_keys_are_distinct((c.uid, manager.cache_save(c)) for c in listed), "invalid_collection")
    for collection in listed:
        # Checked before the deleted flag is trusted: an unverifiable root is unavailable, not gone.
        require(collection_verifies(collection), "invalid_collection")
        if collection.deleted or collection.collection_type != COLLECTION_TYPE:
            continue
        header = read_replica_header(collection)
        require(header and collection.uid not in entries, "invalid_collection")
        require(collection.access_level == CollectionAccessLevel.Admin and collection.uid not in invited,
                "collection_audience")
        members = _pages(manager.get_member_manager(collection).list, "iterator")
        require([(m.username, m.access_level) for m in members] == [(username, CollectionAccessLevel.Admin)],
                "collection_audience")
        items = manager.get_item_manager(collection)
        control_item = items.fetch(header.control_uid)
        control = read_replica_record(header, control_item)
        require(control and control.kind == "control", "invalid_control")
        entries[collection.uid] = (collection, header, control)
    require(current() is True, "session_changed")
    return entries


@dataclass(frozen=True)
class PreparedOperation:
    event_uid: str
    operation_uid: str
    payload: bytes


class LinkedReplica:
    def __init__(self, account, username, current, collection, header, source):
        self.account = account
        self.username = username
        self.current = current
        self.uid = collection.uid
        self.name = collection.meta["name"]
        self.header = header
        self.source = source

    @classmethod
    def discover(cls, account, username, *, current):
        """List accessible owner-private bindings. snapshot() also checks for duplicate sources."""
        return [cls(account, username, current, collection, header, control.body["sourceKey"])
                for collection, header, control in _inventory(account, username, current).values()]

    def _read(self, *, for_display=False):
        entries = _inventory(self.account, self.username, self.current)
        require(self.uid in entries, "missing_collection")
        collection, header, control = entries[self.uid]
        require(header == self.header and control.body["sourceKey"] == self.source, "binding_changed")
        require(all(uid == self.uid or other.body["state"] == "disconnected" or
                    (other.body["sourceKey"] != self.source and other_header.connection_id != header.connection_id)
                    for uid, (_, other_header, other) in entries.items()), "duplicate_binding")
        manager = self.account.get_collection_manager().get_item_manager(collection)
        items = {}
        records = {}
        revisions = {}
        for item in _pages(manager.list):
            require(item.uid not in revisions and item.etag, "invalid_revision")
            revisions[item.uid] = item.etag
            if item.uid == self.uid:
                continue  # Some SDK listing modes include the collection root.
            items[item.uid] = item
            if not item.deleted and item.missing_content:
                manager.download_content(item)
            record = read_replica_record(header, item)
            if item.uid == header.control_uid:
                require(record == control, "control_changed")
            elif record is not None:
                records[item.uid] = record
            else:
                # Its revision reserves this UID even when we cannot interpret its content.
                # Writers need the entire operation graph, including possible predecessors.
                require(for_display, "unreadable_item")
        require(header.control_uid in items and self.current() is True, "control_changed")
        return ReplicaSnapshot(control, revisions, records), collection, manager, items

    def snapshot(self):
        return self._read()[0]

    def snapshot_for_display(self):
        """Decoded records for readers. An observed UID with only a revision is opaque."""
        return self._read(for_display=True)[0]

    def prepare_event(self):
        _, _, manager, _ = self._read()
        item = manager.create({}, b"")
        return item.uid, manager.cache_save(item)

    def commit(self, expected, changes, *, prepared=None):
        """CAS every changed item plus the current collection, control and unchanged dependencies."""
        snap, collection, manager, items = self._read()
        require(snap.control.uid in expected and self.uid not in expected and changes
                and changes.keys() <= expected.keys(), "missing_dependency")
        require(all(snap.revisions.get(uid) == revision for uid, revision in expected.items()), "stale_revision")
        writes = []
        for uid, record in changes.items():
            require(uid == record.uid, "invalid_identity")
            item = items.get(uid)
            if item is None:
                require(prepared and record.kind == "event", "missing_prepared_item")
                item = manager.cache_load(prepared)
                require(item.uid == uid and not item.deleted and item.content == b"", "invalid_prepared_item")
            item.content = record_bytes(self.header, record)
            writes.append(item)
        deps = [items[uid] for uid in expected if uid not in changes]
        require(self.current() is True, "session_changed")
        manager.transaction(writes, [collection.item, *deps])

    def _editable(self, snapshot, body, event):
        control = snapshot.control
        require(control.body["state"] == "active" and body["epoch"] == control.meta["epoch"] and
                body["connectionId"] == self.header.connection_id, "inactive_connection")
        action = body["action"]
        caps = control.body["capabilities"]
        require(caps["read"] and caps[action], "denied")
        if action != "create":
            require(is_listed_event(event, control.meta["epoch"]) and
                    event.meta["providerVersion"] == body["baseProviderVersion"], "stale_revision")
            require(event.meta["capabilities"]["read"] and event.meta["capabilities"][action], "denied")
        try:
            _request_body(body, event.body if event is not None else None)
        except ical.CalendarEditError:
            raise ReplicaUnavailable("unsupported") from None

    def prepare_operation(self, snapshot, *, action, component_key, changes, event_uid=None,
                          create_vevent=None, predecessor=None, state="queued"):
        """Freeze the opened version and SDK-encrypted envelopes before the DAV response/dispatch."""
        fresh, _, manager, _ = self._read()
        control = snapshot.control
        require(state in ("queued", "needs-confirmation") and control.uid == self.header.control_uid and
                fresh.control.meta["epoch"] == control.meta["epoch"] and
                fresh.control.body["sourceKey"] == control.body["sourceKey"], "binding_changed")
        common = {k: control.meta[k] for k in ("v", "connectionId", "epoch")}
        op = manager.create({}, b"")
        placeholder = None
        version = None
        event = None
        if action == "create":
            require(event_uid is None and isinstance(create_vevent, bytes), "invalid_create")
            placeholder = manager.create({}, b"")
            event_uid = placeholder.uid
            header = dict(common, externalKind="event", visibility="pending", providerVersion=None,
                          capabilities=dict.fromkeys(("read", "create", "update", "delete"), False))
            placeholder.content = record_bytes(self.header, ReplicaRecord(event_uid, "event", header, b""))
        else:
            require(event_uid in snapshot.records, "missing_event")
            event = snapshot.records[event_uid]
            require(event.kind == "event", "invalid_event")
            version = event.meta["providerVersion"]
        body = dict(common, action=action, eventUid=event_uid, baseProviderVersion=version,
                    componentKey=component_key, changes=changes, state=state, predecessorOpUid=predecessor)
        if action == "create":
            body["createVevent"] = base64.b64encode(create_vevent).decode("ascii")
        record = ReplicaRecord(op.uid, "operation", dict(common, externalKind="operation"), body)
        op.content = record_bytes(self.header, record)
        self._editable(snapshot, body, event)
        payload = msgpack.packb([self.uid, manager.cache_save(op),
                                 manager.cache_save(placeholder) if placeholder else None], use_bin_type=True)
        return PreparedOperation(event_uid, op.uid, payload)

    def submit_operation(self, payload):
        """Replay the same SDK IDs. A durable, already-acknowledged proposal is also success."""
        return self._submit(payload)

    def _submit(self, payload, *, discard=None):
        snap, collection, manager, items = self._read()
        collection_uid, cached, placeholder = msgpack.unpackb(payload, raw=False)
        require(collection_uid == self.uid, "binding_changed")
        op = manager.cache_load(cached)
        record = read_replica_record(self.header, op)
        require(record and record.kind == "operation" and record.body["state"] in ("queued", "needs-confirmation"),
                "invalid_proposal")
        body = record.body
        event_uid = body["eventUid"]
        require(record.meta["epoch"] == snap.control.meta["epoch"], "binding_changed")
        existing = snap.records.get(op.uid)
        if existing:
            require(existing.kind == "operation" and existing.meta == record.meta and
                    _proposal(existing) == _proposal(record), "operation_collision")
            return op.uid
        event = snap.records.get(event_uid)
        self._editable(snap, body, event)
        writes = [op]
        deps = [collection.item, items[snap.control.uid]]
        if body["action"] == "create":
            require(placeholder and event_uid not in items, "event_collision")
            item = manager.cache_load(placeholder)
            pending = read_replica_record(self.header, item)
            require(pending and pending.uid == event_uid and pending.kind == "event" and
                    pending.meta["epoch"] == record.meta["epoch"] and pending.meta["visibility"] == "pending",
                    "invalid_placeholder")
            writes.append(item)
        else:
            require(placeholder is None, "invalid_placeholder")
            deps.append(items[event_uid])
        if body["predecessorOpUid"]:
            predecessor = snap.records.get(body["predecessorOpUid"])
            require(predecessor and predecessor.kind == "operation" and predecessor.body["eventUid"] == event_uid
                    and predecessor.meta["epoch"] == record.meta["epoch"], "invalid_predecessor")
            deps.append(items[predecessor.uid])
        if discard:
            original, revision = discard
            require(snap.revisions.get(original.uid) == revision, "stale_revision")
            old = items[original.uid]
            old.content = record_bytes(self.header, replace(original, body=dict(original.body, state="discarded")))
            writes.append(old)
        require(self.current() is True, "session_changed")
        manager.transaction(writes, deps)
        return record.uid


def _proposal(record):
    return {k: v for k, v in record.body.items() if k not in ("state", "resultProviderVersion", "appliedAt")}
