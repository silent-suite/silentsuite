from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from queue import Queue
from threading import Event

import pytest
from django.db import connection, connections
from django.utils import timezone
from fastapi import BackgroundTasks

from etebase_server.django import models as native
from etebase_server.fastapi.routers import collection as native_routes
from etebase_server.fastapi.test_list_limits import _add_collection, _uid
from etebase_server.fastapi.test_stoken_commit_order import _wait_for_second_writer, _write
from etebase_server.myauth.models import get_typed_user_model
from etebase_server.outbound_caldav import config, control, dav_store
from etebase_server.outbound_caldav.models import Intent, Resource
from etebase_server.outbound_caldav.schema import (
    BusyAdd,
    BusyPublication,
    Commit,
    CreateGrant,
    FullPublication,
    NativeItem,
    utc_string,
)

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


def scheduler_pair(owner, source, other):
    """Two published scheduler shares that both cover both calendars, one booking into each."""
    now = timezone.now().replace(microsecond=0)
    grants = []
    for destination, extra in ((source, other), (other, source)):
        grant = control.create(
            owner.pk,
            CreateGrant(
                sourceUid=destination.uid, mode="scheduler", label="Synthetic", zone="UTC", busySourceUids=[extra.uid]
            ),
        )["grant"]
        publication = BusyPublication(**fixtures.guard(grant), busy=[], **fixtures.year_window(now))
        grants.append(control.publish(owner.pk, grant["id"], publication)["grant"])
    return now, grants


def test_concurrent_bookings_across_shares_take_one_slot(enabled, monkeypatch):
    owner, source = owner_and_source("synthetic-booking-race")
    now, (first, second) = scheduler_pair(owner, source, _add_collection(owner))
    span = fixtures.slot(now, 3)
    overlapping = (span[0] + timedelta(minutes=30), span[1] + timedelta(minutes=30))
    inserted, release = Event(), Event()
    real_create = Intent.objects.create

    def hold_first(**kwargs):
        intent = real_create(**kwargs)
        if str(intent.grant_id) == first["id"]:
            inserted.set()
            assert release.wait(5)
        return intent

    monkeypatch.setattr(Intent.objects, "create", hold_first)
    with ThreadPoolExecutor(max_workers=1) as pool:
        racing = pool.submit(fixtures.book, first, span)
        try:
            assert inserted.wait(5)
            # The other share decides while the first booking is written but not committed.
            assert fixtures.book(second, overlapping, uid="synthetic-other") == {"status": 503}
        finally:
            release.set()
        results = [racing.result(timeout=5)]
    results.append(fixtures.book(second, overlapping, uid="synthetic-other"))
    assert [result["status"] for result in results] == [201, 409]
    assert Resource.objects.count() == 1


def test_native_write_racing_busy_add_is_refused(enabled):
    owner, source = owner_and_source("synthetic-busy-add-race")
    now, (grant, _) = scheduler_pair(owner, source, _add_collection(owner))
    claimed = fixtures.native_write(source)["uid"]
    current = control.state(owner.pk, grant["id"])["grant"]
    span = fixtures.slot(now, 3)
    interval = [{"start": utc_string(span[0]), "end": utc_string(span[1])}]
    request = BusyAdd(
        **fixtures.guard(current), changed=[{"sourceUid": source.uid, "nativeUid": claimed}], intervals=interval
    )
    written = NativeItem.model_validate(fixtures.wire(_uid("other"))).decoded()
    first_ready, second_ready, release = Queue(), Queue(), Event()

    def native_writer():
        return native_routes.item_bulk_common(
            native_routes.ItemBatchIn(items=[written]), owner, None, source.uid, True, BackgroundTasks()
        )

    def busy_add():
        db = connections["default"]

        def observe_lock(execute, sql, params, many, context):
            if sql == "SELECT pg_advisory_xact_lock(%s, %s)":
                second_ready.put(db.connection.info.backend_pid)
            return execute(sql, params, many, context)

        try:
            with db.execute_wrapper(observe_lock):
                return control.busy_add(owner.pk, grant["id"], request)
        finally:
            db.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_write, native_writer, first_ready, release=release)
        try:
            first_pid = first_ready.get(timeout=5)
            second = pool.submit(busy_add)
            assert _wait_for_second_writer(first_pid, second_ready.get(timeout=5), second)
        finally:
            release.set()
        first.result(timeout=5)
        with pytest.raises(control.ShareError, match="stale"):
            second.result(timeout=5)
    assert control.state(owner.pk, grant["id"])["grant"]["phase"] == "stale"

    current = control.state(owner.pk, grant["id"])["grant"]
    only_claimed = BusyAdd(**fixtures.guard(current), changed=request.model_dump()["changed"], intervals=interval)
    with pytest.raises(control.ShareError, match="stale"):
        control.busy_add(owner.pk, grant["id"], only_claimed)
    both = only_claimed.model_dump()
    both["changed"].append({"sourceUid": source.uid, "nativeUid": written.uid})
    assert control.busy_add(owner.pk, grant["id"], BusyAdd(**both))["grant"]["phase"] == "fresh"
