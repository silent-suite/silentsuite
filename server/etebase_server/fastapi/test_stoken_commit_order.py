"""Collection sync cursors stay safe while PostgreSQL writers overlap."""

import time
from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from threading import Event
from unittest.mock import patch

import pytest
from django.db import connection, connections, transaction
from fastapi import BackgroundTasks

from etebase_server.django import models
from etebase_server.fastapi import test_list_limits
from etebase_server.fastapi.conftest import decode_response, msgpack_post
from etebase_server.fastapi.exceptions import ValidationError
from etebase_server.fastapi.routers import collection as routes
from etebase_server.fastapi.test_list_limits import COLLECTION_PREFIX, _add_collection, _token, _uid

pytestmark = [pytest.mark.postgres_only, pytest.mark.django_db(transaction=True)]
client = test_list_limits.client
WAIT = 10


def _item(uid, revision_uid, etag=None):
    return routes.CollectionItemIn(
        uid=uid,
        version=1,
        etag=etag,
        content=routes.CollectionItemRevisionInOut(uid=revision_uid, meta=b"{}", deleted=False, chunks=[]),
    )


def _list_page(client, listing, headers, collection_type, stoken=None):
    params = {"limit": 1}
    if stoken is not None:
        params["stoken"] = stoken
    if listing == "list_multi":
        response = msgpack_post(
            client,
            f"{COLLECTION_PREFIX}/list_multi/",
            {"collectionTypes": [collection_type]},
            params=params,
            headers=headers,
        )
    else:
        response = client.get(f"{COLLECTION_PREFIX}/", params=params, headers=headers)
    assert response.status_code == 200, response.content
    page = decode_response(response)
    assert len(page["data"]) <= 1
    return page


def _write(write, ready, *, release=None, rollback=False):
    db = connections["default"]
    try:
        if release is None:
            with db.cursor() as cursor:
                cursor.execute("SET statement_timeout = '30s'")
            ready.put(db.connection.info.backend_pid)
            return write()

        # Pause at the end of the actual writer transaction, after its writes.
        method = "rollback" if rollback else "commit"
        finish = getattr(db, method)

        def pause():
            ready.put(db.connection.info.backend_pid)
            released = release.wait(2 * WAIT)
            finish()
            assert released, "timed out waiting to finish the first writer"

        with patch.object(db, method, pause):
            return write()
    finally:
        db.close()


def _wait_for_second_writer(first_pid, second_pid, second):
    deadline = time.monotonic() + WAIT
    with connection.cursor() as cursor:
        while time.monotonic() < deadline:
            if second.done():
                second.result()
                return False
            cursor.execute(
                """
                SELECT %s = ANY(pg_blocking_pids(%s)) AND EXISTS (
                    SELECT 1 FROM pg_locks WHERE pid = %s AND locktype = 'advisory' AND NOT granted
                )
                """,
                [first_pid, second_pid, second_pid],
            )
            if cursor.fetchone()[0]:
                return True
            time.sleep(0.01)
    pytest.fail("the second writer neither finished nor reached the advisory lock")


@pytest.mark.parametrize("listing", ["get", "list_multi"])
@pytest.mark.parametrize("first_change", ["update", "remove", "rollback"])
def test_collection_sync_cursor_follows_commit_order(client, user_factory, listing, first_change):
    owner = user_factory("stoken-order-owner")
    collection = _add_collection(owner)
    member = collection.members.get(user=owner)
    collection_type = bytes(member.collectionType.uid)
    headers = {"Accept": "application/msgpack", "Authorization": f"Token {_token(owner)}"}
    initial = _list_page(client, listing, headers, collection_type)
    assert [entry["item"]["uid"] for entry in initial["data"]] == [collection.uid]
    assert initial["done"] and initial["stoken"]

    updated_revision = _uid("rev")
    items = [_item(collection.uid, updated_revision, etag=collection.etag)]
    if first_change == "rollback":
        items.append(_item(collection.uid, _uid("rev"), etag=collection.etag))

    def update():
        routes.item_bulk_common(routes.ItemBatchIn(items=items), owner, None, collection.uid, True, BackgroundTasks())

    def first_write():
        if first_change == "remove":
            member.revoke()
        elif first_change == "rollback":
            with pytest.raises(ValidationError) as exc:
                update()
            assert exc.value.code == "item_failed"
            assert [error.code for error in exc.value.errors] == ["wrong_etag"]
        else:
            update()

    new_uid, new_revision = _uid("col"), _uid("rev")
    new_collection = routes.CollectionIn(
        item=_item(new_uid, new_revision), collectionType=collection_type, collectionKey=b"\x01" * 32
    )
    first_ready, second_ready, release = Queue(), Queue(), Event()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_write, first_write, first_ready, release=release, rollback=first_change == "rollback")
        try:
            first_pid = first_ready.get(timeout=WAIT)
            second = pool.submit(_write, lambda: routes._create(new_collection, owner), second_ready)
            second_pid = second_ready.get(timeout=WAIT)
            waited = _wait_for_second_writer(first_pid, second_pid, second)
            pages = [_list_page(client, listing, headers, collection_type, initial["stoken"])]
        finally:
            release.set()
        first.result(timeout=WAIT)
        second.result(timeout=WAIT)

    for _ in range(3):
        stoken = pages[-1]["stoken"]
        assert stoken
        page = _list_page(client, listing, headers, collection_type, stoken)
        pages.append(page)
        if not page["data"]:
            assert page["done"] and page["stoken"] == stoken
            assert not page.get("removedMemberships")
            break
    else:
        pytest.fail("did not reach the terminal empty page")

    changes = [(entry["item"]["uid"], entry["item"]["content"]["uid"]) for page in pages for entry in page["data"]]
    expected = [(new_uid, new_revision)]
    if first_change == "update":
        expected.insert(0, (collection.uid, updated_revision))
    assert changes == expected
    removed = [entry["uid"] for page in pages for entry in (page.get("removedMemberships") or [])]
    assert removed == ([collection.uid] if first_change == "remove" else [])
    assert waited, "the second writer must wait for the first writer's transaction to finish"


def test_stoken_sequence_uses_cache_one():
    with connection.cursor() as cursor:
        cursor.execute(
            """
            SELECT cache_size FROM pg_sequences
            WHERE to_regclass(format('%%I.%%I', schemaname, sequencename)) = pg_get_serial_sequence(%s, 'id')::regclass
            """,
            [models.Stoken._meta.db_table],
        )
        assert cursor.fetchone() == (1,)


def test_stoken_writer_rejects_nested_transaction():
    with transaction.atomic(), pytest.raises(RuntimeError, match="require an outermost transaction"):
        with models.stoken_write_transaction():
            pytest.fail("nested writer entered")
