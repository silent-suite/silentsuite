from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from threading import Event

import pytest
from django.db import connection, connections
from fastapi import BackgroundTasks

from etebase_server.django import models as native
from etebase_server.fastapi.routers import collection as native_routes
from etebase_server.fastapi.test_list_limits import _add_collection, _uid
from etebase_server.fastapi.test_stoken_commit_order import _wait_for_second_writer, _write
from etebase_server.myauth.models import get_typed_user_model
from etebase_server.outbound_caldav import config, control, dav_store
from etebase_server.outbound_caldav.models import Intent
from etebase_server.outbound_caldav.schema import Commit, CreateGrant, FullPublication, NativeItem

from . import test_persistence as fixtures

pytestmark = [pytest.mark.postgres_only, pytest.mark.django_db(transaction=True)]
User = get_typed_user_model()


@pytest.fixture
def enabled(settings):
    settings.ETEBASE_OUTBOUND_CALDAV_ENABLED = True
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = fixtures.ORIGIN


def owner_and_source(name):
    owner = User.objects.create_user(username=name, password=None)
    return owner, _add_collection(owner)


def published(owner, source):
    grant = control.create(
        owner.pk, CreateGrant(sourceUid=source.uid, mode="full", label="Synthetic", zone="UTC")
    )["grant"]
    return control.publish(
        owner.pk, grant["id"], FullPublication(**fixtures.guard(grant), full=[])
    )["grant"]


def test_database_wide_bound_is_serialized_across_connections(enabled, monkeypatch):
    first_owner, first_source = owner_and_source("synthetic-first")
    second_owner, second_source = owner_and_source("synthetic-second")
    grant_a, grant_b = published(first_owner, first_source), published(second_owner, second_source)
    monkeypatch.setattr(config, "MAX_PENDING", 1)
    first_inserted, allow_first_commit = Event(), Event()
    real_create = Intent.objects.create
    first_pid = Queue()

    def hold_first(**kwargs):
        intent = real_create(**kwargs)
        if str(intent.grant_id) == grant_a["id"]:
            first_pid.put(connections["default"].connection.info.backend_pid)
            first_inserted.set()
            assert allow_first_commit.wait(5)
        return intent

    monkeypatch.setattr(Intent.objects, "create", hold_first)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(fixtures.do_stage, grant_a, fixtures.ics(), create=True)
        try:
            assert first_inserted.wait(5)
            connection.ensure_connection()
            assert first_pid.get(timeout=2) != connection.connection.info.backend_pid
            assert fixtures.do_stage(grant_b, fixtures.ics(), create=True) == {"status": 503}
            # Native SQL reads remain available while grant A's insert is open.
            assert native.Collection.objects.get(pk=first_source.pk).stoken == grant_a["sourceToken"]
            assert native.CollectionItemRevision.objects.get(item=first_source.main_item, current=True).uid
        finally:
            allow_first_commit.set()
        assert first.result(timeout=5)["status"] == 102
    assert fixtures.do_stage(grant_b, fixtures.ics(), create=True) == {"status": 503}
    assert Intent.objects.count() == 1


def test_real_global_limit_across_grants_leaves_native_reads_available(enabled):
    owners = [owner_and_source(f"synthetic-capacity-{index}") for index in range(3)]
    grants = [published(owner, source) for owner, source in owners for _ in range(2)]
    for index in range(config.MAX_PENDING):
        uid = f"synthetic-{index}"
        staged = fixtures.do_stage(
            grants[index % len(grants)], fixtures.ics(uid=uid), href=f"{uid}.ics", uid=uid, create=True
        )
        assert staged["status"] == 102
    assert fixtures.do_stage(grants[-1], fixtures.ics(), create=True) == {"status": 503}
    assert Intent.objects.filter(status=102).count() == 32
    for _, source in owners:
        assert native.Collection.objects.get(pk=source.pk).stoken
        assert native.CollectionItemRevision.objects.get(item=source.main_item, current=True).uid


def test_native_writer_waits_and_stale_guard_preserves_native_winner(enabled):
    owner, source = owner_and_source("synthetic-stoken-lock")
    grant = published(owner, source)
    staged = fixtures.do_stage(grant, fixtures.ics(), create=True)
    target = _uid("item")
    request = Commit(**fixtures.guard(grant), item=fixtures.wire(target))
    written = NativeItem.model_validate(fixtures.wire(_uid("other"))).decoded()
    first_ready, second_ready, release = Queue(), Queue(), Event()

    def owner_commit():
        return control.commit(owner.pk, grant["id"], staged["intentId"], request)

    def ordinary_commit():
        db = connections["default"]

        def observe_lock(execute, sql, params, many, context):
            if sql == "SELECT pg_advisory_xact_lock(%s, %s)":
                # The native queryset dependency closes old connections before
                # the transaction. Observe the session issuing the lock query.
                with db.cursor() as cursor:
                    cursor.execute("SET LOCAL statement_timeout = '30s'")
                second_ready.put((db.connection.info.backend_pid, db.connection))
            return execute(sql, params, many, context)

        try:
            with db.execute_wrapper(observe_lock):
                return native_routes.item_bulk_common(
                    native_routes.ItemBatchIn(items=[written]), owner, None, source.uid, True, BackgroundTasks()
                )
        finally:
            db.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_write, owner_commit, first_ready, release=release)
        try:
            first_pid = first_ready.get(timeout=5)
            second = pool.submit(ordinary_commit)
            second_pid, second_connection = second_ready.get(timeout=5)
            assert first_pid != second_pid
            assert _wait_for_second_writer(first_pid, second_pid, second)
            assert not native.CollectionItem.objects.filter(collection=source, uid=target).exists()
        finally:
            release.set()
        assert first.result(timeout=5)[0] == {"committed": True}
        second.result(timeout=5)
    assert second_connection.closed
    first_revision = source.items.get(uid=target).content
    other_revision = source.items.get(uid=written.uid).content
    assert first_revision.stoken_id < other_revision.stoken_id
    assert dav_store.result(grant["id"], staged["intentId"])["status"] == 201
    assert control.commit(owner.pk, grant["id"], staged["intentId"], request) == ({"committed": True}, None)

    stale_grant = control.state(owner.pk, grant["id"])["grant"]
    bindings = [
        {"href": fixtures.EVENT_NAME, "nativeUid": target, "nativeEtag": first_revision.uid, "ics": fixtures.ics()},
        {
            "href": "synthetic-other.ics",
            "nativeUid": written.uid,
            "nativeEtag": other_revision.uid,
            "ics": fixtures.ics(uid="synthetic-other"),
        },
    ]
    grant = control.publish(
        owner.pk, grant["id"], FullPublication(**fixtures.guard(stale_grant), full=bindings)
    )["grant"]
    etag = next(r["etag"] for r in dav_store.snapshot(grant["id"])["resources"] if r["href"] == fixtures.EVENT_NAME)
    proposed = fixtures.do_stage(grant, fixtures.ics(summary="New synthetic text"), etag=etag)
    assert proposed["status"] == 102
    ahead = NativeItem.model_validate(fixtures.wire(target, first_revision.uid)).decoded()
    native_routes.item_bulk_common(
        native_routes.ItemBatchIn(items=[ahead]), owner, None, source.uid, True, BackgroundTasks()
    )
    rejected = Commit(**fixtures.guard(grant), item=fixtures.wire(target, first_revision.uid))
    with pytest.raises(control.ShareError, match="stale"):
        control.commit(owner.pk, grant["id"], proposed["intentId"], rejected)
    assert source.items.get(uid=target).content.uid == ahead.content.uid
