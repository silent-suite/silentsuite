"""Write the frozen encrypted external-calendar format and validate the resulting bytes."""

import hashlib
import json

import msgpack

from .external_caldav_wire import COLLECTION_TYPE, decode_replica_header, decode_replica_record


def source_key(url, principal):
    digest = hashlib.sha256()
    for part in (url, principal):
        value = part.encode("utf-8")
        digest.update(len(value).to_bytes(4, "big"))
        digest.update(value)
    return digest.hexdigest()


def json_bytes(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def header_bytes(header):
    raw = json_bytes({"v": 1, "connectionId": header.connection_id, "controlUid": header.control_uid})
    if decode_replica_header(COLLECTION_TYPE, raw) != header:
        raise ValueError("Invalid replica header")
    return raw


def record_bytes(header, record):
    meta = msgpack.packb(record.meta, use_bin_type=True)
    body = record.body if record.kind == "event" else json_bytes(record.body)
    raw = len(meta).to_bytes(4, "big") + meta + body
    if decode_replica_record(header, record.uid, raw) != record:
        raise ValueError("Invalid replica record")
    return raw
