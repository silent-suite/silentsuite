import base64
from datetime import timedelta
from uuid import uuid4

import pytest
from django.apps import apps
from django.core.management import call_command
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone
from fastapi import FastAPI
from fastapi.testclient import TestClient

from etebase_server.django import models as native
from etebase_server.fastapi.redis import redisw
from etebase_server.fastapi.routers.collection import item_create
from etebase_server.fastapi.test_list_limits import _add_collection, _add_member, _uid
from etebase_server.fastapi.utils import msgpack_decode
from etebase_server.myauth.models import get_typed_user_model
from etebase_server.outbound_caldav import control, dav_store
from etebase_server.outbound_caldav.boundary import ShareBoundary
from etebase_server.outbound_caldav.models import Grant, Intent, Resource
from etebase_server.outbound_caldav.owner import router
from etebase_server.outbound_caldav.schema import NativeItem, utc_string

pytestmark = pytest.mark.django_db(transaction=True)
BASE = "/api/v1/outbound-caldav"
ORIGIN = "https://calendar.test"
EVENT_NAME = "synthetic-pencil.ics"
EVENT_UID = "synthetic-pencil"
User = get_typed_user_model()


@pytest.fixture
def sharing(settings):
    settings.ETEBASE_OUTBOUND_CALDAV_ENABLED = True
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = ORIGIN
    settings.ALLOWED_HOSTS = ["calendar.test"]
    app = FastAPI()
    app.include_router(router, prefix=BASE)
    app.add_middleware(ShareBoundary, owner_prefix=BASE)
    return TestClient(app, base_url=ORIGIN, follow_redirects=False)


@pytest.fixture
def owner():
    user = User.objects.create_user(username="synthetic-owner", password=None)
    return user, _add_collection(user), token(user)


def token(user):
    from etebase_server.django.token_auth.models import AuthToken

    return {"Authorization": f"Token {AuthToken.objects.create(user=user).key}"}


def ics(start="20270110T120000Z", end="20270110T130000Z", summary="Synthetic café", uid=EVENT_UID):
    return "\r\n".join(
        [
            "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Synthetic Calendar//EN", "BEGIN:VEVENT",
            f"UID:{uid}", "DTSTAMP:20261101T120000Z", f"DTSTART:{start}", f"DTEND:{end}",
            f"SUMMARY:{summary}", "END:VEVENT", "END:VCALENDAR", "",
        ]
    )


def add_grant(client, owner, mode="full", label="Synthetic recipient"):
    _, source, headers = owner
    created = client.post(
        f"{BASE}/grants",
        json={"sourceUid": source.uid, "mode": mode, "label": label, "zone": "Europe/Berlin"},
        headers=headers,
    )
    assert created.status_code == 201
    assert created.headers["cache-control"] == "no-store"
    issued = created.json()
    assert issued["davUrl"] == ORIGIN + "/outbound-caldav/"
    return issued


def guard(grant):
    return {key: grant[key] for key in ("generation", "sourceToken")}


def state(client, grant_id, headers):
    result = client.get(f"{BASE}/grants/{grant_id}/state", headers=headers)
    assert result.status_code == 200
    assert result.headers["cache-control"] == "no-store"
    assert result.headers["vary"] == "*"
    return result.json()


def publish(client, grant, headers, **snapshot):
    result = client.post(f"{BASE}/grants/{grant['id']}/publish", json=guard(grant) | snapshot, headers=headers)
    assert result.status_code == 200, result.json()
    return result.json()["grant"]


def wire(native_uid, base=None, *, deleted=False, chunks=None):
    return {
        "uid": native_uid,
        "etag": base,
        "version": 1,
        "encryptionKey": None,
        "content": {
            "uid": _uid("rev"),
            "meta": base64.b64encode(b"synthetic opaque bytes").decode(),
            "deleted": deleted,
            "chunks": chunks or [],
        },
    }


def commit_path(grant, staged):
    return f"{BASE}/grants/{grant['id']}/work/{staged['intentId']}/commit"


def do_stage(grant, body, *, collection="full", href=EVENT_NAME, method="PUT", etag=None, create=False, uid=EVENT_UID):
    return dav_store.stage(
        grant["id"], collection, href, method, uid if body else None, body, etag, "*" if create else None,
    )


def test_owner_scope_and_disabled_http_boundary(sharing, owner, settings):
    _, source, headers = owner
    stranger = User.objects.create_user(username="synthetic-stranger", password=None)
    _add_member(source, stranger, native.AccessLevels.ADMIN)
    stranger_headers = token(stranger)
    assert sharing.get(f"{BASE}/sources", headers=stranger_headers).json() == {"sourceUids": []}
    assert sharing.get(f"{BASE}/sources", headers=headers).json() == {"sourceUids": [source.uid]}
    bad = sharing.post(
        f"{BASE}/grants", headers=stranger_headers,
        json={"sourceUid": source.uid, "mode": "full", "label": "Synthetic", "zone": "UTC"},
    )
    assert (bad.status_code, bad.json()) == (404, {"code": "not_found"})
    issued = add_grant(sharing, owner)
    grant = issued["grant"]
    assert dav_store.authenticate(issued["username"], issued["password"]) == grant["id"]
    assert dav_store.authenticate(issued["username"], "x" * 43) is None
    record = Grant.objects.get(pk=grant["id"])
    assert len(record.salt) == len(record.verifier) == 32
    assert issued["password"].encode() not in bytes(record.verifier)
    assert sharing.get(f"{BASE}/grants", headers=stranger_headers).json() == {"grants": []}
    assert sharing.delete(f"{BASE}/grants/{grant['id']}", headers=stranger_headers).status_code == 404
    assert sharing.get(f"{BASE}/capability", headers={"Authorization": headers["Authorization"].replace("Token", "Basic")}).status_code == 401
    assert sharing.get(f"{BASE}/capability", headers=headers).json() == {"enabled": True}
    assert sharing.get(f"http://calendar.test{BASE}/capability", headers=headers).status_code == 404
    assert sharing.get(f"{BASE}/capability/", headers=headers).status_code == 404
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = False
    assert sharing.get(f"{BASE}/grants", headers=headers).status_code == 404
    assert dav_store.authenticate(issued["username"], issued["password"]) is None


def test_real_registration_requires_safe_https(sharing, owner, settings, tmp_path):
    from etebase_server.fastapi.main import create_application

    settings.STATIC_ROOT = str(tmp_path)
    _, _, headers = owner
    client = TestClient(create_application(), base_url=ORIGIN, follow_redirects=False)
    assert client.get(f"{BASE}/capability", headers=headers).json() == {"enabled": True}
    assert client.get("/outbound-caldav/").status_code == 401
    well_known = client.get("/.well-known/caldav")
    assert well_known.status_code == 307
    assert well_known.headers["location"] == "/outbound-caldav/"
    assert well_known.headers["cache-control"] == "no-store"
    assert well_known.headers["vary"] == "*"
    settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = "http://calendar.test"
    disabled = TestClient(create_application(), base_url=ORIGIN)
    disabled_dav = disabled.get("/outbound-caldav/")
    assert disabled_dav.status_code == 404
    assert disabled_dav.headers["cache-control"] == "no-store"
    assert disabled_dav.headers["vary"] == "*"
    assert disabled.get(f"{BASE}/capability", headers=headers).status_code == 404


def test_full_crud_and_replay_through_owner_routes(sharing, owner, monkeypatch, tmp_path, settings):
    _, source, headers = owner
    settings.MEDIA_ROOT = tmp_path
    grant = add_grant(sharing, owner)["grant"]
    assert dav_store.snapshot(grant["id"])["fresh"] is False
    assert do_stage(grant, ics(), create=True) == {"status": 503}
    grant = publish(sharing, grant, headers, full=[])
    assert dav_store.snapshot(grant["id"])["fresh"] is True

    body = ics()
    created = do_stage(grant, body, create=True)
    assert created["status"] == 102
    assert do_stage(grant, body, create=True) == created
    assert do_stage(grant, ics(summary="Another synthetic entry"), create=True) == {"status": 409}
    assert sharing.post(f"{BASE}/grants/{grant['id']}/publish", json=guard(grant) | {"full": []}, headers=headers).json() == {
        "code": "work_pending"
    }
    work = state(sharing, grant["id"], headers)["work"]
    assert work[0]["id"] == created["intentId"] and work[0]["nativeUid"] is None
    target = _uid("item")
    chunk_uid = _uid("chunk")
    item = wire(target, chunks=[[chunk_uid, base64.b64encode(b"encrypted fixture").decode()]])
    path = commit_path(grant, created)
    wrong = sharing.post(path, headers=headers, json=guard(grant) | {"item": wire(source.uid)})
    assert wrong.status_code == 400
    bad_item = item | {"encryptionKey": "synthetic-unsupported-binary-capture"}
    invalid_wire = sharing.post(path, headers=headers, json=guard(grant) | {"item": bad_item})
    assert (invalid_wire.status_code, invalid_wire.json()) == (400, {"code": "invalid_request"})
    assert source.items.filter(uid=target).count() == 0

    notifications = []

    class RedisTransport:
        async def publish(self, channel, payload):
            notifications.append((channel, msgpack_decode(payload)))

    monkeypatch.setattr(redisw, "redis_uri", "redis://synthetic.invalid")
    monkeypatch.setattr(redisw, "redis", RedisTransport(), raising=False)
    with monkeypatch.context() as fault:
        fault.setattr(control, "finish", lambda *args, **kwargs: 0)
        rolled_back = sharing.post(path, headers=headers, json=guard(grant) | {"item": item})
        assert rolled_back.status_code == 409
        assert not source.items.filter(uid=target).exists()
        assert not Resource.objects.filter(grant_id=grant["id"]).exists()
        assert dav_store.result(grant["id"], created["intentId"]) == created
    committed = sharing.post(path, headers=headers, json=guard(grant) | {"item": item})
    assert committed.json() == {"committed": True}
    retry = sharing.post(path, headers=headers, json=guard(grant) | {"item": item})
    assert retry.json() == committed.json()
    assert sharing.post(path, headers=headers, json=guard(grant) | {"item": wire(_uid("other"))}).status_code == 409
    current = source.items.get(uid=target).content
    assert current.uid == item["content"]["uid"]
    assert current.meta == b"synthetic opaque bytes"
    with current.chunks_relation.get().chunk.chunkFile.open("rb") as stored:
        assert stored.read() == b"encrypted fixture"
    assert len(notifications) == 1
    channel, payload = notifications[0]
    assert channel == f"col.{source.uid}"
    assert payload["stoken"] == current.stoken.uid
    assert payload["done"] is True
    assert payload["data"][0]["uid"] == target
    assert payload["data"][0]["content"]["chunks"] == [[chunk_uid, b"encrypted fixture"]]
    assert "etag" not in payload["data"][0]
    receipt = Intent.objects.get(pk=created["intentId"])
    assert receipt.ics is None and not receipt.uid and not receipt.href
    result = dav_store.result(grant["id"], created["intentId"], expire=True)
    assert result["status"] == 201
    assert do_stage(grant, body, create=True) == result
    assert dav_store.snapshot(grant["id"])["fresh"] is False

    grant = state(sharing, grant["id"], headers)["grant"]
    assert grant["phase"] == "stale"
    binding = {"href": EVENT_NAME, "nativeUid": target, "nativeEtag": current.uid, "ics": body}
    unbound = sharing.post(
        f"{BASE}/grants/{grant['id']}/publish",
        headers=headers,
        json=guard(grant) | {"full": [binding | {"nativeUid": source.uid}]},
    )
    assert unbound.status_code == 409
    grant = publish(sharing, grant, headers, full=[binding])
    resources = dav_store.snapshot(grant["id"])["resources"]
    original = resources[0]
    assert original == {"href": EVENT_NAME, "uid": EVENT_UID, "ics": body, "etag": result["etag"]}

    changed_body = ics(summary="Updated synthetic café")
    assert do_stage(grant, changed_body) == {"status": 428}
    assert do_stage(grant, changed_body, etag="wrong") == {"status": 412}
    edited = do_stage(grant, changed_body, etag=original["etag"])
    assert edited["status"] == 102
    edit = wire(target, current.uid)
    assert sharing.post(commit_path(grant, edited), json=guard(grant) | {"item": edit}, headers=headers).status_code == 200
    assert do_stage(grant, body, create=True) == {"status": 412}
    grant = state(sharing, grant["id"], headers)["grant"]
    binding |= {"nativeEtag": edit["content"]["uid"], "ics": changed_body}
    grant = publish(sharing, grant, headers, full=[binding])
    etag = dav_store.snapshot(grant["id"])["resources"][0]["etag"]
    assert etag != original["etag"]

    deleted = do_stage(grant, None, method="DELETE", etag=etag)
    assert deleted["status"] == 102
    tombstone = wire(target, edit["content"]["uid"], deleted=True)
    assert sharing.post(
        commit_path(grant, deleted), json=guard(grant) | {"item": tombstone}, headers=headers
    ).status_code == 200
    assert source.items.get(uid=target).content.deleted
    assert do_stage(grant, None, method="DELETE", etag=etag) == {"status": 204}
    grant = publish(sharing, state(sharing, grant["id"], headers)["grant"], headers, full=[])
    assert do_stage(grant, body, create=True) == {"status": 412}
    assert sharing.delete(f"{BASE}/grants/{grant['id']}", headers=headers).status_code == 204
    assert not Intent.objects.filter(grant_id=grant["id"]).exists()
    assert not Resource.objects.filter(grant_id=grant["id"]).exists()
    assert source.items.get(uid=target).content.deleted


def test_publish_preserves_a_native_event_without_dtstamp(sharing, owner, settings, tmp_path):
    from etebase_server.fastapi.main import create_application

    _, source, headers = owner
    target = _uid("item")
    with native.stoken_write_transaction():
        item_create(NativeItem.model_validate(wire(target)).decoded(), source, validate_etag=True)
    issued = add_grant(sharing, owner)
    body = ics().replace("DTSTAMP:20261101T120000Z\r\n", "")
    bindings = [{"href": EVENT_NAME, "nativeUid": target, "nativeEtag": source.items.get(uid=target).etag, "ics": body}]
    grant = publish(sharing, issued["grant"], headers, full=bindings)
    stored = Resource.objects.get(grant_id=grant["id"])
    assert stored.ics == body
    assert do_stage(grant, body, etag=stored.etag) == {"status": 422}

    settings.STATIC_ROOT = str(tmp_path)
    real = TestClient(create_application(), base_url=ORIGIN)
    object_url = f"/outbound-caldav/calendars/{grant['id']}/full/{EVENT_NAME}"
    auth = (issued["username"], issued["password"])
    retrieved = real.get(object_url, auth=auth)
    assert retrieved.status_code == 200
    assert retrieved.headers["etag"] == f'"{stored.etag}"'
    assert retrieved.content.count(b"DTSTAMP:") == 1
    assert retrieved.content.replace(
        next(line for line in retrieved.content.splitlines(keepends=True) if line.startswith(b"DTSTAMP:")), b""
    ) == body.encode("utf-8")
    assert retrieved.headers["cache-control"] == "no-store"
    assert retrieved.headers["vary"] == "*"

    unchanged = real.get(object_url, auth=auth, headers={"If-None-Match": retrieved.headers["etag"]})
    assert unchanged.status_code == 304
    assert unchanged.headers["cache-control"] == "no-store"
    assert unchanged.headers["vary"] == "*"

    grant = publish(sharing, grant, headers, full=bindings)
    second = real.get(object_url, auth=auth)
    assert second.content == retrieved.content
    assert second.headers["etag"] == retrieved.headers["etag"]


def test_strict_busy_scope_expiry_and_private_validation(sharing, owner, caplog):
    _, source, headers = owner
    grant = add_grant(sharing, owner, mode="scheduler")["grant"]
    other = add_grant(sharing, owner, mode="scheduler", label="Other")["grant"]
    now = timezone.now().replace(microsecond=0)
    coverage = {
        "coverageStart": utc_string(now - timedelta(days=30)),
        "coverageEnd": utc_string(now + timedelta(days=180)),
    }
    start = now + timedelta(days=3)
    end = start + timedelta(hours=1)
    busy = {"id": str(uuid4()), "start": utc_string(start), "end": utc_string(end)}
    canary = "synthetic-private-exception-data"
    url = f"{BASE}/grants/{grant['id']}/publish"
    for snapshot in (
        {"busy": [busy | {"summary": canary}]},
        {"busy": [busy | {"id": canary}]},
        {"busy": [busy, busy]},
        {"busy": [busy | {"start": busy["end"], "end": busy["start"]}]},
        {"busy": [busy | {"start": busy["start"].replace("Z", "+00:00")}]},
    ):
        rejected = sharing.post(url, json=guard(grant) | coverage | snapshot, headers=headers)
        assert rejected.status_code == 400
        assert rejected.json() == {"code": "invalid_request"}
        assert canary not in rejected.text
    assert canary not in caplog.text
    assert Grant.objects.get(pk=grant["id"]).published_at is None

    grant = publish(sharing, grant, headers, busy=[busy], **coverage)
    other = publish(sharing, other, headers, busy=[busy | {"id": str(uuid4())}], **coverage)
    assert dav_store.snapshot(grant["id"])["busy"] == [busy]
    assert dav_store.snapshot(grant["id"])["fallbackId"] != dav_store.snapshot(other["id"])["fallbackId"]
    assert state(sharing, grant["id"], headers)["full"] == []
    date = "%Y%m%dT%H%M%SZ"
    colliding = ics(start.strftime(date), end.strftime(date))
    assert do_stage(grant, colliding, collection="bookings", create=True) == {"status": 409}
    body = ics(end.strftime(date), (end + timedelta(hours=1)).strftime(date))
    assert do_stage(grant, body, collection="full", create=True) == {"status": 404}
    staged = do_stage(grant, body, collection="bookings", create=True)
    assert staged["status"] == 102
    assert state(sharing, other["id"], headers)["work"] == []
    assert dav_store.result(other["id"], staged["intentId"]) == {"status": 404}

    Intent.objects.filter(pk=staged["intentId"]).update(expires_at=now - timedelta(seconds=1))
    assert dav_store.result(grant["id"], staged["intentId"], expire=True) == {"status": 503}
    assert sharing.post(
        commit_path(grant, staged), headers=headers, json=guard(grant) | {"item": wire(_uid("item"))}
    ).status_code == 409
    assert source.items.count() == 1
    staged = do_stage(grant, body, collection="bookings", create=True)
    assert staged["status"] == 102
    reject_url = commit_path(grant, staged).removesuffix("/commit") + "/reject"
    rejection = {"generation": grant["generation"], "reason": "conflict"}
    assert sharing.post(reject_url, headers=headers, json=rejection).json() == {"rejected": True}
    assert sharing.post(reject_url, headers=headers, json=rejection).status_code == 409
    assert dav_store.result(grant["id"], staged["intentId"], expire=True) == {"status": 409}
    assert Intent.objects.get(pk=staged["intentId"]).ics is None
    original = Grant.objects.get(pk=grant["id"])
    unavailable = sharing.post(f"{BASE}/grants/{grant['id']}/unavailable", json=guard(grant), headers=headers)
    assert unavailable.json()["grant"]["phase"] == "stale"
    assert Grant.objects.get(pk=grant["id"]).published_at == original.published_at
    assert dav_store.snapshot(grant["id"])["busy"] == []


def test_scheduler_booking_keeps_only_submitted_details(sharing, owner):
    _, source, headers = owner
    grant = add_grant(sharing, owner, mode="scheduler")["grant"]
    other = add_grant(sharing, owner, mode="scheduler", label="Other")["grant"]
    now = timezone.now().replace(microsecond=0)
    start, end = now + timedelta(days=3), now + timedelta(days=3, hours=1)
    coverage = {
        "coverageStart": utc_string(now - timedelta(days=30)),
        "coverageEnd": utc_string(now + timedelta(days=180)),
    }
    grant = publish(sharing, grant, headers, busy=[], **coverage)
    other = publish(sharing, other, headers, busy=[], **coverage)
    date = "%Y%m%dT%H%M%SZ"
    offered = ics(start.strftime(date), end.strftime(date))
    staged = do_stage(grant, offered, collection="bookings", create=True)
    assert staged["status"] == 102
    target = _uid("item")
    item = wire(target)
    assert sharing.post(commit_path(grant, staged), headers=headers, json=guard(grant) | {"item": item}).status_code == 200
    own, foreign = dav_store.snapshot(grant["id"]), dav_store.snapshot(other["id"])
    resource = own["resources"][0]
    assert resource["ics"] == offered
    assert set(resource) == {"href", "uid", "ics", "etag"}
    assert target not in str(own)
    assert foreign["resources"] == []
    assert foreign["fresh"] is False
    assert do_stage(grant, offered, collection="bookings", create=True) == {"status": 201, "etag": resource["etag"]}

    changed = wire(target, item["content"]["uid"])
    with native.stoken_write_transaction():
        item_create(NativeItem.model_validate(changed).decoded(), source, validate_etag=True)
    covered = {"id": str(uuid4()), "start": utc_string(start), "end": utc_string(end)}
    grant = publish(sharing, state(sharing, grant["id"], headers)["grant"], headers, busy=[covered], **coverage)
    assert dav_store.snapshot(grant["id"])["resources"] == [resource]
    assert do_stage(grant, offered, collection="bookings", create=True) == {"status": 412}
    assert do_stage(grant, None, collection="bookings", method="DELETE", etag=resource["etag"]) == {"status": 409}
    assert state(sharing, grant["id"], headers)["grant"]["phase"] == "conflict"
    assert source.items.get(uid=target).content.uid == changed["content"]["uid"]


def test_native_delete_reactivation_and_revocation(sharing, owner):
    _, source, headers = owner
    issued = add_grant(sharing, owner)
    grant = publish(sharing, issued["grant"], headers, full=[])
    previous = source.main_item.content
    assert dav_store.snapshot(grant["id"])["fresh"]
    for deleted in (True, False):
        item = wire(source.uid, previous.uid, deleted=deleted)
        with native.stoken_write_transaction():
            item_create(NativeItem.model_validate(item).decoded(), source, validate_etag=True)
        previous = native.CollectionItemRevision.objects.get(item=source.main_item, current=True)
        if deleted:
            assert dav_store.authenticate(issued["username"], issued["password"]) is None
            assert dav_store.snapshot(grant["id"]) is None
            assert state(sharing, grant["id"], headers)["grant"]["sourceToken"] is None
        else:
            assert dav_store.authenticate(issued["username"], issued["password"]) == grant["id"]
            assert not dav_store.snapshot(grant["id"])["fresh"]
    assert sharing.delete(f"{BASE}/grants/{grant['id']}", headers=headers).status_code == 204
    assert dav_store.authenticate(issued["username"], issued["password"]) is None
    assert issued["username"] != add_grant(sharing, owner)["username"]


def test_fresh_migration_matches_models():
    for table in (Grant, Intent, Resource):
        assert table._meta.db_table in connection.introspection.table_names()
    call_command("makemigrations", "outbound_caldav", check=True, dry_run=True, verbosity=0)


@pytest.mark.parametrize(
    "_backend",
    ["sqlite", pytest.param("postgresql", marks=pytest.mark.postgres_only)],
)
def test_upgrade_preserves_preexisting_native_data(owner, _backend):
    user, source, _ = owner
    native_id = source.pk
    root_revision = source.main_item.content.uid
    executor = MigrationExecutor(connection)
    before = ("outbound_caldav", None)
    after = ("outbound_caldav", "0001_initial")
    try:
        executor.migrate([before])
        assert Grant._meta.db_table not in connection.introspection.table_names()
        assert native.Collection.objects.get(pk=native_id).main_item.content.uid == root_revision
        MigrationExecutor(connection).migrate([after])
        assert native.Collection.objects.get(pk=native_id).owner_id == user.pk
        assert native.Collection.objects.get(pk=native_id).main_item.content.uid == root_revision
        assert not apps.get_model("outbound_caldav", "Grant").objects.exists()
    finally:
        MigrationExecutor(connection).migrate([after])
