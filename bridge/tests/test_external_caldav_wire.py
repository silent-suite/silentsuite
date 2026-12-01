import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from etebase import Collection, Item

from silentsuite_bridge.external_caldav_wire import (
    decode_replica_header,
    decode_replica_record,
    is_listed_event,
    operation_wire_block,
    read_replica_header,
    read_replica_record,
)


CORPUS = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "external-caldav"
VECTORS = json.loads((CORPUS / "wire-v1.json").read_text(encoding="utf-8"))
COLLECTION = VECTORS["collection"]
ALL_CAPABILITIES = dict.fromkeys(("read", "create", "update", "delete"), True)


def _body_bytes(body):
    if "text" in body:
        return body["text"].encode("utf-8")
    if "hex" in body:
        return bytes.fromhex(body["hex"])
    if "repeat" in body:
        return bytes([body["repeat"]["byte"]]) * body["repeat"]["count"]
    raw = (CORPUS / body["fixture"]).read_bytes()
    assert hashlib.sha256(raw).hexdigest() == body["sha256"]
    return raw


def _frame(vector, body):
    meta_bytes = bytes.fromhex(vector["metaHex"])
    length = vector.get("headerLength", len(meta_bytes))
    return length.to_bytes(4, "big") + meta_bytes + body


def test_collection_wire():
    inner = SimpleNamespace(
        get_collection_type=lambda: COLLECTION["type"],
        get_content=lambda: list(COLLECTION["text"].encode("utf-8")),
        is_deleted=lambda: False,
    )
    collection = Collection(inner)
    replica = read_replica_header(collection)
    assert replica.connection_id == COLLECTION["decoded"]["connectionId"]
    assert replica.control_uid == COLLECTION["decoded"]["controlUid"]

    for invalid in VECTORS["invalidCollections"]:
        assert decode_replica_header(invalid["type"], invalid["text"].encode("utf-8")) is None

    inner.is_deleted = lambda: True
    assert read_replica_header(collection) is None


@pytest.mark.parametrize("vector", VECTORS["records"], ids=lambda vector: vector["name"])
def test_shared_record_vector(vector):
    replica = decode_replica_header(COLLECTION["type"], COLLECTION["text"].encode("utf-8"))
    body = _body_bytes(vector["body"])
    frame = _frame(vector, body)
    item = Item(SimpleNamespace(
        get_uid=lambda: vector["uid"],
        get_content=lambda: list(frame),
        is_deleted=lambda: False,
    ))
    record = read_replica_record(replica, item)
    assert record == decode_replica_record(replica, vector["uid"], frame)
    assert (record.kind if record else None) == vector["kind"]
    epoch = vector.get("controlEpoch", 1)
    assert is_listed_event(record, epoch) == vector["eventList"]
    if record is None:
        return
    assert record.meta == vector["meta"]
    assert record.body == (body if record.kind == "event" else json.loads(body))
    if record.kind == "operation":
        version = vector.get("currentVersion", record.body["baseProviderVersion"])
        expected = vector.get("result", None if record.body["state"] == "queued" else "not-queued")
        assert operation_wire_block(record, epoch, version, vector.get("capabilities", ALL_CAPABILITIES)) == expected
