"""Collection-list convergence and multi-address-book safety regressions."""

from unittest.mock import MagicMock

import pytest
from playhouse.sqlite_ext import SqliteExtDatabase

from silentsuite_bridge.local_cache import (
    _ensure_cache_tables,
    Collection,
    CollectionIntegrityError,
    Etebase,
    SessionSuperseded,
    db,
    models,
)


def _database(path):
    database = SqliteExtDatabase(str(path), pragmas={"foreign_keys": 1})
    db.database_proxy.initialize(database)
    database.create_tables(
        [
            models.Config,
            models.User,
            models.CollectionEntity,
            models.ItemEntity,
            models.HrefMapper,
            models.DavChange,
            models.DavRevision,
            models.DavSyncToken,
            models.DavUnresolvedItem,
            models.SchemaMigration,
        ]
    )
    models.Config.create(db_version=1)
    models.SchemaMigration.create(name="dav-revision-v1", applied_at=0)
    _ensure_cache_tables(database)
    return database


def _service(database, user, collection_manager):
    account = MagicMock()
    account.get_collection_manager.return_value = collection_manager
    service = Etebase.__new__(Etebase)
    service.etebase = account
    service.username = user.username
    service._database = database
    service.stored_session = "fake"
    service.user = user
    return service


def _remote_collection(uid, *, stoken, name="Contacts"):
    collection = MagicMock()
    collection.uid = uid
    collection.stoken = stoken
    collection.deleted = False
    collection.meta = {"name": name}
    return collection


def test_superseded_session_cannot_apply_collection_page_or_token(tmp_path):
    database = _database(tmp_path / "superseded-collection-page.sqlite")
    user = models.User.create(username="books@example.test", stoken="before")
    manager = MagicMock()
    manager.cache_save.return_value = b"collection-cache"
    manager.list.return_value = MagicMock(
        data=[_remote_collection("replacement", stoken="remote")],
        removed_memberships=[],
        done=True,
        stoken="after",
    )
    service = _service(database, user, manager)
    guard = MagicMock()
    guard.__enter__.return_value = False
    guard.__exit__.return_value = False
    service._session_guard = lambda: guard

    with pytest.raises(SessionSuperseded):
        service.sync_collection_list()

    assert models.User.get_by_id(user.id).stoken == "before"
    assert models.CollectionEntity.select().count() == 0


def test_paginated_collection_list_adds_second_address_book_without_hiding_first(tmp_path):
    database = _database(tmp_path / "collection-list.sqlite")
    user = models.User.create(username="books@example.test", stoken="before")
    models.CollectionEntity.create(
        local_user=user,
        uid="contacts-a",
        eb_col=b"existing-cache",
    )
    first = _remote_collection("contacts-a", stoken="a-2", name="Contacts")
    second = _remote_collection("contacts-b", stoken="b-1", name="Contacts")
    page_one = MagicMock(
        data=[first],
        removed_memberships=[],
        done=False,
        stoken="page-one",
    )
    page_two = MagicMock(
        data=[second],
        removed_memberships=[],
        done=True,
        stoken="page-two",
    )
    manager = MagicMock()
    manager.list.side_effect = [page_one, page_two]
    manager.cache_save.side_effect = [b"first-cache", b"second-cache"]
    service = _service(database, user, manager)

    service.sync_collection_list()

    collections = {
        row.uid: row
        for row in models.CollectionEntity.select().where(
            models.CollectionEntity.local_user == user
        )
    }
    assert set(collections) == {"contacts-a", "contacts-b"}
    assert all(not row.deleted for row in collections.values())
    assert models.User.get_by_id(user.id).stoken == "page-two"
    assert manager.list.call_count == 2


@pytest.mark.parametrize(
    ("verify", "deleted"),
    [
        (MagicMock(return_value=False), False),
        (MagicMock(side_effect=RuntimeError("mac check failed")), False),
        (MagicMock(return_value=False), True),
    ],
    ids=["returns-false", "raises", "labelled-deleted"],
)
def test_collection_failing_integrity_check_stops_list_and_keeps_local_state(tmp_path, verify, deleted):
    database = _database(tmp_path / "collection-integrity.sqlite")
    user = models.User.create(username="books@example.test", stoken="before")
    existing = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-a",
        eb_col=b"existing-cache",
    )
    pending_item = models.ItemEntity.create(
        collection=existing,
        uid="pending-contact",
        eb_item=b"pending-item",
        dirty=True,
    )
    honest = _remote_collection("contacts-b", stoken="b-1")
    failing = _remote_collection("contacts-a", stoken="a-2")
    failing.verify = verify
    failing.deleted = deleted
    manager = MagicMock()
    manager.list.return_value = MagicMock(
        data=[honest, failing],
        removed_memberships=[],
        done=True,
        stoken="after",
    )
    manager.cache_save.return_value = b"unverified-cache"
    service = _service(database, user, manager)

    with pytest.raises(CollectionIntegrityError):
        service.sync_collection_list()

    assert models.User.get_by_id(user.id).stoken == "before"
    assert models.CollectionEntity.get_by_id(existing.id).eb_col == b"existing-cache"
    assert not models.CollectionEntity.select().where(
        models.CollectionEntity.uid == "contacts-b"
    ).exists()
    assert models.ItemEntity.get_by_id(pending_item.id).dirty is True


def test_retained_collection_failing_integrity_check_is_not_uploaded_or_served(tmp_path):
    database = _database(tmp_path / "retained-integrity.sqlite")
    user = models.User.create(username="books@example.test", stoken="before")
    retained = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-a",
        eb_col=b"retained-cache",
        dirty=True,
    )
    failing = _remote_collection("contacts-a", stoken="a-1")
    failing.verify.return_value = False
    manager = MagicMock()
    manager.cache_load.return_value = failing
    service = _service(database, user, manager)

    with pytest.raises(CollectionIntegrityError):
        service.push_collection_list()
    with pytest.raises(CollectionIntegrityError):
        Collection(manager, retained)

    manager.upload.assert_not_called()
    persisted = models.CollectionEntity.get_by_id(retained.id)
    assert persisted.dirty is True
    assert persisted.eb_col == b"retained-cache"


def test_remote_tombstone_preserves_pending_child_for_restoration(tmp_path):
    database = _database(tmp_path / "remote-tombstone-pending.sqlite")
    user = models.User.create(username="books@example.test", stoken="before")
    collection = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-pending",
        eb_col=b"local-collection-cache",
    )
    pending_item = models.ItemEntity.create(
        collection=collection,
        uid="pending-contact",
        eb_item=b"pending-item",
        dirty=True,
    )
    models.HrefMapper.create(content=pending_item, href="pending-contact.vcf")
    tombstone = _remote_collection("contacts-pending", stoken="remote-tombstone")
    tombstone.deleted = True
    manager = MagicMock()
    manager.list.return_value = MagicMock(
        data=[tombstone],
        removed_memberships=[],
        done=True,
        stoken="after-tombstone",
    )
    manager.cache_save.return_value = b"remote-tombstone-cache"
    service = _service(database, user, manager)

    service.sync_collection_list()

    persisted = models.CollectionEntity.get_by_id(collection.id)
    assert persisted.deleted is False
    assert persisted.dirty is True
    assert persisted.eb_col == b"local-collection-cache"
    assert models.ItemEntity.get_by_id(pending_item.id).dirty is True


def test_removed_membership_tombstones_only_exact_collection(tmp_path):
    database = _database(tmp_path / "removed-membership.sqlite")
    user = models.User.create(username="books@example.test", stoken="before")
    keep = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-keep",
        eb_col=b"keep-cache",
    )
    retired = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-retired",
        eb_col=b"retired-cache",
    )
    keep_item = models.ItemEntity.create(
        collection=keep,
        uid="keep-contact",
        eb_item=b"keep-item",
    )
    retired_item = models.ItemEntity.create(
        collection=retired,
        uid="retired-contact",
        eb_item=b"retired-item",
    )
    models.HrefMapper.create(content=keep_item, href="keep-contact.vcf")
    models.HrefMapper.create(content=retired_item, href="retired-contact.vcf")
    models.DavUnresolvedItem.create(
        collection=retired,
        remote_uid="remote-retired",
        eb_item=b"unresolved-item",
    )
    page = MagicMock(
        data=[],
        removed_memberships=["contacts-retired"],
        done=True,
        stoken="after-removal",
    )
    manager = MagicMock()
    manager.list.return_value = page
    service = _service(database, user, manager)

    service.sync_collection_list()

    assert models.CollectionEntity.get_by_id(keep.id).deleted is False
    assert models.ItemEntity.get_by_id(keep_item.id).deleted is False
    assert models.HrefMapper.get_by_id(keep_item.id).href == "keep-contact.vcf"
    assert models.CollectionEntity.get_by_id(retired.id).deleted is True
    assert models.ItemEntity.get_or_none(models.ItemEntity.id == retired_item.id) is None
    assert models.DavUnresolvedItem.select().where(
        models.DavUnresolvedItem.collection == retired
    ).count() == 0


def test_removed_membership_preserves_pending_item_and_marks_collection_dirty(
    tmp_path, monkeypatch,
):
    database = _database(tmp_path / "pending-removed-membership.sqlite")
    lock_types = []
    original_atomic = database.atomic

    def tracked_atomic(*args, **kwargs):
        lock_types.append(
            (
                args[0] if args else kwargs.get("lock_type"),
                database.in_transaction(),
            )
        )
        return original_atomic(*args, **kwargs)

    monkeypatch.setattr(database, "atomic", tracked_atomic)
    user = models.User.create(username="books@example.test", stoken="before")
    collection = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-pending",
        eb_col=b"collection-cache",
    )
    pending_item = models.ItemEntity.create(
        collection=collection,
        uid="pending-contact",
        eb_item=b"pending-item",
        dirty=True,
        deleted=True,
    )
    models.HrefMapper.create(content=pending_item, href="pending-contact.vcf")
    manager = MagicMock()
    manager.list.return_value = MagicMock(
        data=[],
        removed_memberships=["contacts-pending"],
        done=True,
        stoken="after-removal",
    )
    service = _service(database, user, manager)

    service.sync_collection_list()

    persisted_collection = models.CollectionEntity.get_by_id(collection.id)
    assert persisted_collection.deleted is False
    assert persisted_collection.dirty is True
    assert models.ItemEntity.get_by_id(pending_item.id).dirty is True
    assert models.HrefMapper.get_by_id(pending_item.id).href == "pending-contact.vcf"
    assert ("IMMEDIATE", False) in lock_types


def test_reshared_collection_after_removed_membership_pulls_items_from_start(tmp_path):
    """#1191: a collection shared again after removal must not resume its old
    item token, or items unchanged since the removal are never fetched again."""
    database = _database(tmp_path / "reshared-membership.sqlite")
    user = models.User.create(username="books@example.test", stoken="before")
    shared = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-shared",
        eb_col=b"shared-cache",
        stoken="col-1",
        local_stoken="items-before-removal",
    )
    item = models.ItemEntity.create(
        collection=shared, uid="shared-contact", eb_item=b"shared-item"
    )
    models.HrefMapper.create(content=item, href="shared-contact.vcf")
    other = models.CollectionEntity.create(
        local_user=user,
        uid="contacts-other",
        eb_col=b"other-cache",
        stoken="other-1",
        local_stoken="other-items",
    )
    manager = MagicMock()
    manager.list.side_effect = [
        MagicMock(
            data=[],
            removed_memberships=["contacts-shared"],
            done=True,
            stoken="after-removal",
        ),
        MagicMock(
            data=[
                _remote_collection("contacts-shared", stoken="col-2"),
                _remote_collection("contacts-other", stoken="other-2", name="Other"),
            ],
            removed_memberships=[],
            done=True,
            stoken="after-reshare",
        ),
    ]
    manager.cache_save.side_effect = [b"reshared-cache", b"other-refreshed"]
    service = _service(database, user, manager)

    service.sync_collection_list()
    removed = models.CollectionEntity.get_by_id(shared.id)
    assert removed.deleted is True
    assert models.ItemEntity.get_or_none(models.ItemEntity.id == item.id) is None

    service.sync_collection_list()

    revived = models.CollectionEntity.get_by_id(shared.id)
    assert revived.deleted is False
    assert revived.stoken == "col-2"
    assert revived.local_stoken is None, "revived collection must pull all items again"
    refreshed = models.CollectionEntity.get_by_id(other.id)
    assert refreshed.stoken == "other-2"
    assert refreshed.local_stoken == "other-items", "a live collection keeps its item token"


def test_full_sync_snapshots_collection_list_before_nested_connection_phases(tmp_path):
    database = _database(tmp_path / "full-sync-connection-lifecycle.sqlite")
    user = models.User.create(username="books@example.test")
    manager = MagicMock()
    remote_collections = {}
    for uid in ("calendar-a", "calendar-b"):
        remote = _remote_collection(uid, stoken=f"{uid}-stoken", name=uid)
        envelope = uid.encode()
        remote_collections[envelope] = remote
        models.CollectionEntity.create(
            local_user=user,
            uid=uid,
            eb_col=envelope,
        )
    manager.cache_load.side_effect = remote_collections.__getitem__
    service = _service(database, user, manager)
    service.sync_collection_list = MagicMock()
    pushed = []
    pulled = []

    def push_collection(uid):
        with db.database_proxy.connection_context():
            models.CollectionEntity.get(local_user=user, uid=uid)
            pushed.append(uid)

    def pull_collection(uid):
        with db.database_proxy.connection_context():
            models.CollectionEntity.get(local_user=user, uid=uid)
            pulled.append(uid)

    service.push_collection = push_collection
    service.pull_collection = pull_collection

    service.sync()

    assert pushed == ["calendar-a", "calendar-b"]
    assert pulled == ["calendar-a", "calendar-b"]


def test_collection_item_iteration_does_not_leak_transaction_to_consumer(tmp_path):
    database = _database(tmp_path / "collection-item-list-lifecycle.sqlite")
    user = models.User.create(username="books@example.test")
    cache_collection = models.CollectionEntity.create(
        local_user=user,
        uid="calendar-a",
        eb_col=b"collection-envelope",
    )
    models.ItemEntity.create(
        collection=cache_collection,
        uid="event-a",
        eb_item=b"item-envelope",
    )
    remote_collection = _remote_collection(
        "calendar-a", stoken="calendar-a-stoken", name="calendar-a"
    )
    item_manager = MagicMock()
    item_manager.cache_load.return_value = MagicMock(
        uid="remote-event-a",
        meta={"name": "event-a"},
    )
    manager = MagicMock()
    manager.cache_load.return_value = remote_collection
    manager.get_item_manager.return_value = item_manager
    collection = Collection(manager, cache_collection)

    for _item in collection.list():
        assert database.in_transaction() is False
