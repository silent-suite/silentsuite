"""Validate the decrypted external VEVENT replica format before using its contents."""

import base64
import datetime
import json
import re
from dataclasses import dataclass
from typing import Dict, Optional, Union

import msgpack


COLLECTION_TYPE = "silentsuite.external.vevent.v1"
_MAX_HEADER = 2048
_MAX_OPERATION = 96 * 1024
_MAX_CREATE = 64 * 1024
_MAX_RESOURCE = 1024 * 1024
_MAX_DEPTH = 8
_MAX_ENTRIES = 16
_CAPABILITIES = ("read", "create", "update", "delete")
_UID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_MARKER = re.compile(r"(BEGIN|END):([A-Z0-9-]+)", re.IGNORECASE | re.ASCII)


@dataclass(frozen=True)
class ReplicaHeader:
    connection_id: str
    control_uid: str


@dataclass(frozen=True)
class ReplicaRecord:
    uid: str
    kind: str
    meta: Dict
    body: Union[Dict, bytes]


def _require(condition):
    if not condition:
        raise ValueError("Invalid external calendar wire data")


def _fields(data, *keys):
    _require(isinstance(data, dict) and data.keys() == set(keys))


def _map(pairs):
    _require(len(pairs) <= _MAX_ENTRIES)
    result = {}
    for key, value in pairs:
        _require(isinstance(key, str) and key not in result)
        result[key] = value
    return result


def _unsupported_number(_):
    _require(False)


def _json(raw):
    source = raw.decode("utf-8")
    # Cap nesting before the standard JSON decoder descends into containers.
    in_string = False
    escaped_at = -1
    depth = 0
    for marker in re.finditer(r'["\\\[\]{}]', source):
        index = marker.start()
        char = marker[0]
        if index == escaped_at:
            continue
        if char == '"':
            in_string = not in_string
        elif in_string:
            if char == "\\":
                escaped_at = index + 1
        else:
            depth += 1 if char in "[{" else -1
            _require(0 <= depth <= _MAX_DEPTH + 1)

    return json.loads(source, object_pairs_hook=_map, parse_constant=_unsupported_number,
                      parse_float=_unsupported_number)


def _matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def _text(value, size, multiline=False):
    forbidden = r"[\x00-\x08\x0b-\x1f\x7f]" if multiline else r"[\x00-\x1f\x7f]"
    return isinstance(value, str) and not re.search(forbidden, value) and len(value.encode("utf-8")) <= size


def _capabilities(data):
    _fields(data, *_CAPABILITIES)
    _require(all(type(data[key]) is bool for key in _CAPABILITIES))


def _calendar_date(value):
    datetime.date(int(value[:4]), int(value[4:6]), int(value[6:8]))


def _calendar_time(value, max_seconds):
    _require(int(value[:2]) <= 23 and int(value[2:4]) <= 59 and int(value[4:6]) <= max_seconds)


def _timestamp(value):
    _require(_matches(value, r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z"))
    _calendar_date(value[:10].replace("-", ""))
    _calendar_time(value[11:19].replace(":", ""), 59)


def _temporal(data):
    _require(isinstance(data, dict))
    form = data.get("form")
    _require(form in ("date", "utc", "floating", "tzid"))
    if form == "tzid":
        _fields(data, "form", "value", "tzid")
        _require(_text(data["tzid"], 256) and data["tzid"])
    else:
        _fields(data, "form", "value")
    pattern = {"date": r"[0-9]{8}", "utc": r"[0-9]{8}T[0-9]{6}Z"}.get(form, r"[0-9]{8}T[0-9]{6}")
    value = data["value"]
    _require(_matches(value, pattern))
    _calendar_date(value)
    if form != "date":
        _calendar_time(value[9:], 60)


def _generation(data, connection_id):
    _require(type(data["v"]) is int and data["v"] == 1 and data["connectionId"] == connection_id)
    _require(type(data["epoch"]) is int and 0 < data["epoch"] <= 0x7fff_ffff)


def _calendar_envelope(raw, create_uid=None):
    """Check component framing and leave content interpretation to the fidelity parser."""
    root = "VCALENDAR" if create_uid is None else "VEVENT"
    # A fold can split a UTF-8 character, so remove folds before decoding.
    unfolded = re.sub(rb"\r?\n[ \t]", b"", raw)
    lines = unfolded.decode("utf-8").replace("\r\n", "\n").split("\n")
    if lines[-1] == "":
        lines.pop()
    stack = []
    events = 0
    completed = False
    create_fields = set()
    for line in lines:
        _require(not completed and line and not re.search(r"[\x00-\x08\x0a-\x1f\x7f]", line))
        marker = _MARKER.fullmatch(line)
        if marker is None:
            _require(stack and ":" in line and not re.match(r"(?:BEGIN|END)[:;]", line, re.I | re.ASCII))
            if create_uid is not None and len(stack) == 1:
                name = re.split(r"[;:]", line, maxsplit=1)[0].upper()
                _require(name != "RECURRENCE-ID")
                if name in ("UID", "DTSTART", "DTSTAMP"):
                    _require(name not in create_fields and not line.endswith(":"))
                    if name == "UID":
                        _require(line[3] == ":" and line[4:] == create_uid)
                    create_fields.add(name)
            continue

        direction, component = (value.upper() for value in marker.groups())
        if direction == "BEGIN":
            _require(len(stack) < _MAX_DEPTH)
            if not stack:
                _require(component == root)
            elif len(stack) == 1 and root == "VCALENDAR":
                _require(component in ("VEVENT", "VTIMEZONE"))
                events += component == "VEVENT"
            else:
                _require(component not in ("VEVENT", "VCALENDAR", "VTIMEZONE", "VTODO", "VJOURNAL", "VFREEBUSY"))
            stack.append(component)
        else:
            _require(stack and stack.pop() == component)
            completed = not stack
    _require(completed and (events > 0 if create_uid is None else len(create_fields) == 3))


def _control(data):
    _fields(data, "v", "connectionId", "epoch", "ownerHostId", "state",
            "capabilities", "lastConfirmedExchange", "sourceKey")
    _require(_matches(data["ownerHostId"], _UUID) and _matches(data["sourceKey"], r"[0-9a-f]{64}"))
    _require(data["state"] in ("initializing", "active", "paused", "disconnected"))
    if data["lastConfirmedExchange"] is not None:
        _timestamp(data["lastConfirmedExchange"])
    _capabilities(data["capabilities"])


def _operation(data, uid, control_uid):
    action = data.get("action")
    state = data.get("state")
    _require(action in ("create", "update", "delete"))
    _require(state in ("queued", "needs-confirmation", "applied", "conflict", "denied", "unsupported", "discarded"))
    keys = ["v", "connectionId", "epoch", "eventUid", "baseProviderVersion", "predecessorOpUid",
            "action", "componentKey", "changes", "state"]
    if action == "create":
        keys.append("createVevent")
    if state == "applied":
        keys.extend(("resultProviderVersion", "appliedAt"))
    _fields(data, *keys)
    event_uid, base_version, predecessor = (data[key] for key in
                                            ("eventUid", "baseProviderVersion", "predecessorOpUid"))
    _require(_matches(event_uid, _UID) and event_uid not in (uid, control_uid))
    _require(base_version is None if action == "create" else _matches(base_version, _UUID))
    _require(predecessor is None or (_matches(predecessor, _UID) and
             predecessor not in (uid, control_uid, event_uid) and action != "create"))

    key = data["componentKey"]
    _fields(key, "uid", "recurrenceId")
    _require(_text(key["uid"], 1024) and key["uid"])
    if key["recurrenceId"] is not None:
        _temporal(key["recurrenceId"])

    changes = data["changes"]
    _require(isinstance(changes, list) and (1 <= len(changes) <= 5 if action == "update" else not changes))
    seen = set()
    for change in changes:
        _fields(change, "field", "before", "after")
        field = change["field"]
        _require(field in ("SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND") and field not in seen)
        seen.add(field)
        for value in (change["before"], change["after"]):
            if field in ("DTSTART", "DTEND"):
                if field == "DTSTART" or value is not None:
                    _temporal(value)
            else:
                _require(value is None or _text(value, 4096, multiline=True))
        _require(change["before"] != change["after"])

    if action == "create":
        encoded = data["createVevent"]
        _require(key["recurrenceId"] is None and isinstance(encoded, str) and
                 0 < len(encoded) <= 4 * ((_MAX_CREATE + 2) // 3))
        decoded = base64.b64decode(encoded, validate=True)
        _require(len(decoded) <= _MAX_CREATE and base64.b64encode(decoded).decode("ascii") == encoded)
        _calendar_envelope(decoded, key["uid"])

    if state == "applied":
        result_version = data["resultProviderVersion"]
        _require(_matches(result_version, _UUID) and result_version != base_version)
        _timestamp(data["appliedAt"])


def decode_replica_header(collection_type: str, raw: bytes) -> Optional[ReplicaHeader]:
    if collection_type != COLLECTION_TYPE or len(raw) > _MAX_HEADER:
        return None
    try:
        data = _json(raw)
        _fields(data, "v", "connectionId", "controlUid")
        _require(type(data["v"]) is int and data["v"] == 1 and
                 _matches(data["connectionId"], _UUID) and _matches(data["controlUid"], _UID))
        return ReplicaHeader(data["connectionId"], data["controlUid"])
    except (ValueError, TypeError):
        return None


def decode_replica_record(replica: ReplicaHeader, uid: str, raw: bytes) -> Optional[ReplicaRecord]:
    if not _matches(uid, _UID) or not 5 <= len(raw) <= 4 + _MAX_HEADER + _MAX_RESOURCE:
        return None
    try:
        header_len = int.from_bytes(raw[:4], "big")
        _require(0 < header_len <= min(_MAX_HEADER, len(raw) - 4))
        meta = msgpack.unpackb(raw[4:4 + header_len], object_pairs_hook=_map, max_map_len=_MAX_ENTRIES)
        _require(isinstance(meta, dict))
        kind = meta.get("externalKind")
        _require(kind in ("control", "event", "operation"))
        raw_body = raw[4 + header_len:]
        keys = ("v", "connectionId", "epoch", "externalKind")
        if kind == "event":
            _fields(meta, *keys, "visibility", "providerVersion", "capabilities")
            _generation(meta, replica.connection_id)
            _require(uid != replica.control_uid and len(raw_body) <= _MAX_RESOURCE)
            _capabilities(meta["capabilities"])
            _require(meta["visibility"] in ("live", "deleted", "pending"))
            if meta["visibility"] == "pending":
                _require(meta["providerVersion"] is None and not raw_body)
            else:
                _require(_matches(meta["providerVersion"], _UUID))
                _calendar_envelope(raw_body)
            return ReplicaRecord(uid, kind, meta, raw_body)

        _require((kind == "control") == (uid == replica.control_uid))
        _require(len(raw_body) <= (_MAX_HEADER if kind == "control" else _MAX_OPERATION))
        _fields(meta, *keys)
        _generation(meta, replica.connection_id)
        body = _json(raw_body)
        _require(isinstance(body, dict))
        _generation(body, replica.connection_id)
        _require(body["epoch"] == meta["epoch"])
        if kind == "control":
            _control(body)
        else:
            _operation(body, uid, replica.control_uid)
        return ReplicaRecord(uid, kind, meta, body)
    except (ValueError, TypeError, KeyError, msgpack.UnpackException):
        return None


def read_replica_header(collection) -> Optional[ReplicaHeader]:
    if collection.deleted or collection.collection_type != COLLECTION_TYPE:
        return None
    return decode_replica_header(COLLECTION_TYPE, collection.content)


def read_replica_record(replica: ReplicaHeader, item) -> Optional[ReplicaRecord]:
    if item.deleted:
        return None
    return decode_replica_record(replica, item.uid, item.content)


def is_listed_event(record: Optional[ReplicaRecord], current_epoch: int) -> bool:
    return (record is not None and record.kind == "event" and
            record.meta["epoch"] == current_epoch and record.meta["visibility"] == "live")


def operation_wire_block(record: ReplicaRecord, current_epoch: int, current_version: Optional[str],
                         effective_capabilities: Dict[str, bool]) -> Optional[str]:
    """A None result only means this wire-level precheck found no blocker."""
    if record.meta["epoch"] != current_epoch:
        return "paused"
    if record.body["state"] != "queued":
        return "not-queued"
    if effective_capabilities.get("read") is not True or effective_capabilities.get(record.body["action"]) is not True:
        return "denied"
    return None if record.body["baseProviderVersion"] == current_version else "conflict"
