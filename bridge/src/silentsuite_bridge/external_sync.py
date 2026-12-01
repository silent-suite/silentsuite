"""Synchronize one owner-private CalDAV replica under the host journal's exclusive lock."""

import base64
from collections import Counter
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from heapq import heapify, heappop, heappush
from uuid import uuid4

import msgpack

from . import external_ical as ical
from .external_caldav_wire import ReplicaRecord, _calendar_envelope, operation_wire_block
from .external_caldav_write import source_key
from .external_provider import ProviderError

_ITEM_ERRORS = {"missing", "unsupported", "denied", "precondition"}


class SyncPaused(RuntimeError):
    """Fixed diagnostic codes suitable for the local status display."""


@dataclass(frozen=True, repr=False)
class ReplicaSnapshot:
    """Complete, authenticated owner-private SDK inventory, including dependency revisions."""

    control: ReplicaRecord
    revisions: dict[str, str]
    records: dict[str, ReplicaRecord]


@dataclass
class SyncResult:
    pending: int = 0
    held: int = 0
    changed: int = 0


@dataclass(repr=False)
class _Row:
    uid: str
    href: str
    base: dict | None = None  # last mutually acknowledged provider representation
    revision: str | None = None
    prepared: bytes | None = None  # stable SDK item identity for a first import
    attempt: dict | None = None  # persisted BEFORE the only permitted dispatch
    publish: dict | None = None  # exact event and optional acknowledgement to install


def _now():
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _pack(value):
    return msgpack.packb(value, use_bin_type=True)


def _unpack(value):
    return msgpack.unpackb(value, raw=False)


def _intersect(*rights):
    return {k: all(r.get(k) is True for r in rights) for k in ("read", "create", "update", "delete")}


def _identity(body):
    """Read the direct VEVENT UIDs, including those of non-editable meetings."""
    stack = []
    uid = None
    identities = set()
    for span in ical._logical_lines(body):
        line = ical._read_line(*span)
        if line.name == "BEGIN":
            stack.append(line.value.upper())
            if stack == ["VCALENDAR", "VEVENT"]:
                uid = None
        elif line.name == "END":
            if stack == ["VCALENDAR", "VEVENT"]:
                if not uid:
                    return None
                identities.add(uid)
            stack.pop()  # _calendar_envelope has checked the nesting
        elif stack == ["VCALENDAR", "VEVENT"] and line.name == "UID":
            if uid is not None:
                return None
            uid = ical._text(line.value)
    return identities.pop() if len(identities) == 1 else None


def _postcondition(expected, actual):
    if expected == actual:
        return True
    # Compare in BOTH directions. The DAV edit classifier allows editors to omit
    # X-properties, so a one-way check would acknowledge a lossy normalization.
    try:
        return (ical.derive_dav_update(expected, actual) is None
                and ical.derive_dav_update(actual, expected) is None)
    except ical.CalendarEditError:
        return False


def _ordered_operations(operations):
    """Order ready operations by UID. Cycles must receive conflict dispositions."""
    children = {}
    ready = []
    for uid, op in operations.items():
        parent = op.body["predecessorOpUid"]
        if parent in operations:
            children.setdefault(parent, []).append(uid)
        else:
            ready.append(uid)
    heapify(ready)
    visited = set()
    while ready:
        uid = heappop(ready)
        visited.add(uid)
        yield uid, False
        for child in children.get(uid, ()):
            heappush(ready, child)
    for uid in sorted(operations.keys() - visited):
        yield uid, True


def _value(value):
    return ical.TemporalValue(**value) if isinstance(value, dict) else value


def _request_body(operation, original):
    action = operation["action"]
    key = operation["componentKey"]
    if action == "create":
        component = base64.b64decode(operation["createVevent"], validate=True)
        body = (b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//CalDAV//EN\r\n"
                + component.rstrip(b"\r\n") + b"\r\nEND:VCALENDAR\r\n")
        if not ical.is_editable_resource(body) or _identity(body) != key["uid"]:
            raise ical.CalendarEditError("unsupported_create")
        return body

    if not ical.is_editable_resource(original) or _identity(original) != key["uid"]:
        raise ical.CalendarEditError("unsupported_resource")
    if action == "delete":
        if key["recurrenceId"] is not None:
            raise ical.CalendarEditError("unsupported_occurrence_delete")
        return None
    component = ical.ComponentKey(key["uid"], _value(key["recurrenceId"]))
    changes = tuple(ical.FieldChange(c["field"], _value(c["before"]), _value(c["after"]))
                    for c in operation["changes"])
    return ical.apply_update(original, ical.EventUpdate(component, changes))


class ExternalSync:
    """One cycle at a time. The caller retains the same exclusive lock through disconnect."""

    def __init__(self, provider, replica, journal, *, connection_id, epoch, host_id):
        self.provider = provider
        self.replica = replica
        self.journal = journal
        self.binding = (connection_id, epoch, host_id)
        self.rows = {}
        self.result = SyncResult()

    @staticmethod
    def initialize(journal, *, connection_id, epoch, host_id):
        """Enroll a freshly created journal. Never call this as recovery on open."""
        if journal.get("sync", "binding") is not None or journal.enumerate("resources"):
            raise SyncPaused("already_enrolled")
        journal.put("sync", "binding", _pack([connection_id, epoch, host_id]))

    def _open(self):
        if self.journal.get("sync", "binding") != _pack(self.binding):
            raise SyncPaused("journal_binding")
        self.rows = {uid: _Row(**_unpack(raw)) for uid, raw in self.journal.enumerate("resources")}
        if any(uid != row.uid for uid, row in self.rows.items()):
            raise SyncPaused("journal_binding")
        self.result = SyncResult()

    def _snapshot(self, *, draining=False):
        snap = self.replica.snapshot()
        control = snap.control
        body = control.body
        if (control.kind != "control" or not snap.revisions.get(control.uid)
                or (body["connectionId"], body["epoch"], body["ownerHostId"]) != self.binding
                or body["state"] not in (("active", "paused") if draining else ("active",))
                or body["capabilities"]["read"] is not True):
            raise SyncPaused("owner_or_access_changed")
        return snap

    def _discover(self, snap):
        info = self.provider.discover()
        if (info.capabilities["read"] is not True
                or source_key(info.url, info.principal) != snap.control.body["sourceKey"]):
            raise SyncPaused("provider_binding")
        return info

    def _save(self, row):
        self.journal.put("resources", row.uid, _pack(asdict(row)))
        self.rows[row.uid] = row

    def _event(self, uid, version):
        connection, epoch, _ = self.binding
        meta = {"v": 1, "externalKind": "event", "connectionId": connection, "epoch": epoch,
                "visibility": version["visibility"], "providerVersion": version["version"],
                "capabilities": version["caps"]}
        return ReplicaRecord(uid, "event", meta, version["body"])

    def _publish(self, row, snap):
        """Recover the same immutable proposal across SDK commit/receipt loss."""
        stage = row.publish
        event = self._event(row.uid, stage["next"])
        changes = {row.uid: event}
        op_uid = stage.get("op")
        if op_uid:
            proposal = stage["proposal"]
            ack = dict(proposal["body"], state=stage["state"])
            if stage["state"] == "applied":
                ack.update(resultProviderVersion=event.meta["providerVersion"], appliedAt=stage["at"])
            changes[op_uid] = ReplicaRecord(op_uid, "operation", proposal["meta"], ack)

        if not all(snap.records.get(uid) == rec for uid, rec in changes.items()):
            if any(snap.revisions.get(uid) != rev for uid, rev in stage["expected"].items()):
                self.result.held += 1
                return False
            expected = {**stage["expected"], snap.control.uid: snap.revisions[snap.control.uid]}
            self.replica.commit(expected, changes, prepared=row.prepared)
            snap = self._snapshot(draining=True)
            if not all(snap.records.get(uid) == rec for uid, rec in changes.items()):
                self.result.held += 1
                return False

        with self.journal.transaction():
            if row.base and row.base["version"] != stage["next"]["version"]:
                # An offline proposal can still reference this confirmed original.
                self.journal.put("originals", row.base["version"], _pack(row.base))
            row.base = stage["next"]
            row.revision = snap.revisions[row.uid]
            row.attempt = row.publish = row.prepared = None
            self._save(row)
        self.result.changed += 1
        return True

    def _stage(self, row, version, expected, snap, op=None, state="applied"):
        row.publish = {"next": version, "expected": expected}
        if op:
            row.publish.update(op=op.uid, state=state, at=_now(), proposal={"meta": op.meta, "body": op.body})
        self._save(row)
        return self._publish(row, snap)

    def _read_version(self, resource, snap, info):
        body = resource.body
        if not body or len(body) > 1024 * 1024:
            raise ProviderError("unsupported")
        try:
            _calendar_envelope(body)
            identity = _identity(body)
        except ValueError:
            raise ProviderError("unsupported") from None
        caps = _intersect(snap.control.body["capabilities"], info.capabilities, resource.capabilities)
        if not caps["read"]:
            raise ProviderError("denied")
        if not resource.etag or not identity or not ical.is_editable_resource(body):
            caps.update(update=False, delete=False)
        return {"body": body, "etag": resource.etag, "identity": identity, "caps": caps,
                "visibility": "live"}

    def _pull(self, href, row, snap, info):
        resource = self.provider.read(href)
        version = self._read_version(resource, snap, info)
        if row is None:
            uid, prepared = self.replica.prepare_event()
            if uid in snap.revisions or uid in self.rows:
                raise SyncPaused("prepared_uid_collision")
            row = _Row(uid, href, prepared=prepared)
        elif row.base:
            if (row.revision != snap.revisions.get(row.uid)
                    or snap.records.get(row.uid) != self._event(row.uid, row.base)):
                self.result.held += 1
                return False
            if row.base["identity"] != version["identity"] or row.base["visibility"] == "deleted":
                # A href may be recycled. Never bind its new occupant to the old SDK UID.
                self.journal.put("divergent", row.uid, _pack(version))
                self.result.held += 1
                return False
            if all(row.base[k] == v for k, v in version.items()):
                return True
        version["version"] = str(uuid4())
        if row.base and all(row.base[k] == version[k] for k in ("body", "etag", "visibility")):
            version["version"] = row.base["version"]  # ACL-only refresh
        return self._stage(row, version, {row.uid: row.revision}, snap)

    def _remove(self, row, snap):
        if (not row.base or row.base["visibility"] != "live" or row.revision != snap.revisions.get(row.uid)
                or snap.records.get(row.uid) != self._event(row.uid, row.base)):
            return False
        if not self.provider.confirm_absent(row.href):
            return False
        version = dict(row.base, visibility="deleted", version=str(uuid4()))
        return self._stage(row, version, {row.uid: row.revision}, snap)

    def _reconcile(self, row, snap, info):
        if row.publish:
            return self._publish(row, snap)
        attempt = row.attempt
        op = snap.records.get(attempt["op"])
        refused = attempt.get("refused")
        if refused and op and op.kind == "operation" and op.body == dict(attempt["proposal"], state=refused):
            self._clear_refusal(row)
            return True
        # A definitive refusal cannot acknowledge a pre-existing identical create.
        try:
            resource = self.provider.read(row.href)
        except ProviderError as error:
            if error.code != "missing" and not (refused and error.code in _ITEM_ERRORS):
                raise
            resource = None
        if (not op or any(snap.revisions.get(k) != v for k, v in attempt["expected"].items())
                or op.kind != "operation" or op.body["state"] != "queued"):
            if resource:
                self.journal.put("divergent", row.uid, _pack(self._read_version(resource, snap, info)))
            self.result.held += 1
            return False
        if refused:
            self._disposition(op, refused, snap, attempt["expected"])
            self._clear_refusal(row)
            return True

        if op.body["action"] == "delete":
            # A 404 alone could hide a resource. Require success or an explicit
            # tombstone since the recorded cursor as well as independent absence.
            proof = attempt.get("accepted")
            if resource is None and not proof and attempt.get("cursor"):
                delta = self.provider.inventory(attempt["cursor"])
                proof = not delta.full and row.href in delta.deleted
            if resource is not None or not proof or not self.provider.confirm_absent(row.href):
                self.result.held += 1
                return False
            version = dict(row.base, visibility="deleted")
        else:
            if resource is None:
                self.result.held += 1
                return False
            version = self._read_version(resource, snap, info)
            if (not version["etag"] or version["identity"] != op.body["componentKey"]["uid"]
                    or not _postcondition(attempt["body"], version["body"])):
                self.journal.put("divergent", row.uid, _pack(version))
                if (attempt.get("accepted") and version["etag"]
                        and version["identity"] == op.body["componentKey"]["uid"]):
                    version["version"] = str(uuid4())
                    return self._stage(row, version, attempt["expected"], snap, op, "conflict")
                self.result.held += 1
                return False

        version["version"] = attempt["result"]
        return self._stage(row, version, attempt["expected"], snap, op)

    def _clear_refusal(self, row):
        if row.base is None:
            self.journal.delete("resources", row.uid)
            self.rows.pop(row.uid)
        else:
            row.attempt = None
            self._save(row)

    def _disposition(self, op, state, snap, expected):
        self.replica.commit({**expected, snap.control.uid: snap.revisions[snap.control.uid]},
                            {op.uid: replace(op, body=dict(op.body, state=state))})
        self.result.changed += 1

    def _dispatch(self, row, op, event, snap, info, identities, unknown):
        body = op.body
        action = body["action"]
        uid = event.uid
        caps = _intersect(snap.control.body["capabilities"], info.capabilities)
        if action != "create":
            caps = _intersect(caps, event.meta["capabilities"])
        block = operation_wire_block(op, self.binding[1], event.meta["providerVersion"], caps)
        expected = {op.uid: snap.revisions[op.uid], uid: snap.revisions[uid]}
        predecessor = body["predecessorOpUid"]
        if predecessor:
            expected[predecessor] = snap.revisions[predecessor]
        identity = body["componentKey"]["uid"]
        if not block and action == "create":
            if row or event.meta["visibility"] != "pending" or identities[identity]:
                block = "conflict"
            elif unknown:
                self.result.held += 1
                return
        elif not block:
            if (not row or not row.base or row.revision != expected[uid] or self._event(uid, row.base) != event
                    or row.base["visibility"] != "live" or identities[identity] != 1):
                block = "conflict"
        if not block:
            try:
                payload = _request_body(body, event.body)
            except ical.CalendarEditError as error:
                block = "conflict" if error.args == ("stale_field",) else "unsupported"
        if block:
            self._disposition(op, block, snap, expected)
            return

        if action == "create":
            href = self.provider.new_href()
            if any(r.href == href for r in self.rows.values()) or not self.provider.confirm_absent(href):
                self._disposition(op, "conflict", snap, expected)
                return
            row = _Row(uid, href)
        else:
            current = self.provider.read(row.href)
            if (not current.etag or row.base["etag"] != current.etag or row.base["body"] != current.body):
                self._disposition(op, "conflict", snap, expected)
                return
            if not _intersect(caps, current.capabilities)[action]:
                self._disposition(op, "denied", snap, expected)
                return

        # No process restart calls a provider mutation from an existing attempt.
        cursor = self.journal.get("sync", "cursor")
        attempt = {"op": op.uid, "expected": expected, "body": payload, "result": str(uuid4()),
                   "proposal": body, "cursor": _unpack(cursor) if cursor else None}
        control_revision = snap.revisions[snap.control.uid]

        def authorize():
            self.journal.password()  # A locked/disabled host credential store stops dispatch.
            fresh = self._snapshot()
            if (row.attempt or fresh.revisions[fresh.control.uid] != control_revision
                    or any(fresh.revisions.get(k) != v for k, v in expected.items())):
                return False
            if predecessor and any(r.kind == "operation" and r.uid != op.uid and r.meta["epoch"] == self.binding[1]
                                   and r.body["predecessorOpUid"] == predecessor and r.body["state"] != "discarded"
                                   for r in fresh.records.values()):
                return False
            row.attempt = attempt
            self._save(row)
            return True

        try:
            if action == "create":
                self.provider.create(row.href, payload, authorize=authorize)
            elif action == "update":
                self.provider.update(row.href, payload, row.base["etag"], authorize=authorize)
            else:
                self.provider.delete(row.href, row.base["etag"], authorize=authorize)
        except ProviderError as error:
            disposition = {"precondition": "conflict", "denied": "denied", "unsupported": "unsupported"}.get(error.code)
            if disposition is None:
                raise
            if row.attempt is None:
                self._disposition(op, disposition, snap, expected)
                return
            row.attempt["refused"] = disposition
        else:
            if row.attempt is None:
                raise SyncPaused("missing_dispatch_guard")
            row.attempt["accepted"] = True
        self._save(row)
        self._reconcile(row, self._snapshot(), info)

    def _identities(self):
        return Counter(r.base["identity"] for r in self.rows.values() if r.base and r.base["visibility"] == "live")

    def _recover(self, snap, info):
        for row in list(self.rows.values()):
            if row.publish or row.attempt:
                try:
                    self._reconcile(row, snap, info)
                except ProviderError as error:
                    if error.code not in _ITEM_ERRORS:
                        raise
                    self.result.held += 1

    def drain(self):
        """Read back dispatched writes. A False result keeps the host credential and journal intact."""
        self._open()
        snap = self._snapshot(draining=True)
        if any(r.attempt or r.publish for r in self.rows.values()):
            self._recover(snap, self._discover(snap))
        return not any(r.attempt or r.publish for r in self.rows.values())

    def cycle(self):
        self._open()
        snap = self._snapshot()
        info = self._discover(snap)
        self._recover(snap, info)
        snap = self._snapshot()
        control = snap.control
        caps = _intersect(control.body["capabilities"], info.capabilities)
        if caps != control.body["capabilities"]:
            # A collection privilege change need not appear in the resource delta.
            self.journal.delete("sync", "cursor")
            self.replica.commit({control.uid: snap.revisions[control.uid]},
                                {control.uid: replace(control, body=dict(control.body, capabilities=caps))})
            snap = self._snapshot()
            self.result.changed += 1
        # A missing ledger must never bootstrap a second copy of existing live events.
        if any(r.kind == "event" and r.meta["epoch"] == self.binding[1]
               and r.meta["visibility"] != "pending" and r.uid not in self.rows for r in snap.records.values()):
            raise SyncPaused("unmapped_replica")
        cursor = self.journal.get("sync", "cursor")
        inventory = self.provider.inventory(_unpack(cursor) if cursor else None)
        by_href = {r.href: r for r in self.rows.values()}
        if len(by_href) != len(self.rows):
            raise SyncPaused("ambiguous_mapping")
        held = set()
        for href in sorted(inventory.members):
            row = by_href.get(href)
            if row and (row.attempt or row.publish):
                held.add(href)
                continue
            try:
                if self._pull(href, row, snap, info):
                    if row and self.journal.get("absent", row.uid):
                        self.journal.delete("absent", row.uid)
                    continue
            except ProviderError as error:
                if error.code not in _ITEM_ERRORS:
                    raise
            held.add(href)

        removed = set(inventory.deleted)
        if inventory.full:
            omitted = {href for href, row in by_href.items() if row.base and row.base["visibility"] == "live"
                       and href not in inventory.members and href not in removed}
            # A principal's view can shrink suddenly. Do not tombstone a batch
            # of missing members, even when individual GETs start returning 404.
            if len(omitted) > 1 or held:
                held.update(omitted)
            elif omitted:
                href = next(iter(omitted))
                row = by_href[href]
                if self.journal.get("absent", row.uid) == _pack(row.revision):
                    removed.add(href)
                else:
                    if self.provider.confirm_absent(href):
                        self.journal.put("absent", row.uid, _pack(row.revision))
                    held.add(href)
        probes = 0
        for href in sorted(removed):
            row = by_href.get(href)
            if not row or (row.base and row.base["visibility"] == "deleted" and not row.attempt):
                continue
            if row.attempt or row.publish or probes >= 16:
                held.add(href)
                continue
            probes += 1
            if not self._remove(row, snap):
                held.add(href)

        if not held and cursor != _pack(inventory.token):
            self.journal.put("sync", "cursor", _pack(inventory.token))
        self.result.held += len(held)
        identities = self._identities()
        unknown = bool(held or None in identities or any(r.attempt or r.publish for r in self.rows.values()))
        snap = self._snapshot()
        operations = {uid: op for uid, op in snap.records.items()
                      if op.kind == "operation" and op.meta["epoch"] == self.binding[1]}
        siblings = Counter(op.body["predecessorOpUid"] for op in operations.values()
                           if op.body["state"] != "discarded" and op.body["predecessorOpUid"])
        for uid, cycle in _ordered_operations(operations):
            op = operations[uid]
            if op.body["state"] != "queued":
                continue
            # Another operation on this event may already have completed this cycle.
            snap = self._snapshot()
            if snap.records.get(uid) != op:
                continue
            event = snap.records.get(op.body["eventUid"])
            if not event or event.kind != "event" or event.meta["epoch"] != self.binding[1]:
                self.result.held += 1
                continue
            row = self.rows.get(event.uid)
            if row and (row.publish or row.attempt or row.href in held):
                self.result.held += 1
                continue
            predecessor = op.body["predecessorOpUid"]
            if predecessor:
                prev = snap.records.get(predecessor)
                if (cycle or siblings[predecessor] != 1 or not prev or prev.kind != "operation"
                        or prev.meta["epoch"] != self.binding[1] or prev.body["eventUid"] != event.uid
                        or prev.body.get("resultProviderVersion") != op.body["baseProviderVersion"]):
                    expected = {key: snap.revisions[key] for key in (uid, event.uid)}
                    self._disposition(op, "conflict", snap, expected)
                    continue
            try:
                self._dispatch(row, op, event, snap, info, identities, unknown)
            except ProviderError as error:
                if error.code not in _ITEM_ERRORS:
                    raise
                self.result.held += 1
            # Even an uncertain create reserves its UID. Recompute for later ops.
            identities = self._identities()
            unknown |= any(r.attempt for r in self.rows.values())

        snap = self._snapshot()
        self.result.pending = sum(
            r.kind == "operation" and r.meta["epoch"] == self.binding[1]
            and r.body["state"] in ("queued", "needs-confirmation") for r in snap.records.values()
        )
        if (not held and not self.result.held and
                (self.result.changed or snap.control.body["lastConfirmedExchange"] is None)):
            control = snap.control
            self.replica.commit({control.uid: snap.revisions[control.uid]},
                                {control.uid: replace(control, body=dict(control.body, lastConfirmedExchange=_now()))})
        return self.result
