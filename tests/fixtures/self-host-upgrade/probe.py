"""Write and read a synthetic Etebase collection over the normal sync API."""

import http.client
import sys

import msgpack
from nacl.signing import SigningKey


AUTH = "/api/v1/authentication"
COLLECTION = "/api/v1/collection"
USERNAME = "upgrade-fixture@example.invalid"
UID = "upgrade-fixture-collection"
CHUNK_UID = "upgrade-fixture-chunk"
CHUNK = b"synthetic server-volume sentinel"
META = b"synthetic postgres sentinel"
SIGNING_KEY = SigningKey(bytes(range(32)))


def request(method, path, status, data=None, token=None, decode=True):
    headers = {"Accept": "application/msgpack", "X-Forwarded-Proto": "https", "Host": "localhost"}
    if token:
        headers["Authorization"] = f"Token {token}"
    payload = None
    if data is not None:
        headers["Content-Type"] = "application/msgpack"
        payload = msgpack.packb(data, use_bin_type=True)
    connection = http.client.HTTPConnection("localhost", 3735, timeout=15)
    try:
        connection.request(method, path, payload, headers)
        response = connection.getresponse()
        body = response.read()
        expected = (status,) if isinstance(status, int) else status
        assert response.status in expected, (method, path.split("?")[0], response.status)
        return msgpack.unpackb(body, raw=False) if body and decode else None
    finally:
        connection.close()


def login():
    challenge = request("POST", f"{AUTH}/login_challenge/", 200, {"username": USERNAME})
    payload = msgpack.packb(
        {"username": USERNAME, "challenge": challenge["challenge"], "host": "localhost", "action": "login"},
        use_bin_type=True,
    )
    result = request(
        "POST", f"{AUTH}/login/", 200,
        {"response": payload, "signature": SIGNING_KEY.sign(payload).signature},
    )
    return result["token"]


if sys.argv[1] == "write":
    result = request("POST", f"{AUTH}/signup/?bootstrap_token={sys.argv[2]}", (200, 201), {
        "user": {"username": USERNAME, "email": USERNAME},
        "salt": b"s" * 32,
        "loginPubkey": bytes(SIGNING_KEY.verify_key),
        "pubkey": b"p" * 32,
        "encryptedContent": b"e" * 64,
    })
    assert result["user"]["username"] == USERNAME
    request("POST", f"{COLLECTION}/", 201, {
        "collectionType": b"upgrade-fixture-type",
        "collectionKey": b"k" * 32,
        "item": {
            "uid": UID,
            "version": 1,
            "content": {"uid": "upgrade-fixture-revision", "meta": META, "deleted": False, "chunks": [[CHUNK_UID, CHUNK]]},
        },
    }, login(), decode=False)

collection = request("GET", f"{COLLECTION}/{UID}/?prefetch=auto", 200, token=login())
assert collection["item"]["content"]["meta"] == META
assert collection["item"]["content"]["chunks"] == [[CHUNK_UID, CHUNK]]
print("Fresh login and PostgreSQL/server-volume sentinels verified through the sync API")
