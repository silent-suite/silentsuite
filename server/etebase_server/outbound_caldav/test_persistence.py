import base64
import hashlib
import hmac
import json
from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from django.apps import apps
from django.core.management import call_command
from django.db import connection, connections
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
from etebase_server.outbound_caldav import config, control, dav_store, service
from etebase_server.outbound_caldav.boundary import ShareBoundary
from etebase_server.outbound_caldav.models import Grant, Intent, Resource
from etebase_server.outbound_caldav.owner import router
from etebase_server.outbound_caldav.schema import NativeItem, utc_instant, utc_string

from .test_carddav import card
from .test_dav_notes import MARKDOWN
from .test_dav_tasks import TASK

pytestmark = pytest.mark.django_db(transaction=True)
BASE = "/api/v1/outbound-caldav"
ORIGIN = "https://calendar.test"
EVENT_NAME = "synthetic-pencil.ics"
EVENT_UID = "synthetic-pencil"
LATEST = ("outbound_caldav", "0003_collection_kinds")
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
    record = Grant.objects.get(pk=grant["id"])
    assert dav_store.snapshot(grant["id"])["busy"] == [
        busy | {"id": service.interval_id(record, busy["start"], busy["end"])}
    ]
    assert dav_store.snapshot(grant["id"])["fallbackId"] != dav_store.snapshot(other["id"])["fallbackId"]
    assert state(sharing, grant["id"], headers)["full"] == []
    date = "%Y%m%dT%H%M%SZ"
    colliding = ics(start.strftime(date), end.strftime(date))
    assert do_stage(grant, colliding, collection="bookings", create=True) == {"status": 409}
    body = ics(end.strftime(date), (end + timedelta(hours=1)).strftime(date))
    assert do_stage(grant, body, collection="full", create=True) == {"status": 404}
    staged = do_stage(grant, body, collection="bookings", create=True)
    assert staged["status"] == 201
    assert not Intent.objects.filter(status=102).exists()
    assert state(sharing, other["id"], headers)["work"] == []
    # The other share covers the same calendar, so the booking is busy there at once.
    booked = {"start": utc_string(end), "end": utc_string(end + timedelta(hours=1))}
    assert [{"start": row["start"], "end": row["end"]} for row in dav_store.snapshot(other["id"])["busy"]] == [
        {"start": busy["start"], "end": booked["end"]}
    ]
    assert source.items.count() == 1
    work = state(sharing, grant["id"], headers)["work"]
    assert [(entry["kind"], entry["version"], entry["nativeUid"]) for entry in work] == [("create", 1, None)]
    assert "expiresAt" not in work[0]
    reject_url = f"{BASE}/grants/{grant['id']}/work/{work[0]['id']}/reject"
    rejection = {"generation": state(sharing, grant["id"], headers)["grant"]["generation"], "reason": "conflict"}
    assert sharing.post(reject_url, headers=headers, json=rejection).json() == {"rejected": True}
    assert sharing.post(reject_url, headers=headers, json=rejection).status_code == 409
    refused = state(sharing, grant["id"], headers)
    # Not offered again, but still counted for the revoke prompt.
    assert refused["work"] == [] and refused["grant"]["pendingCopies"] == 1
    # A refused copy of a booking that never reached the calendar keeps its time busy.
    assert booked["end"] in [row["end"] for row in dav_store.snapshot(grant["id"])["busy"]]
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
    assert staged["status"] == 201
    current = state(sharing, grant["id"], headers)
    target = _uid("item")
    item = wire(target)
    copy_path = f"{BASE}/grants/{grant['id']}/work/{current['work'][0]['id']}/commit"
    assert sharing.post(copy_path, headers=headers, json=guard(current["grant"]) | {"item": item}).status_code == 200
    own, foreign = dav_store.snapshot(grant["id"]), dav_store.snapshot(other["id"])
    resource = own["resources"][0]
    assert resource["ics"] == offered
    assert resource["etag"] == staged["etag"]
    assert set(resource) == {"href", "uid", "ics", "etag"}
    assert target not in str(own)
    assert foreign["resources"] == []
    # The copy carried the other share's publication forward; the booking is busy there.
    assert foreign["fresh"] is True
    assert [(row["start"], row["end"]) for row in foreign["busy"]] == [(utc_string(start), utc_string(end))]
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
        MigrationExecutor(connection).migrate([LATEST])


DATE = "%Y%m%dT%H%M%SZ"


def year_window(now):
    return {"coverageStart": utc_string(now - timedelta(days=1)), "coverageEnd": utc_string(now + timedelta(days=365))}


def add_scheduler(client, owner, destination=None, extras=(), label="Synthetic recipient"):
    _, source, headers = owner
    body = {"sourceUid": (destination or source).uid, "mode": "scheduler", "label": label, "zone": "UTC"}
    if extras:
        body["busySourceUids"] = [extra.uid for extra in extras]
    created = client.post(f"{BASE}/grants", json=body, headers=headers)
    assert created.status_code == 201, created.json()
    return created.json()["grant"]


def slot(now, day, hour=10, hours=1):
    start = (now + timedelta(days=day)).replace(hour=hour, minute=0, second=0, microsecond=0)
    return start, start + timedelta(hours=hours)


def book(grant, span, *, uid="synthetic-booking", etag=None, method="PUT"):
    body = ics(span[0].strftime(DATE), span[1].strftime(DATE), uid=uid) if method == "PUT" else None
    return do_stage(
        grant, body, collection="bookings", href=f"{uid}.ics", uid=uid, method=method, etag=etag,
        create=method == "PUT" and etag is None,
    )


def served(grant_id):
    return [(row["start"], row["end"]) for row in dav_store.snapshot(grant_id)["busy"]]


def as_wire(span):
    return (utc_string(span[0]), utc_string(span[1]))


def native_write(source, item_uid=None, base=None, *, deleted=False):
    item = wire(item_uid or _uid("item"), base, deleted=deleted)
    with native.stoken_write_transaction():
        item_create(NativeItem.model_validate(item).decoded(), source, validate_etag=True)
    return item


def copy_once(client, grant_id, headers):
    current = state(client, grant_id, headers)
    work = current["work"][0]
    if work["kind"] == "create":
        item = wire(_uid("item"))
    else:
        item = wire(work["nativeUid"], work["nativeEtag"], deleted=work["kind"] == "delete")
    path = f"{BASE}/grants/{grant_id}/work/{work['id']}/commit"
    body = guard(current["grant"]) | {"item": item}
    return client.post(path, json=body, headers=headers), work, path, body


def composite(pairs):
    payload = json.dumps(pairs, separators=(",", ":")).encode()
    hashed = hashlib.sha256(b"silentsuite-outbound-sources-v1\0" + payload).digest()
    return base64.urlsafe_b64encode(hashed).decode().rstrip("=")


def test_multi_calendar_sources_validation_and_tokens(sharing, owner):
    user, source, headers = owner
    other, third = _add_collection(user), _add_collection(user)
    stranger = User.objects.create_user(username="synthetic-stranger", password=None)
    foreign = _add_collection(stranger)
    base = {"sourceUid": source.uid, "mode": "scheduler", "label": "Synthetic", "zone": "UTC"}
    for extras, status in (
        ([other.uid, other.uid], 400),
        ([source.uid], 400),
        ([_uid(f"extra{index}") for index in range(config.MAX_SCHEDULER_SOURCES)], 400),
        ([foreign.uid], 404),
        ([_uid("missing")], 404),
    ):
        rejected = sharing.post(f"{BASE}/grants", json=base | {"busySourceUids": extras}, headers=headers)
        assert rejected.status_code == status, extras
    full = sharing.post(f"{BASE}/grants", json=base | {"mode": "full", "busySourceUids": [other.uid]}, headers=headers)
    assert full.status_code == 400
    assert not Grant.objects.exists()

    grant = add_scheduler(sharing, owner, extras=sorted([third, other], key=lambda c: c.uid, reverse=True))
    extras = sorted([other.uid, third.uid])
    assert Grant.objects.get(pk=grant["id"]).busy_source_uids == extras
    pairs = [[uid, service.current_token(native.Collection.objects.get(uid=uid))] for uid in [source.uid, *extras]]
    assert grant["sources"] == [{"uid": uid, "token": token} for uid, token in pairs]
    assert grant["sourceToken"] == composite(pairs)
    assert len(grant["sourceToken"]) == 43 and grant["pendingCopies"] == 0
    single = add_scheduler(sharing, owner, label="Single")
    assert single["sourceToken"] == pairs[0][1] and single["sources"] == [{"uid": source.uid, "token": pairs[0][1]}]

    now = timezone.now().replace(microsecond=0)
    url = f"{BASE}/grants/{grant['id']}/publish"
    for start, end in ((now - timedelta(days=5), now + timedelta(days=365)), (now, now + timedelta(days=200))):
        bad = guard(grant) | {"busy": [], "coverageStart": utc_string(start), "coverageEnd": utc_string(end)}
        assert sharing.post(url, json=bad, headers=headers).status_code == 400
    legacy = {"coverageStart": utc_string(now - timedelta(days=30)), "coverageEnd": utc_string(now + timedelta(days=180))}
    grant = publish(sharing, grant, headers, busy=[], **legacy)
    assert grant["phase"] == "fresh"
    grant = publish(sharing, grant, headers, busy=[], **year_window(now))
    assert Grant.objects.get(pk=grant["id"]).published_stokens == dict(pairs)

    native_write(third)
    assert dav_store.snapshot(grant["id"])["fresh"] is False
    grant = publish(sharing, state(sharing, grant["id"], headers)["grant"], headers, busy=[], **year_window(now))
    assert dav_store.snapshot(grant["id"])["fresh"] is True

    # Removing the owner's access to a covered calendar makes the share stale, never smaller.
    native.CollectionMember.objects.filter(collection=other, user=user).delete()
    listed = next(entry for entry in sharing.get(f"{BASE}/grants", headers=headers).json()["grants"] if entry["id"] == grant["id"])
    assert listed["sourceToken"] is None and listed["phase"] == "stale"
    assert [entry["token"] is None for entry in listed["sources"]] == [False, *(uid == other.uid for uid in extras)]
    assert dav_store.snapshot(grant["id"])["fresh"] is False
    assert book(grant, slot(now, 3)) == {"status": 503}

    # A deleted covered calendar does the same.
    _add_member(other, user, native.AccessLevels.ADMIN)
    assert service.grant_tokens(Grant.objects.get(pk=grant["id"]))[1]
    root = native.CollectionItemRevision.objects.get(item=third.main_item, current=True)
    native_write(third, third.uid, root.uid, deleted=True)
    assert service.grant_tokens(Grant.objects.get(pk=grant["id"]))[1] is None


def test_scheduler_publication_has_no_lease_but_full_access_does(sharing, owner, monkeypatch):
    _, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    scheduler = publish(sharing, add_scheduler(sharing, owner), headers, busy=[], **year_window(now))
    full = publish(sharing, add_grant(sharing, owner)["grant"], headers, full=[])
    later = now + timedelta(hours=1)
    monkeypatch.setattr(timezone, "now", lambda: later)
    assert dav_store.snapshot(scheduler["id"])["fresh"] is True
    assert state(sharing, scheduler["id"], headers)["grant"]["phase"] == "fresh"
    assert dav_store.snapshot(full["id"])["fresh"] is False
    assert state(sharing, full["id"], headers)["grant"]["phase"] == "stale"
    native_write(source)
    assert dav_store.snapshot(scheduler["id"])["fresh"] is False
    assert book(scheduler, slot(now, 3)) == {"status": 503}


def test_bookings_need_no_owner_app_and_block_every_covering_share(sharing, owner, monkeypatch):
    user, source, headers = owner
    other = _add_collection(user)
    now = timezone.now().replace(microsecond=0)
    first = publish(sharing, add_scheduler(sharing, owner, extras=[other]), headers, busy=[], **year_window(now))
    # A share whose bookings go to the other calendar but which also covers the first destination.
    second = add_scheduler(sharing, owner, destination=other, extras=[source], label="Second")
    second = publish(sharing, second, headers, busy=[], **year_window(now))
    later = now + timedelta(hours=2)
    monkeypatch.setattr(timezone, "now", lambda: later)

    span = slot(now, 3)
    created = book(first, span)
    assert created["status"] == 201 and created["etag"]
    assert not Intent.objects.filter(status=102).exists()
    assert served(first["id"]) == [as_wire(span)] == served(second["id"])
    busy_ids = [row["id"] for row in dav_store.snapshot(first["id"])["busy"]]
    assert UUID(busy_ids[0]).version == 4
    assert busy_ids[0] not in str(list(Resource.objects.values_list("pk", "grant_id")))
    overlapping = (span[0] + timedelta(minutes=30), span[1] + timedelta(minutes=30))
    assert book(first, overlapping, uid="synthetic-overlap") == {"status": 409}
    assert book(second, overlapping, uid="synthetic-overlap") == {"status": 409}
    elsewhere = slot(now, 4)
    assert book(second, elsewhere, uid="synthetic-second")["status"] == 201
    assert served(first["id"]) == [as_wire(span), as_wire(elsewhere)]
    assert book(first, slot(now, -1), uid="synthetic-past") == {"status": 409}
    assert book(first, slot(now, 400), uid="synthetic-outside") == {"status": 409}

    assert book(first, span) == created
    moved = slot(now, 5)
    rescheduled = book(first, moved, etag=created["etag"])
    assert rescheduled["status"] == 204 and rescheduled["etag"] != created["etag"]
    assert book(first, span) == {"status": 412}
    assert book(first, moved, etag=created["etag"]) == rescheduled
    assert served(second["id"]) == [as_wire(elsewhere), as_wire(moved)]
    assert book(first, elsewhere, etag=rescheduled["etag"]) == {"status": 409}

    # Cancellations only free time, so they are accepted while the share is stale.
    native_write(other)
    assert book(first, slot(now, 6), uid="synthetic-stale") == {"status": 503}
    cancelled = book(first, None, etag=rescheduled["etag"], method="DELETE")
    assert cancelled == {"status": 204}
    assert book(first, None, etag=rescheduled["etag"], method="DELETE") == cancelled
    assert not Resource.objects.filter(grant_id=first["id"]).exists()
    assert dav_store.snapshot(first["id"])["resources"] == []
    assert not native.CollectionItem.objects.filter(collection=source).exclude(pk=source.main_item_id).exists()


def test_copy_reconcile_is_idempotent_and_carries_publications_forward(sharing, owner):
    user, source, headers = owner
    other = _add_collection(user)
    now = timezone.now().replace(microsecond=0)
    grant = publish(sharing, add_scheduler(sharing, owner, extras=[other]), headers, busy=[], **year_window(now))
    covering = publish(sharing, add_scheduler(sharing, owner, label="Covering"), headers, busy=[], **year_window(now))
    stale = publish(sharing, add_scheduler(sharing, owner, label="Stale"), headers, busy=[], **year_window(now))
    elsewhere = add_scheduler(sharing, owner, destination=other, label="Elsewhere")
    elsewhere = publish(sharing, elsewhere, headers, busy=[], **year_window(now))
    sharing.post(f"{BASE}/grants/{stale['id']}/unavailable", json=guard(stale), headers=headers)

    span = slot(now, 3)
    created = book(grant, span)
    current = state(sharing, grant["id"], headers)
    assert current["grant"]["pendingCopies"] == 1
    [work] = current["work"]
    assert work["kind"] == "create" and work["ics"] and work["nativeUid"] is None and work["version"] == 1
    wrong = guard(current["grant"]) | {"generation": current["grant"]["generation"] + 1}
    path = f"{BASE}/grants/{grant['id']}/work/{work['id']}/commit"
    assert sharing.post(path, json=wrong | {"item": wire(_uid("item"))}, headers=headers).status_code == 409

    response, work, path, body = copy_once(sharing, grant["id"], headers)
    assert response.json() == {"committed": True}
    assert sharing.post(path, json=body, headers=headers).json() == {"committed": True}
    target = body["item"]["uid"]
    assert native.CollectionItem.objects.filter(collection=source).exclude(pk=source.main_item_id).count() == 1
    stored = Resource.objects.get(grant_id=grant["id"])
    assert (stored.native_uid, stored.copied_version, stored.version) == (target, 1, 1)
    assert dav_store.snapshot(grant["id"])["resources"][0]["etag"] == created["etag"]
    assert state(sharing, grant["id"], headers)["work"] == []
    assert [dav_store.snapshot(entry["id"])["fresh"] for entry in (grant, covering, stale, elsewhere)] == [
        True, True, False, True,
    ]
    assert as_wire(span) in served(covering["id"])

    moved = slot(now, 4)
    rescheduled = book(grant, moved, etag=created["etag"])
    assert rescheduled["status"] == 204
    response, work, _, body = copy_once(sharing, grant["id"], headers)
    assert work["kind"] == "replace" and work["nativeUid"] == target and work["version"] == 2
    assert response.json() == {"committed": True}
    assert source.items.get(uid=target).content.uid == body["item"]["content"]["uid"]
    assert dav_store.snapshot(grant["id"])["resources"][0]["etag"] == rescheduled["etag"]

    assert book(grant, None, etag=rescheduled["etag"], method="DELETE") == {"status": 204}
    response, work, _, _ = copy_once(sharing, grant["id"], headers)
    assert work["kind"] == "delete" and work["ics"] is None
    assert response.json() == {"committed": True}
    assert source.items.get(uid=target).content.deleted
    assert not Resource.objects.filter(grant_id=grant["id"]).exists()
    assert dav_store.snapshot(covering["id"])["fresh"] is True

    book(grant, slot(now, 6), uid="synthetic-revoked")
    current = state(sharing, grant["id"], headers)
    revoked_path = f"{BASE}/grants/{grant['id']}/work/{current['work'][0]['id']}/commit"
    late = guard(current["grant"]) | {"item": wire(_uid("late"))}
    assert sharing.delete(f"{BASE}/grants/{grant['id']}", headers=headers).status_code == 204
    assert sharing.post(revoked_path, json=late, headers=headers).status_code == 404
    assert not source.items.filter(uid=late["item"]["uid"]).exists()


def test_copied_booking_changes_move_busy_at_once_on_every_covering_share(sharing, owner):
    user, source, headers = owner
    other = _add_collection(user)
    now = timezone.now().replace(microsecond=0)
    first = publish(sharing, add_scheduler(sharing, owner), headers, busy=[], **year_window(now))
    second = add_scheduler(sharing, owner, destination=other, extras=[source], label="Second")
    second = publish(sharing, second, headers, busy=[], **year_window(now))
    span, moved = slot(now, 3), slot(now, 4)
    created = book(first, span)
    response, _, _, _ = copy_once(sharing, first["id"], headers)
    assert response.json() == {"committed": True}
    assert served(first["id"]) == [as_wire(span)] == served(second["id"])
    # No owner app runs from here on.
    rescheduled = book(first, moved, etag=created["etag"])
    assert rescheduled["status"] == 204
    assert served(first["id"]) == [as_wire(moved)] == served(second["id"])
    assert book(first, None, etag=rescheduled["etag"], method="DELETE") == {"status": 204}
    assert served(first["id"]) == [] == served(second["id"])
    assert [dav_store.snapshot(entry["id"])["fresh"] for entry in (first, second)] == [True, True]


def test_copied_bookings_never_look_free_after_refusal_or_revoke(sharing, owner):
    user, source, headers = owner
    other = _add_collection(user)
    now = timezone.now().replace(microsecond=0)
    first = publish(sharing, add_scheduler(sharing, owner), headers, busy=[], **year_window(now))
    second = add_scheduler(sharing, owner, destination=other, extras=[source], label="Second")
    second = publish(sharing, second, headers, busy=[], **year_window(now))
    span, moved = slot(now, 3), slot(now, 4)
    in_calendar = {"id": str(uuid4()), "start": utc_string(span[0]), "end": utc_string(span[1])}

    def republish(grant):
        # What an owner app projects from the calendar, which holds the copied booking.
        current = state(sharing, grant["id"], headers)["grant"]
        return publish(sharing, current, headers, busy=[in_calendar], **year_window(now))

    created = book(first, span)
    assert copy_once(sharing, first["id"], headers)[0].json() == {"committed": True}
    assert book(first, moved, etag=created["etag"])["status"] == 204
    current = state(sharing, first["id"], headers)
    [work] = current["work"]
    assert work["kind"] == "replace"
    rejection = {"generation": current["grant"]["generation"], "reason": "conflict"}
    reject_url = f"{BASE}/grants/{first['id']}/work/{work['id']}/reject"
    assert sharing.post(reject_url, json=rejection, headers=headers).json() == {"rejected": True}
    # The calendar keeps the copied time but the held row now carries the refused new
    # time, so every covering share is stale (all busy) until republished.
    assert [dav_store.snapshot(entry["id"])["fresh"] for entry in (first, second)] == [False, False]
    assert state(sharing, first["id"], headers)["grant"]["pendingCopies"] == 1
    second = republish(second)
    # The refused new time was accepted, so it stays busy beside the calendar's copy.
    assert served(second["id"]) == [as_wire(span), as_wire(moved)]

    # Revoking the booking's own share drops its copied rows: covering shares go stale.
    assert sharing.delete(f"{BASE}/grants/{first['id']}", headers=headers).status_code == 204
    assert dav_store.snapshot(second["id"])["fresh"] is False
    assert book(second, span, uid="synthetic-double") == {"status": 503}
    second = republish(second)
    assert served(second["id"]) == [as_wire(span)]
    assert book(second, span, uid="synthetic-double") == {"status": 409}
    assert book(second, moved, uid="synthetic-moved")["status"] == 201

    # A share with no copied bookings left revokes without touching its siblings.
    third = publish(sharing, add_scheduler(sharing, owner, label="Third"), headers, busy=[], **year_window(now))
    assert sharing.delete(f"{BASE}/grants/{third['id']}", headers=headers).status_code == 204
    assert dav_store.snapshot(second["id"])["fresh"] is True


def test_served_busy_ids_use_a_server_secret_for_every_interval(sharing, owner):
    now = timezone.now().replace(microsecond=0)
    owned = slot(now, 3)
    published = {"id": str(uuid4()), "start": utc_string(owned[0]), "end": utc_string(owned[1])}
    grant = add_scheduler(sharing, owner)
    grant = publish(sharing, grant, owner[2], busy=[published], **year_window(now))
    assert book(grant, slot(now, 5))["status"] == 201
    record = Grant.objects.get(pk=grant["id"])
    rows = dav_store.snapshot(grant["id"])["busy"]
    assert len(rows) == 2
    for row in rows:
        # The owner's block and the booking get ids from the same secret derivation.
        assert row["id"] == service.interval_id(record, row["start"], row["end"])
        visible = hmac.new(record.fallback_id.bytes, f"{row['start']}|{row['end']}".encode(), hashlib.sha256).digest()
        assert row["id"] != str(UUID(bytes=visible[:16], version=4))
    assert published["id"] not in [row["id"] for row in rows]
    # Nothing a recipient sees (the fallback id in hrefs) feeds the ids.
    Grant.objects.filter(pk=grant["id"]).update(fallback_id=uuid4())
    assert [row["id"] for row in dav_store.snapshot(grant["id"])["busy"]] == [row["id"] for row in rows]


def test_owner_edit_or_delete_of_a_copy_and_purge(sharing, owner, monkeypatch):
    _, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    grant = publish(sharing, add_scheduler(sharing, owner), headers, busy=[], **year_window(now))

    edited_span = slot(now, 3)
    edited = book(grant, edited_span, uid="synthetic-edited")
    _, _, _, body = copy_once(sharing, grant["id"], headers)
    native_write(source, body["item"]["uid"], body["item"]["content"]["uid"])
    grant = publish(sharing, state(sharing, grant["id"], headers)["grant"], headers, busy=[], **year_window(now))
    # The owner's calendar is now the source of that busy time.
    assert served(grant["id"]) == []
    assert book(grant, slot(now, 4), uid="synthetic-edited", etag=edited["etag"]) == {"status": 409}
    assert Resource.objects.get(grant_id=grant["id"], uid="synthetic-edited").detached
    assert state(sharing, grant["id"], headers)["grant"]["phase"] == "conflict"
    assert [row["uid"] for row in dav_store.snapshot(grant["id"])["resources"]] == ["synthetic-edited"]

    deleted_span = slot(now, 5)
    deleted = book(grant, deleted_span, uid="synthetic-deleted")
    _, _, _, body = copy_once(sharing, grant["id"], headers)
    copied = body["item"]
    native_write(source, copied["uid"], copied["content"]["uid"], deleted=True)
    grant = publish(sharing, state(sharing, grant["id"], headers)["grant"], headers, busy=[], **year_window(now))
    assert not Resource.objects.filter(grant_id=grant["id"], uid="synthetic-deleted").exists()
    # The booking is gone, so its old ETag precondition fails (as for any removed resource).
    assert book(grant, None, uid="synthetic-deleted", etag=deleted["etag"], method="DELETE") == {"status": 412}
    assert "synthetic-deleted" not in [row["uid"] for row in dav_store.snapshot(grant["id"])["resources"]]
    assert book(grant, deleted_span, uid="synthetic-reopened")["status"] == 201

    assert book(grant, slot(now, 6), uid="synthetic-uncopied")["status"] == 201
    response, work, _, _ = copy_once(sharing, grant["id"], headers)
    assert response.json() == {"committed": True}
    assert Resource.objects.get(grant_id=grant["id"], uid="synthetic-reopened").copied_version == 1
    later = now + timedelta(days=9)
    monkeypatch.setattr(timezone, "now", lambda: later)
    dav_store.snapshot(grant["id"])
    # Ended copied or detached copies are purged; a booking not copied yet stays until copied.
    assert set(Resource.objects.filter(grant_id=grant["id"]).values_list("uid", flat=True)) == {"synthetic-uncopied"}


def test_reads_write_nothing_unless_a_booking_copy_needs_purging(sharing, owner):
    _, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    grant = publish(sharing, add_scheduler(sharing, owner), headers, busy=[], **year_window(now))
    assert book(grant, slot(now, 3), uid="synthetic-copied")["status"] == 201
    _, _, _, body = copy_once(sharing, grant["id"], headers)
    assert book(grant, slot(now, 4), uid="synthetic-held")["status"] == 201

    def writes():
        # An execute wrapper survives the read's own connection reset, unlike the query log.
        seen = []

        def record(execute, sql, params, many, context):
            seen.append(sql)
            return execute(sql, params, many, context)

        with connections["default"].execute_wrapper(record):
            dav_store.snapshot(grant["id"])
        assert seen
        return [sql for sql in seen if sql.lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))]

    # A recipient's concurrent booking write must not meet a read's write lock (SQLite).
    assert writes() == []
    copied = body["item"]
    native_write(source, copied["uid"], copied["content"]["uid"], deleted=True)
    # Retention still runs on reads when there is something to purge.
    assert len(writes()) == 1
    assert set(Resource.objects.filter(grant_id=grant["id"]).values_list("uid", flat=True)) == {"synthetic-held"}
    assert writes() == []


def test_busy_add_is_monotonic_and_needs_every_change_claimed(sharing, owner):
    user, source, headers = owner
    other = _add_collection(user)
    now = timezone.now().replace(microsecond=0)
    grant = add_scheduler(sharing, owner, extras=[other])
    url = f"{BASE}/grants/{grant['id']}/busy-add"
    first = slot(now, 3)

    def add(current, changed, spans):
        return sharing.post(
            url,
            json=guard(current)
            | {
                "changed": [{"sourceUid": c.uid, "nativeUid": item} for c, item in changed],
                "intervals": [{"start": lo, "end": hi} for lo, hi in map(as_wire, spans)],
            },
            headers=headers,
        )

    assert add(grant, [], []).status_code == 409
    grant = publish(sharing, grant, headers, busy=[], **year_window(now))
    written = native_write(other)["uid"]
    current = state(sharing, grant["id"], headers)["grant"]
    assert current["phase"] == "stale"
    assert add(current, [(other, written)], [(first[1], first[0])]).status_code == 400
    assert add(current, [(_add_collection(user), written)], [first]).status_code == 400
    added = add(current, [(other, written)], [first])
    assert added.status_code == 200, added.json()
    current = added.json()["grant"]
    assert current["phase"] == "fresh" and current["generation"] == grant["generation"] + 1
    assert served(grant["id"]) == [as_wire(first)]

    # Add-only: a request with no intervals cannot free published busy time.
    second = native_write(source)["uid"]
    current = add(state(sharing, grant["id"], headers)["grant"], [(source, second)], []).json()["grant"]
    assert served(grant["id"]) == [as_wire(first)]

    claimed, unclaimed = native_write(source)["uid"], native_write(other)["uid"]
    current = state(sharing, grant["id"], headers)["grant"]
    assert add(current, [(source, claimed)], [slot(now, 4)]).status_code == 409
    assert dav_store.snapshot(grant["id"])["fresh"] is False
    added = add(current, [(source, claimed), (other, unclaimed)], [slot(now, 4)])
    assert added.status_code == 200
    current = added.json()["grant"]

    unavailable = sharing.post(f"{BASE}/grants/{grant['id']}/unavailable", json=guard(current), headers=headers)
    current = unavailable.json()["grant"]
    assert add(current, [], []).status_code == 409
    full = add_grant(sharing, owner)["grant"]
    assert sharing.post(
        f"{BASE}/grants/{full['id']}/busy-add", json=guard(full) | {"changed": [], "intervals": []}, headers=headers
    ).status_code == 400


def test_busy_add_clips_intervals_to_coverage(sharing, owner):
    _, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    grant = publish(sharing, add_scheduler(sharing, owner), headers, busy=[], **year_window(now))
    start, end = utc_instant(grant["coverageStart"]), utc_instant(grant["coverageEnd"])
    url = f"{BASE}/grants/{grant['id']}/busy-add"

    def add(spans):
        # Write first: the request echoes the calendar's token after the write it claims.
        changed = [{"sourceUid": source.uid, "nativeUid": native_write(source)["uid"]}]
        current = state(sharing, grant["id"], headers)["grant"]
        intervals = [{"start": lo, "end": hi} for lo, hi in map(as_wire, spans)]
        body = guard(current) | {"changed": changed, "intervals": intervals}
        response = sharing.post(url, json=body, headers=headers)
        assert response.status_code == 200, response.json()
        assert response.json()["grant"]["phase"] == "fresh"

    # Wholly outside coverage: accepted, nothing added (that time is served as busy anyway).
    add([slot(now, 400), (start - timedelta(days=3), start - timedelta(days=2))])
    assert served(grant["id"]) == []
    # Partly outside: only the part inside coverage is stored.
    add([(start - timedelta(days=2), now + timedelta(hours=1)), (end - timedelta(hours=1), end + timedelta(days=1))])
    assert served(grant["id"]) == [
        as_wire((start, now + timedelta(hours=1))),
        as_wire((end - timedelta(hours=1), end)),
    ]


def test_uncopied_booking_caps(sharing, owner, monkeypatch):
    _, _, headers = owner
    now = timezone.now().replace(microsecond=0)
    grant = publish(sharing, add_scheduler(sharing, owner), headers, busy=[], **year_window(now))
    monkeypatch.setattr(config, "MAX_UNCOPIED_PER_GRANT", 2)
    first = book(grant, slot(now, 3), uid="synthetic-one")
    assert book(grant, slot(now, 4), uid="synthetic-two")["status"] == 201
    assert book(grant, slot(now, 5), uid="synthetic-three") == {"status": 503}
    assert book(grant, None, uid="synthetic-one", etag=first["etag"], method="DELETE") == {"status": 204}
    assert book(grant, slot(now, 5), uid="synthetic-three")["status"] == 201
    monkeypatch.setattr(config, "MAX_UNCOPIED_PER_GRANT", 64)
    monkeypatch.setattr(config, "MAX_UNCOPIED_BYTES_PER_GRANT", 1)
    assert book(grant, slot(now, 6), uid="synthetic-four") == {"status": 503}


@pytest.mark.parametrize(
    "_backend",
    ["sqlite", pytest.param("postgresql", marks=pytest.mark.postgres_only)],
)
def test_scheduler_offline_migration_upgrade_and_reverse(owner, _backend):
    user, source, _ = owner
    initial = ("outbound_caldav", "0001_initial")
    try:
        MigrationExecutor(connection).migrate([initial])
        old = MigrationExecutor(connection).loader.project_state([initial]).apps
        OldGrant, OldResource = old.get_model("outbound_caldav", "Grant"), old.get_model("outbound_caldav", "Resource")
        token_now = service.current_token(source)
        past = timezone.now() - timedelta(hours=1)
        grants = {}
        for mode in ("scheduler", "full"):
            grants[mode] = OldGrant.objects.create(
                owner_id=user.pk, source_id=source.pk, mode=mode, username=_uid(mode)[:43], salt=bytes(32),
                verifier=bytes(32), label="Synthetic", zone="UTC", published_token=token_now, published_at=past,
                valid_until=past,
            )
            OldResource.objects.create(
                grant=grants[mode], href=f"{mode}.ics", uid=mode, native_uid=_uid("n"), native_etag=_uid("e"),
                ics=ics(), size=1, etag="synthetic",
            )
        MigrationExecutor(connection).migrate([LATEST])
        assert set(Resource.objects.values_list("version", "copied_version")) == {(1, 1)}
        scheduler, full = (Grant.objects.get(pk=grants[mode].pk) for mode in ("scheduler", "full"))
        assert (scheduler.published_token, scheduler.published_stokens, scheduler.busy_source_uids) == (token_now, {}, [])
        assert service.fresh(scheduler, service.grant_tokens(scheduler)[1], timezone.now())
        assert not service.fresh(full, service.grant_tokens(full)[1], timezone.now())

        waiting = Resource.objects.create(grant=scheduler, href="waiting.ics", uid="waiting", ics=ics(), size=1, etag="x")
        with pytest.raises(RuntimeError):
            MigrationExecutor(connection).migrate([initial])
        # Django committed the reverse of 0003 before 0002 refused.
        MigrationExecutor(connection).migrate([LATEST])
        assert Resource.objects.filter(pk=waiting.pk).exists()
        waiting.delete()
        multi = Grant.objects.create(
            owner_id=user.pk, source_id=source.pk, mode="scheduler", username=_uid("multi")[:43], salt=bytes(32),
            verifier=bytes(32), label="Synthetic", zone="UTC", busy_source_uids=[_add_collection(user).uid],
        )
        MigrationExecutor(connection).migrate([initial])
        old = MigrationExecutor(connection).loader.project_state([initial]).apps
        remaining = set(old.get_model("outbound_caldav", "Grant").objects.values_list("pk", flat=True))
        assert remaining == {grants["scheduler"].pk, grants["full"].pk} and multi.pk not in remaining
    finally:
        MigrationExecutor(connection).migrate([LATEST])


def add_kinds_grant(client, headers, sources, *, access="read_write"):
    created = client.post(
        f"{BASE}/grants?kinds=1",
        json={
            "sources": [{"uid": source.uid, "kind": kind} for source, kind in sources],
            "mode": "full", "label": "Synthetic", "zone": "UTC", "accessLevel": access,
        },
        headers=headers,
    )
    assert created.status_code == 201, created.json()
    return created.json()["grant"]


def kind_state(client, headers, grant_id):
    response = client.get(f"{BASE}/grants/{grant_id}/state?kinds=1", headers=headers)
    assert response.status_code == 200, response.json()
    return response.json()


def kind_binding(source, item, **fields):
    return {"sourceUid": source.uid, "nativeUid": item["uid"], "nativeEtag": item["content"]["uid"], **fields}


@pytest.mark.parametrize(
    ("kind", "href", "object_uid", "content"),
    [
        ("events", EVENT_NAME, EVENT_UID, ics()),
        ("tasks", "synthetic-task.ics", "synthetic-task", TASK),
        ("contacts", "person.vcf", "synthetic-person", card("synthetic-person")),
        ("contacts", "v4-person.vcf", "urn:uuid:synthetic-person", card("urn:uuid:synthetic-person", version="4.0")),
        ("notes", "meeting-4f2ac9.md", "meeting-4f2ac9.md", MARKDOWN),
    ],
)
def test_full_publish_and_recipient_commit_per_source(sharing, owner, kind, href, object_uid, content):
    user, calendar, headers = owner
    source = _add_collection(user)
    untouched = _add_collection(user)
    item = native_write(source)
    hidden = native_write(source) if kind == "notes" else None
    separate = native_write(untouched)
    grant = add_kinds_grant(sharing, headers, [(calendar, "events"), (source, kind)])
    url = f"{BASE}/grants/{grant['id']}"
    dav_path = grant["sources"][1]["davPath"]
    assert grant["sources"][1]["kind"] == kind
    assert dav_path.endswith(f"/{kind}-2/")
    assert sharing.get(f"{BASE}/grants", headers=headers).json() == {"grants": []}
    assert sharing.get(url + "/state", headers=headers).status_code == 404
    assert sharing.delete(url, headers=headers).status_code == 404
    assert sharing.get(f"{BASE}/grants?kinds=1", headers=headers).json()["grants"] == [grant]

    body = {"full": [kind_binding(source, item, href=href, content=content)]}
    if hidden:
        body["skipped"] = [kind_binding(source, hidden)]
    response = sharing.post(url + "/publish?kinds=1", json=guard(grant) | body, headers=headers)
    assert response.status_code == 200, response.json()
    grant = response.json()["grant"]
    assert grant["phase"] == "fresh" and grant["publishFailure"] is None
    record = Resource.objects.get(grant_id=grant["id"])
    assert (record.source_index, record.native_uid, record.ics) == (1, item["uid"], content)
    assert kind_state(sharing, headers, grant["id"])["full"] == [
        kind_binding(source, item, href=href, sourceKind=kind)
    ]

    proposed = dav_store.stage(grant["id"], f"{kind}-2", href, "DELETE", None, None, record.etag, None)
    assert proposed["status"] == 102
    [work] = kind_state(sharing, headers, grant["id"])["work"]
    assert work["id"] == proposed["intentId"] and work["kind"] == "delete" and work["content"] is None
    assert (work["sourceUid"], work["sourceKind"], work["nativeUid"]) == (source.uid, kind, item["uid"])
    deleted = wire(item["uid"], item["content"]["uid"], deleted=True)
    commit_url = f"{url}/work/{work['id']}/commit?kinds=1"
    payload = guard(grant) | {"item": deleted, "sourceUid": source.uid}
    wrong = sharing.post(commit_url, headers=headers, json=payload | {"sourceUid": calendar.uid})
    assert (wrong.status_code, wrong.json()) == (400, {"code": "invalid_request"})
    assert not calendar.items.filter(uid=item["uid"]).exists()
    assert sharing.post(commit_url, headers=headers, json=payload).json() == {"committed": True}
    assert sharing.post(commit_url, headers=headers, json=payload).json() == {"committed": True}
    assert source.items.get(uid=item["uid"]).content.deleted
    assert not untouched.items.get(uid=separate["uid"]).content.deleted
    assert dav_store.result(grant["id"], work["id"]) == {"status": 204}
    assert dav_store.snapshot(grant["id"])["fresh"] is False
    assert not Resource.objects.filter(grant_id=grant["id"]).exists()

    # With a new guarded snapshot, the same source can receive live PUT work.
    current = kind_state(sharing, headers, grant["id"])["grant"]
    if hidden:
        body["skipped"] = [kind_binding(source, hidden)]
    body["full"] = []
    response = sharing.post(url + "/publish?kinds=1", json=guard(current) | body, headers=headers)
    assert response.status_code == 200
    new_href = f"replacement.{href.rsplit('.', 1)[1]}"
    new_uid = new_href if kind == "notes" else object_uid
    proposed = dav_store.stage(grant["id"], f"{kind}-2", new_href, "PUT", new_uid, content, None, "*")
    assert proposed["status"] == 102
    [work] = kind_state(sharing, headers, grant["id"])["work"]
    assert work["kind"] == "create" and work["content"] == content and work["sourceUid"] == source.uid


@pytest.mark.parametrize(("kind", "href"), (("events", "item.ics"), ("tasks", "item.ics"), ("contacts", "item.vcf"), ("notes", "item.md")))
def test_per_kind_byte_cap_records_a_fixed_reason(sharing, owner, kind, href):
    _, source, headers = owner
    item = native_write(source)
    grant = add_kinds_grant(sharing, headers, [(source, kind)])
    url = f"{BASE}/grants/{grant['id']}"
    # A character count would be below the limit, but the UTF-8 bytes exceed it.
    too_large = "é" * (config.ITEM_BYTES[kind] // 2 + 1)
    response = sharing.post(
        url + "/publish?kinds=1", json=guard(grant) | {"full": [kind_binding(source, item, href=href, content=too_large)]},
        headers=headers,
    )
    assert (response.status_code, response.json()) == (413, {"code": "item_too_large"})
    state = kind_state(sharing, headers, grant["id"])
    assert state["grant"]["publishFailure"] == "item_too_large"
    assert state["full"] == [] and state["work"] == []
    assert not Resource.objects.filter(grant_id=grant["id"]).exists()


def test_mixed_read_only_snapshot_keeps_stable_names_and_fails_closed(sharing, owner):
    user, source, headers = owner
    notes = _add_collection(user)
    event = native_write(source)
    note = native_write(notes)
    grant = add_kinds_grant(sharing, headers, [(source, "events"), (notes, "notes")], access="read_only")
    url = f"{BASE}/grants/{grant['id']}"
    bindings = [
        kind_binding(source, event, href=EVENT_NAME, content=ics()),
        kind_binding(notes, note, href="meeting-4f2ac9.md", content=MARKDOWN),
    ]
    first = sharing.post(url + "/publish?kinds=1", json=guard(grant) | {"full": bindings}, headers=headers)
    assert first.status_code == 200
    current = first.json()["grant"]
    snapshot = dav_store.snapshot(grant["id"])
    assert snapshot["fresh"] is True and snapshot["accessLevel"] == "read_only"
    assert dav_store.stage(grant["id"], "notes-2", "new.md", "PUT", "new.md", "body", None, "*") == {"status": 403}
    assert not Intent.objects.filter(grant_id=grant["id"]).exists()

    # An edit in a secondary source invalidates the combined publication.
    edited = native_write(notes, note["uid"], note["content"]["uid"])
    assert dav_store.snapshot(grant["id"])["resourcesBySource"] == {}
    current = kind_state(sharing, headers, grant["id"])["grant"]
    bindings[1] = kind_binding(notes, edited, href="changed-title-4f2ac9.md", content=MARKDOWN)
    replacement = sharing.post(url + "/publish?kinds=1", json=guard(current) | {"full": bindings}, headers=headers)
    assert (replacement.status_code, replacement.json()) == (409, {"code": "stale"})
    assert Resource.objects.get(grant_id=grant["id"], source_index=1).href == "meeting-4f2ac9.md"
    bindings[1]["href"] = "meeting-4f2ac9.md"
    assert sharing.post(url + "/publish?kinds=1", json=guard(current) | {"full": bindings}, headers=headers).status_code == 200

    notes.delete()
    assert dav_store.snapshot(grant["id"])["fresh"] is False
    unavailable = kind_state(sharing, headers, grant["id"])["grant"]
    assert unavailable["sourceToken"] is None and unavailable["publishFailure"] == "source_unavailable"


def test_same_uid_href_and_pending_write_fit_in_two_sources(sharing, owner):
    user, source, headers = owner
    other = _add_collection(user)
    grant = add_kinds_grant(sharing, headers, [(source, "events"), (other, "events")])
    url = f"{BASE}/grants/{grant['id']}"
    first, second = native_write(source), native_write(other)
    grant = kind_state(sharing, headers, grant["id"])["grant"]
    response = sharing.post(
        url + "/publish?kinds=1", headers=headers, json=guard(grant) | {"full": [
            kind_binding(source, first, href=EVENT_NAME, content=ics()),
            kind_binding(other, second, href=EVENT_NAME, content=ics()),
        ]},
    )
    assert response.status_code == 200
    assert Resource.objects.filter(grant_id=grant["id"], uid=EVENT_UID, href=EVENT_NAME).count() == 2
    for index in (0, 1):
        stored = Resource.objects.get(grant_id=grant["id"], source_index=index)
        staged = dav_store.stage(
            grant["id"], f"events-{index + 1}", stored.href, "DELETE", None, None, stored.etag, None,
        )
        assert staged["status"] == 102
    work = kind_state(sharing, headers, grant["id"])["work"]
    assert {row["sourceUid"] for row in work} == {source.uid, other.uid}


def test_full_snapshot_discards_bytes_if_native_token_moves_during_read(sharing, owner, monkeypatch):
    _, source, headers = owner
    item = native_write(source)
    grant = add_kinds_grant(sharing, headers, [(source, "notes")])
    response = sharing.post(
        f"{BASE}/grants/{grant['id']}/publish?kinds=1", headers=headers,
        json=guard(grant) | {"full": [kind_binding(source, item, href="meeting-4f2ac9.md", content=MARKDOWN)]},
    )
    assert response.status_code == 200
    get_tokens = dav_store.grant_tokens
    checks = 0

    def tokens(record):
        nonlocal checks
        checks += 1
        if checks == 2:
            native_write(source, item["uid"], item["content"]["uid"])
        return get_tokens(record)

    monkeypatch.setattr(dav_store, "grant_tokens", tokens)
    snapshot = dav_store.snapshot(grant["id"])
    assert checks == 2
    assert snapshot["fresh"] is False
    assert snapshot["resourcesBySource"] == {}


@pytest.mark.parametrize("_backend", ["sqlite", pytest.param("postgresql", marks=pytest.mark.postgres_only)])
def test_collection_kinds_migration_refuses_to_drop_scope(sharing, owner, _backend):
    user, source, headers = owner
    legacy = add_grant(sharing, owner)["grant"]
    scopes = [
        ([(source, "events")], "read_only"),
        ([(source, "notes")], "read_write"),
        ([(source, "events"), (_add_collection(user), "events")], "read_write"),
    ]
    previous = ("outbound_caldav", "0002_scheduler_offline")
    try:
        for sources, access in scopes:
            grant = add_kinds_grant(sharing, headers, sources, access=access)
            with pytest.raises(RuntimeError, match="grants requiring collection kinds or read-only access"):
                MigrationExecutor(connection).migrate([previous])
            assert Grant.objects.filter(pk=grant["id"]).exists()
            Grant.objects.filter(pk=grant["id"]).delete()
        MigrationExecutor(connection).migrate([previous])
        old = MigrationExecutor(connection).loader.project_state([previous]).apps
        assert old.get_model("outbound_caldav", "Grant").objects.get(pk=legacy["id"]).source_id == source.pk
    finally:
        MigrationExecutor(connection).migrate([LATEST])
    record = Grant.objects.get(pk=legacy["id"])
    assert (record.source_kind, record.extra_sources, record.access_level) == ("events", [], "read_write")
