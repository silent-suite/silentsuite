"""Tests for the local Etebase cache layer."""

import logging
import os
import stat
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import peewee as pw
import pytest
import vobject

import silentsuite_bridge.local_cache as local_cache_module
from silentsuite_bridge import config
from silentsuite_bridge.local_cache import (
    Collection,
    Etebase,
    Item,
    SessionSuperseded,
    cache_server_identity,
    clear_cached_user,
    db,
    models,
)
from silentsuite_bridge.local_cache.models import (
    CollectionEntity,
    DavChange,
    HrefMapper,
    ItemEntity,
    User,
)
from silentsuite_bridge.privacy_logging import BoundedDiagnosticError
from silentsuite_bridge.radicale.creds import Credentials
from silentsuite_bridge.radicale.etesync_cache import EteSyncCache
from tests.conftest import (
    SAMPLE_VCALENDAR_VEVENT,
    SAMPLE_VCARD,
    _make_mock_collection,
    _make_mock_item,
)

# ---------------------------------------------------------------------------
# Model CRUD
# ---------------------------------------------------------------------------


class TestCollectionEntityCRUD:
    """Test CollectionEntity model operations."""

    def test_create_collection_entity(self, mem_db, user):
        col = CollectionEntity.create(
            local_user=user,
            uid="col-001",
            eb_col=b"blob",
            stoken="st-1",
        )
        assert col.uid == "col-001"
        assert col.deleted is False
        assert col.dirty is False
        assert col.new is False

    def test_unique_constraint(self, mem_db, user):
        CollectionEntity.create(local_user=user, uid="col-dup", eb_col=b"a")
        with pytest.raises(Exception):
            CollectionEntity.create(local_user=user, uid="col-dup", eb_col=b"b")

    def test_delete_collection_cascades_items(self, mem_db, user):
        col = CollectionEntity.create(local_user=user, uid="col-cas", eb_col=b"a")
        item = ItemEntity.create(collection=col, uid="item-1", eb_item=b"b")
        HrefMapper.create(content=item, href="item-1.ics")

        col.delete_instance(recursive=True)
        assert ItemEntity.select().count() == 0
        assert HrefMapper.select().count() == 0

    def test_list_non_deleted_collections(self, mem_db, user):
        CollectionEntity.create(local_user=user, uid="alive", eb_col=b"a")
        CollectionEntity.create(local_user=user, uid="dead", eb_col=b"b", deleted=True)

        alive = list(user.collections.where(~CollectionEntity.deleted))
        assert len(alive) == 1
        assert alive[0].uid == "alive"


class TestItemEntityCRUD:
    """Test ItemEntity model operations."""

    def test_create_item(self, mem_db, user):
        col = CollectionEntity.create(local_user=user, uid="col-1", eb_col=b"a")
        item = ItemEntity.create(collection=col, uid="item-1", eb_item=b"data")
        assert item.uid == "item-1"
        assert item.dirty is False

    def test_dirty_flag(self, mem_db, user):
        col = CollectionEntity.create(local_user=user, uid="col-1", eb_col=b"a")
        item = ItemEntity.create(collection=col, uid="item-1", eb_item=b"data")
        item.dirty = True
        item.save()

        refreshed = ItemEntity.get_by_id(item.id)
        assert refreshed.dirty is True

    def test_list_dirty_items(self, mem_db, user):
        col = CollectionEntity.create(local_user=user, uid="col-1", eb_col=b"a")
        ItemEntity.create(collection=col, uid="clean", eb_item=b"a")
        ItemEntity.create(collection=col, uid="dirty", eb_item=b"b", dirty=True)
        ItemEntity.create(collection=col, uid="new", eb_item=b"c", new=True)

        dirty = list(col.items.where(ItemEntity.dirty | ItemEntity.new))
        assert len(dirty) == 2


class TestHrefMapper:
    """Test HrefMapper operations."""

    def test_create_href_mapper(self, mem_db, user):
        col = CollectionEntity.create(local_user=user, uid="col-1", eb_col=b"a")
        item = ItemEntity.create(collection=col, uid="item-1", eb_item=b"data")
        mapper = HrefMapper.create(content=item, href="item-1.ics")
        assert mapper.href == "item-1.ics"

    def test_lookup_by_href(self, mem_db, user):
        col = CollectionEntity.create(local_user=user, uid="col-1", eb_col=b"a")
        item = ItemEntity.create(collection=col, uid="item-1", eb_item=b"data")
        HrefMapper.create(content=item, href="lookup.ics")

        found = (
            HrefMapper.select(HrefMapper, ItemEntity)
            .join(ItemEntity)
            .where(
                (HrefMapper.href == "lookup.ics")
                & (ItemEntity.collection == col)
            )
            .get()
        )
        assert found.content.uid == "item-1"

    def test_get_or_create(self, mem_db, user):
        col = CollectionEntity.create(local_user=user, uid="col-1", eb_col=b"a")
        item = ItemEntity.create(collection=col, uid="item-1", eb_item=b"data")

        mapper, created = HrefMapper.get_or_create(
            content=item, defaults={"href": "new.ics"}
        )
        assert created is True
        assert mapper.href == "new.ics"

        mapper2, created2 = HrefMapper.get_or_create(
            content=item, defaults={"href": "other.ics"}
        )
        assert created2 is False
        assert mapper2.href == "new.ics"


class TestClearCachedUser:
    """Test session-independent per-user cache deletion."""

    @staticmethod
    def _seed_user(username):
        user = User.create(username=username)
        col = CollectionEntity.create(local_user=user, uid=f"{username}-col", eb_col=b"a")
        item = ItemEntity.create(collection=col, uid=f"{username}-item", eb_item=b"b")
        HrefMapper.create(content=item, href=f"{username}.ics")
        return user

    def test_clear_cached_user_deletes_only_selected_user(self, mem_db):
        self._seed_user("alice@example.com")
        self._seed_user("bob@example.com")

        assert clear_cached_user("alice@example.com") is True

        assert User.get_or_none(User.username == "alice@example.com") is None
        bob = User.get(User.username == "bob@example.com")
        assert bob.collections.count() == 1
        assert ItemEntity.select().join(CollectionEntity).where(
            CollectionEntity.local_user == bob
        ).count() == 1
        assert HrefMapper.select().count() == 1

    def test_clear_cached_user_missing_is_idempotent(self, mem_db):
        self._seed_user("bob@example.com")

        assert clear_cached_user("ghost@example.com") is False
        assert User.get_or_none(User.username == "bob@example.com") is not None

    def test_clear_cached_user_serializes_proxy_initialization(self, monkeypatch):
        active = 0
        max_active = 0
        state_lock = threading.Lock()

        def clear(_username, _db_path=None):
            nonlocal active, max_active
            with state_lock:
                active += 1
                max_active = max(max_active, active)
            time.sleep(0.02)
            with state_lock:
                active -= 1
            return True

        monkeypatch.setattr(local_cache_module, "_clear_cached_user_locked", clear)
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(clear_cached_user, ["alice", "bob"]))

        assert results == [True, True]
        assert max_active == 1

    def test_clear_cached_user_rolls_back_partial_deletion(self, mem_db, monkeypatch):
        self._seed_user("alice@example.com")
        original_execute_sql = mem_db.execute_sql

        def fail_item_delete(sql, *args, **kwargs):
            if sql.startswith('DELETE FROM "itementity"'):
                raise RuntimeError("injected deletion failure")
            return original_execute_sql(sql, *args, **kwargs)

        monkeypatch.setattr(mem_db, "execute_sql", fail_item_delete)
        with pytest.raises(RuntimeError, match="injected deletion failure"):
            clear_cached_user("alice@example.com")

        assert User.get_or_none(User.username == "alice@example.com") is not None
        assert CollectionEntity.select().count() == 1
        assert ItemEntity.select().count() == 1
        assert HrefMapper.select().count() == 1

    def test_startup_reconciliation_clears_only_unconfigured_cache_users(self, mem_db):
        self._seed_user("kept@example.com")
        self._seed_user("orphaned@example.com")

        with patch.object(mem_db, "close", return_value=False):
            cleared = local_cache_module.clear_unconfigured_cached_users(
                ["kept@example.com"]
            )

            assert cleared == 1
            assert User.get_or_none(User.username == "kept@example.com") is not None
            assert User.get_or_none(User.username == "orphaned@example.com") is None


# ---------------------------------------------------------------------------
# Collection wrapper
# ---------------------------------------------------------------------------


class TestCollectionWrapper:
    """Test the local_cache.Collection wrapper."""

    @staticmethod
    def _simple_col_mgr(mock_col):
        """Create a simple col_mgr mock that returns mock_col from cache_load."""
        mgr = MagicMock()
        mgr.cache_load.return_value = mock_col
        mgr.cache_save.return_value = b"saved"
        return mgr

    def test_uid(self, mem_db, user):
        mock_col = _make_mock_collection("col-uid-1", "etebase.vevent")
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-uid-1", eb_col=b"\x00" * 8
        )
        col = Collection(mgr, cache_col)
        assert col.uid == "col-uid-1"

    def test_col_type(self, mem_db, user):
        mock_col = _make_mock_collection("col-1", "etebase.vcard")
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )
        col = Collection(mgr, cache_col)
        assert col.col_type == "etebase.vcard"

    def test_read_only_reflects_shared_collection_access_level(self, mem_db, user):
        mock_col = _make_mock_collection("shared-col", "etebase.vevent")
        mock_col.access_level = 1
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="shared-col", eb_col=b"\x00" * 8
        )

        col = Collection(mgr, cache_col)

        assert col.read_only is True

    def test_read_write_shared_collection_is_not_read_only(self, mem_db, user):
        mock_col = _make_mock_collection("shared-rw-col", "etebase.vevent")
        mock_col.access_level = 0
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="shared-rw-col", eb_col=b"\x00" * 8
        )

        col = Collection(mgr, cache_col)

        assert col.read_only is False

    def test_meta(self, mem_db, user):
        mock_col = _make_mock_collection("col-1", "etebase.vevent", meta={"name": "My Cal"})
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )
        col = Collection(mgr, cache_col)
        assert col.meta["name"] == "My Cal"

    def test_stoken(self, mem_db, user):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8,
            local_stoken="stoken-abc",
        )
        col = Collection(mgr, cache_col)
        assert col.stoken == "stoken-abc"

    def test_delete_marks_dirty(self, mem_db, user):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )
        col = Collection(mgr, cache_col)
        col.delete()

        # Check the in-memory cache_col (delete() sets fields and saves)
        assert col.cache_col.deleted is True
        assert col.cache_col.dirty is True

    def test_update_meta_marks_dirty(self, mem_db, user):
        mock_col = _make_mock_collection(
            "col-1", "etebase.vevent", meta={"name": "Old", "color": "#000000"}
        )
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )
        col = Collection(mgr, cache_col)

        col.update_meta({"name": "New", "color": "#00FF00"})

        refreshed = CollectionEntity.get_by_id(cache_col.id)
        assert mock_col.meta == {"name": "New", "color": "#00FF00"}
        assert refreshed.eb_col == b"saved"
        assert refreshed.dirty is True

    def test_stale_meta_update_cannot_restore_removed_collection(self, mem_db, user):
        stale_remote = _make_mock_collection(
            "col-1", "etebase.vevent", meta={"name": "Old"}
        )
        mgr = self._simple_col_mgr(stale_remote)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"old-envelope"
        )
        col = Collection(mgr, cache_col)
        (
            CollectionEntity.update(deleted=True, eb_col=b"removed-envelope")
            .where(CollectionEntity.id == cache_col.id)
            .execute()
        )

        with pytest.raises(RuntimeError, match="collection is unavailable"):
            col.update_meta({"name": "Stale Update"})

        refreshed = CollectionEntity.get_by_id(cache_col.id)
        assert refreshed.deleted is True
        assert refreshed.eb_col == b"removed-envelope"

    def test_stale_collection_delete_preserves_current_remote_envelope(
        self, mem_db, user,
    ):
        stale_remote = _make_mock_collection("col-1", "etebase.vevent")
        mgr = self._simple_col_mgr(stale_remote)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"old-envelope"
        )
        col = Collection(mgr, cache_col)
        (
            CollectionEntity.update(eb_col=b"current-envelope")
            .where(CollectionEntity.id == cache_col.id)
            .execute()
        )

        col.delete()

        refreshed = CollectionEntity.get_by_id(cache_col.id)
        assert refreshed.deleted is True
        assert refreshed.dirty is True
        assert refreshed.eb_col == b"current-envelope"

    def test_list_items(self, mem_db, user, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mgr = MagicMock()
        mgr.cache_load.return_value = mock_col
        mgr.get_item_manager.return_value = mock_item_mgr

        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )

        mock_item = _make_mock_item("item-1", SAMPLE_VCALENDAR_VEVENT)
        eb_blob = mock_item_mgr.cache_save(mock_item)
        ItemEntity.create(collection=cache_col, uid="item-1", eb_item=eb_blob)

        col = Collection(mgr, cache_col)
        items = list(col.list())
        assert len(items) == 1

    def test_get_item(self, mem_db, user, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mgr = MagicMock()
        mgr.cache_load.return_value = mock_col
        mgr.get_item_manager.return_value = mock_item_mgr

        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )

        mock_item = _make_mock_item("item-1", SAMPLE_VCALENDAR_VEVENT)
        eb_blob = mock_item_mgr.cache_save(mock_item)
        ItemEntity.create(collection=cache_col, uid="item-1", eb_item=eb_blob)

        col = Collection(mgr, cache_col)
        item = col.get("item-1")
        assert item is not None
        assert item.uid == "item-1"

    def test_get_nonexistent_item(self, mem_db, user):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mgr = self._simple_col_mgr(mock_col)
        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )
        col = Collection(mgr, cache_col)
        assert col.get("nonexistent") is None

    def test_create_records_remote_uid(self, mem_db, user, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vcard")
        mock_col_mgr = MagicMock()
        mock_col_mgr.cache_load.return_value = mock_col
        mock_col_mgr.get_item_manager.return_value = mock_item_mgr
        cache_col = CollectionEntity.create(
            local_user=user,
            uid="col-1",
            eb_col=b"\x00" * 8,
        )
        remote_item = _make_mock_item("remote-created-1", SAMPLE_VCARD)
        mock_item_mgr.create.return_value = remote_item
        col = Collection(mock_col_mgr, cache_col)

        created = col.create(
            vobject.readOne(SAMPLE_VCARD),
            dav_href="shared-contact.vcf",
        )

        assert created.cache_item.remote_uid == "remote-created-1"
        assert mock_item_mgr.create.call_args.args[0]["dav_href"] == "shared-contact.vcf"

    def test_create_and_save_do_not_close_owning_transaction(
        self,
        mem_db,
        user,
        mock_item_mgr,
    ):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mock_col_mgr = MagicMock()
        mock_col_mgr.cache_load.return_value = mock_col
        mock_col_mgr.get_item_manager.return_value = mock_item_mgr
        cache_col = CollectionEntity.create(
            local_user=user,
            uid="col-1",
            eb_col=b"\x00" * 8,
        )
        remote_item = _make_mock_item(
            "remote-created-1",
            SAMPLE_VCALENDAR_VEVENT,
        )
        mock_item_mgr.create.return_value = remote_item
        col = Collection(mock_col_mgr, cache_col)

        with db.database_proxy.atomic("IMMEDIATE"):
            created = col.create(vobject.readOne(SAMPLE_VCALENDAR_VEVENT))
            created.save()

            assert db.database_proxy.in_transaction()
            assert ItemEntity.select().where(
                ItemEntity.remote_uid == "remote-created-1"
            ).exists()

    def test_atomic_connection_rolls_back_nested_failure_and_preserves_owner(
        self,
        mem_db,
        user,
    ):
        with mem_db.atomic("IMMEDIATE"):
            CollectionEntity.create(
                local_user=user,
                uid="outer-survives",
                eb_col=b"outer",
            )

            with pytest.raises(RuntimeError, match="inner failure"):
                with db.atomic_connection():
                    CollectionEntity.create(
                        local_user=user,
                        uid="inner-rolls-back",
                        eb_col=b"inner",
                    )
                    raise RuntimeError("inner failure")

            assert mem_db.in_transaction()
            assert CollectionEntity.select().where(
                CollectionEntity.uid == "outer-survives"
            ).exists()
            assert not CollectionEntity.select().where(
                CollectionEntity.uid == "inner-rolls-back"
            ).exists()


# ---------------------------------------------------------------------------
# Item wrapper
# ---------------------------------------------------------------------------


class TestItemWrapper:
    """Test the local_cache.Item wrapper."""

    def test_content_decode(self, mem_db, user, mock_col_mgr, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mock_col_mgr.cache_load.return_value = mock_col

        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )

        mock_item = _make_mock_item("item-1", SAMPLE_VCALENDAR_VEVENT)
        eb_blob = mock_item_mgr.cache_save(mock_item)
        cache_item = ItemEntity.create(
            collection=cache_col, uid="item-1", eb_item=eb_blob
        )

        item = Item(mock_item_mgr, cache_item)
        assert "VEVENT" in item.content

    def test_content_setter(self, mem_db, user, mock_col_mgr, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mock_col_mgr.cache_load.return_value = mock_col

        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )

        mock_item = _make_mock_item("item-1", SAMPLE_VCALENDAR_VEVENT)
        eb_blob = mock_item_mgr.cache_save(mock_item)
        cache_item = ItemEntity.create(
            collection=cache_col, uid="item-1", eb_item=eb_blob
        )

        item = Item(mock_item_mgr, cache_item)
        item.content = "new content"
        assert mock_item.content == b"new content"

    def test_etag(self, mem_db, user, mock_col_mgr, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mock_col_mgr.cache_load.return_value = mock_col

        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )

        mock_item = _make_mock_item("item-1", SAMPLE_VCALENDAR_VEVENT, etag="my-etag")
        eb_blob = mock_item_mgr.cache_save(mock_item)
        cache_item = ItemEntity.create(
            collection=cache_col, uid="item-1", eb_item=eb_blob
        )

        item = Item(mock_item_mgr, cache_item)
        assert item.etag == "my-etag"

    def test_delete_marks_deleted(self, mem_db, user, mock_col_mgr, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mock_col_mgr.cache_load.return_value = mock_col

        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )

        mock_item = _make_mock_item("item-1", SAMPLE_VCALENDAR_VEVENT)
        eb_blob = mock_item_mgr.cache_save(mock_item)
        cache_item = ItemEntity.create(
            collection=cache_col, uid="item-1", eb_item=eb_blob
        )

        item = Item(mock_item_mgr, cache_item)
        item.delete()
        assert cache_item.deleted is True
        assert cache_item.dirty is True

    def test_save_sets_dirty(self, mem_db, user, mock_col_mgr, mock_item_mgr):
        mock_col = _make_mock_collection("col-1", "etebase.vevent")
        mock_col_mgr.cache_load.return_value = mock_col

        cache_col = CollectionEntity.create(
            local_user=user, uid="col-1", eb_col=b"\x00" * 8
        )

        mock_item = _make_mock_item("item-1", SAMPLE_VCALENDAR_VEVENT)
        eb_blob = mock_item_mgr.cache_save(mock_item)
        cache_item = ItemEntity.create(
            collection=cache_col, uid="item-1", eb_item=eb_blob
        )

        item = Item(mock_item_mgr, cache_item)
        item.save()
        assert cache_item.dirty is True


# ---------------------------------------------------------------------------
# Sync push/pull logic
# ---------------------------------------------------------------------------


class TestSyncLogic:
    """Test Etebase sync push/pull with mocked Etebase API."""

    @patch("silentsuite_bridge.local_cache.Account")
    @patch("silentsuite_bridge.local_cache.Client")
    def test_push_collection_list(self, MockClient, MockAccount, mem_db):
        """Test that dirty collections are uploaded."""
        mock_account = MagicMock()
        MockAccount.restore.return_value = mock_account
        mock_col_mgr = MagicMock()
        mock_account.get_collection_manager.return_value = mock_col_mgr

        # Setup mock col for cache_load
        mock_col = MagicMock(deleted=False, stoken="collection-token")
        mock_col_mgr.cache_load.return_value = mock_col
        mock_col_mgr.cache_save.return_value = b"uploaded-collection"

        with patch("silentsuite_bridge.local_cache.Etebase._init_db"):
            etebase = Etebase.__new__(Etebase)
            etebase.etebase = mock_account
            etebase.username = "test@example.com"
            etebase._database = mem_db
            etebase.stored_session = "fake"

            db.database_proxy.initialize(mem_db)
            user_obj = User.create(username="test@example.com")
            etebase.user = user_obj

            # Create a dirty collection
            CollectionEntity.create(
                local_user=user_obj,
                uid="dirty-col",
                eb_col=b"\x00" * 8,
                dirty=True,
                new=True,
            )

            etebase.push_collection_list()
            mock_col_mgr.upload.assert_called_once()

    @patch("silentsuite_bridge.local_cache.Account")
    @patch("silentsuite_bridge.local_cache.Client")
    def test_collection_delete_during_upload_remains_dirty(
        self, MockClient, MockAccount, mem_db,
    ):
        mock_account = MagicMock()
        MockAccount.restore.return_value = mock_account
        mock_col_mgr = MagicMock()
        mock_account.get_collection_manager.return_value = mock_col_mgr
        mock_col_mgr.cache_load.return_value = MagicMock(deleted=False, stoken="collection-token")
        mock_col_mgr.cache_save.return_value = b"uploaded-collection"

        with patch("silentsuite_bridge.local_cache.Etebase._init_db"):
            etebase = Etebase.__new__(Etebase)
            etebase.etebase = mock_account
            etebase.username = "test@example.com"
            etebase._database = mem_db
            etebase.stored_session = "fake"
            db.database_proxy.initialize(mem_db)
            user_obj = User.create(username="test@example.com")
            etebase.user = user_obj
            cache_col = CollectionEntity.create(
                local_user=user_obj,
                uid="dirty-col",
                eb_col=b"\x00" * 8,
                dirty=True,
            )

            def concurrent_delete(*_args):
                (
                    CollectionEntity.update(deleted=True, dirty=True)
                    .where(CollectionEntity.id == cache_col.id)
                    .execute()
                )

            mock_col_mgr.upload.side_effect = concurrent_delete
            with patch.object(mem_db, "close", return_value=False):
                etebase.push_collection_list()
                persisted = CollectionEntity.get_by_id(cache_col.id)

            assert persisted.deleted is True
            assert persisted.dirty is True

    @patch("silentsuite_bridge.local_cache.Account")
    @patch("silentsuite_bridge.local_cache.Client")
    def test_superseded_session_cannot_clear_uploaded_collection_dirty_state(
        self, MockClient, MockAccount, mem_db,
    ):
        mock_account = MagicMock()
        MockAccount.restore.return_value = mock_account
        mock_col_mgr = MagicMock()
        mock_account.get_collection_manager.return_value = mock_col_mgr
        mock_col_mgr.cache_load.return_value = MagicMock(deleted=False, stoken="collection-token")
        mock_col_mgr.cache_save.return_value = b"uploaded-collection"
        guard = MagicMock()
        guard.__enter__.return_value = False
        guard.__exit__.return_value = False

        with patch("silentsuite_bridge.local_cache.Etebase._init_db"):
            etebase = Etebase.__new__(Etebase)
            etebase.etebase = mock_account
            etebase.username = "test@example.com"
            etebase._database = mem_db
            etebase.stored_session = "fake"
            etebase._session_is_current = lambda: True
            etebase._session_guard = lambda: guard
            db.database_proxy.initialize(mem_db)
            user_obj = User.create(username="test@example.com")
            etebase.user = user_obj
            cache_col = CollectionEntity.create(
                local_user=user_obj,
                uid="dirty-col",
                eb_col=b"collection-envelope",
                dirty=True,
            )

            with (
                patch.object(mem_db, "close", return_value=False),
                pytest.raises(SessionSuperseded),
            ):
                etebase.push_collection_list()

            assert CollectionEntity.get_by_id(cache_col.id).dirty is True
            mock_col_mgr.upload.assert_called_once()

    def test_collection_list_is_dirty(self, mem_db, user):
        """Test dirty detection without Etebase SDK."""
        # Directly test the query logic that _collection_list_dirty_get uses
        assert list(user.collections.where(
            CollectionEntity.dirty | CollectionEntity.new
        )) == []

        CollectionEntity.create(
            local_user=user,
            uid="new-col",
            eb_col=b"a",
            new=True,
        )
        dirty = list(user.collections.where(
            CollectionEntity.dirty | CollectionEntity.new
        ))
        assert len(dirty) == 1

    @patch("silentsuite_bridge.local_cache.Account")
    @patch("silentsuite_bridge.local_cache.Client")
    def test_pull_collection_always_checks_server(self, MockClient, MockAccount, mem_db):
        """Test that pull_collection always fetches from server even when stokens match.

        This is critical: the collection-level stoken (from sync_collection_list)
        does NOT reflect item-level changes. pull_collection must always call
        item_mgr.list() to discover new items added via webapp or other clients.
        """
        mock_account = MagicMock()
        MockAccount.restore.return_value = mock_account
        mock_col_mgr = MagicMock()
        mock_account.get_collection_manager.return_value = mock_col_mgr

        mock_col = MagicMock()
        mock_col_mgr.cache_load.return_value = mock_col
        mock_item_mgr = MagicMock()
        mock_col_mgr.get_item_manager.return_value = mock_item_mgr

        # Return empty item list (no new items)
        mock_item_list = MagicMock()
        mock_item_list.data = []
        mock_item_list.done = True
        mock_item_list.stoken = "same-token"
        mock_item_mgr.list.return_value = mock_item_list

        with patch("silentsuite_bridge.local_cache.Etebase._init_db"):
            etebase = Etebase.__new__(Etebase)
            etebase.etebase = mock_account
            etebase.username = "test@example.com"
            etebase._database = mem_db
            etebase.stored_session = "fake"

            db.database_proxy.initialize(mem_db)
            user_obj = User.create(username="test-pull@example.com")
            etebase.user = user_obj

            # Create a collection where stoken == local_stoken
            # (previously this would cause pull to be skipped entirely)
            col = CollectionEntity.create(
                local_user=user_obj,
                uid="pull-test-col",
                eb_col=b"\x00" * 8,
                stoken="same-token",
                local_stoken="same-token",
            )

            def concurrent_collection_change(*_args):
                (
                    CollectionEntity.update(dav_revision=7, dirty=True)
                    .where(CollectionEntity.id == col.id)
                    .execute()
                )
                return mock_item_list

            mock_item_mgr.list.side_effect = concurrent_collection_change
            with patch.object(mem_db, "close", return_value=False):
                etebase.pull_collection("pull-test-col")

                # The stoken update must not save stale copies of unrelated fields.
                persisted = CollectionEntity.get_by_id(col.id)
            assert persisted.local_stoken == "same-token"
            assert persisted.dav_revision == 7
            assert persisted.dirty is True
            mock_item_mgr.list.assert_called_once()

    def test_pull_collection_retries_outside_writer_transaction(self, mem_db, user):
        cache_col = CollectionEntity.create(
            local_user=user,
            uid="contacts",
            eb_col=b"collection-cache",
        )
        item_mgr = MagicMock()
        item_mgr.list.return_value = MagicMock(data=[], done=True, stoken="new-token")
        col_mgr = MagicMock()
        col = MagicMock()
        col_mgr.cache_load.return_value = col
        col_mgr.get_item_manager.return_value = item_mgr
        account = MagicMock()
        account.get_collection_manager.return_value = col_mgr
        etebase = Etebase.__new__(Etebase)
        etebase.etebase = account
        etebase.user = user
        retry_transaction_states = []

        def inspect_retry_transaction(*_args):
            retry_transaction_states.append(mem_db.in_transaction())

        etebase._retry_unresolved_items = MagicMock(
            side_effect=inspect_retry_transaction
        )

        with patch.object(mem_db, "close", return_value=False):
            etebase.pull_collection(cache_col.uid)

        assert retry_transaction_states == [False]

    def test_superseded_session_cannot_apply_page_or_advance_token(self, mem_db):
        user = User.create(username="superseded@example.com")
        collection = CollectionEntity.create(
            local_user=user,
            uid="contacts",
            eb_col=b"collection-cache",
            local_stoken="old-token",
        )
        item_list = MagicMock(data=[], done=True, stoken="new-token")
        item_mgr = MagicMock()
        item_mgr.list.return_value = item_list
        col_mgr = MagicMock()
        col_mgr.cache_load.return_value = MagicMock()
        col_mgr.get_item_manager.return_value = item_mgr
        account = MagicMock()
        account.get_collection_manager.return_value = col_mgr
        guard = MagicMock()
        guard.__enter__.return_value = False
        guard.__exit__.return_value = False
        etebase = Etebase.__new__(Etebase)
        etebase.etebase = account
        etebase.user = user
        etebase._session_guard = lambda: guard

        with (
            patch.object(mem_db, "close", return_value=False),
            pytest.raises(SessionSuperseded),
        ):
            etebase.pull_collection("contacts")

        assert CollectionEntity.get_by_id(collection.id).local_stoken == "old-token"

    @patch("silentsuite_bridge.local_cache.Account")
    @patch("silentsuite_bridge.local_cache.Client")
    def test_pull_collection_info_logs_do_not_expose_item_identifiers_or_metadata(
        self,
        MockClient,
        MockAccount,
        mem_db,
        caplog,
    ):
        mock_account = MagicMock()
        MockAccount.restore.return_value = mock_account
        mock_col_mgr = MagicMock()
        mock_account.get_collection_manager.return_value = mock_col_mgr
        mock_col = MagicMock()
        mock_col_mgr.cache_load.return_value = mock_col
        mock_item_mgr = MagicMock()
        mock_col_mgr.get_item_manager.return_value = mock_item_mgr
        mock_item = MagicMock()
        mock_item.uid = "private-etebase-item-uid"
        mock_item.meta = {"name": "private-local-item-uid", "summary": "Private Appointment"}
        mock_item.deleted = False
        mock_item_mgr.cache_save.return_value = b"item-cache"
        mock_item_list = MagicMock()
        mock_item_list.data = [mock_item]
        mock_item_list.done = True
        mock_item_list.stoken = "private-stoken"
        mock_item_mgr.list.return_value = mock_item_list

        with patch("silentsuite_bridge.local_cache.Etebase._init_db"):
            etebase = Etebase.__new__(Etebase)
            etebase.etebase = mock_account
            etebase.username = "test@example.com"
            etebase._database = mem_db
            etebase.stored_session = "fake"
            db.database_proxy.initialize(mem_db)
            user_obj = User.create(username="private-log-test@example.com")
            etebase.user = user_obj
            CollectionEntity.create(
                local_user=user_obj,
                uid="private-collection-uid",
                eb_col=b"\x00" * 8,
                local_stoken="private-old-stoken",
            )

            with caplog.at_level(logging.INFO, logger="silentsuite-bridge.cache"):
                etebase.pull_collection("private-collection-uid")

        logs = caplog.text
        assert "fetched 1 items" in logs
        assert "preserved local intent" in logs
        assert "page-quarantined" in logs
        assert "private-collection-uid" not in logs
        assert "private-etebase-item-uid" not in logs
        assert "private-local-item-uid" not in logs
        assert "Private Appointment" not in logs
        assert "private-stoken" not in logs

    @patch("silentsuite_bridge.local_cache.Account")
    @patch("silentsuite_bridge.local_cache.Client")
    def test_push_collection_info_logs_do_not_expose_item_identifiers(
        self,
        MockClient,
        MockAccount,
        mem_db,
        caplog,
    ):
        mock_account = MagicMock()
        MockAccount.restore.return_value = mock_account
        mock_col_mgr = MagicMock()
        mock_account.get_collection_manager.return_value = mock_col_mgr
        mock_col = MagicMock()
        mock_col_mgr.cache_load.return_value = mock_col
        mock_item_mgr = MagicMock()
        mock_col_mgr.get_item_manager.return_value = mock_item_mgr
        mock_item_mgr.cache_load.return_value = MagicMock()
        mock_item_mgr.cache_save.return_value = b"saved-item"

        with patch("silentsuite_bridge.local_cache.Etebase._init_db"):
            etebase = Etebase.__new__(Etebase)
            etebase.etebase = mock_account
            etebase.username = "test@example.com"
            etebase._database = mem_db
            etebase.stored_session = "fake"
            db.database_proxy.initialize(mem_db)
            user_obj = User.create(username="private-push-log-test@example.com")
            etebase.user = user_obj
            col = CollectionEntity.create(
                local_user=user_obj,
                uid="private-push-collection-uid",
                eb_col=b"\x00" * 8,
            )
            cache_item = ItemEntity.create(
                collection=col,
                uid="private-push-item-uid",
                eb_item=b"\x00" * 8,
                dirty=True,
            )

            def concurrent_local_write(*_args):
                (
                    ItemEntity.update(eb_item=b"newer-local-write", dirty=True)
                    .where(ItemEntity.id == cache_item.id)
                    .execute()
                )

            mock_item_mgr.transaction.side_effect = concurrent_local_write
            with patch.object(mem_db, "close", return_value=False):
                with caplog.at_level(logging.INFO, logger="silentsuite-bridge.cache"):
                    etebase.push_collection("private-push-collection-uid")

                persisted = ItemEntity.get_by_id(cache_item.id)
            assert persisted.eb_item == b"newer-local-write"
            assert persisted.dirty is True

        logs = caplog.text
        assert "1 dirty/new items" in logs
        assert "private-push-collection-uid" not in logs
        assert "private-push-item-uid" not in logs


def test_cache_database_files_are_owner_only(tmp_path):
    if os.name == "nt":
        pytest.skip("POSIX file modes are not meaningful on Windows")

    etebase = Etebase.__new__(Etebase)
    etebase.username = "mode-test@example.com"
    etebase.server_identity = cache_server_identity(None)
    db_path = tmp_path / "nested" / "bridge_data.db"
    db_path.parent.mkdir(mode=0o755)
    os.chmod(db_path.parent, 0o755)

    old_umask = os.umask(0o022)
    try:
        etebase._init_db(str(db_path))
    finally:
        os.umask(old_umask)
        db.database_proxy.close()

    assert stat.S_IMODE(os.stat(db_path).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(db_path.parent).st_mode) == 0o700
    for suffix in ("-wal", "-shm"):
        sidecar = f"{db_path}{suffix}"
        if os.path.exists(sidecar):
            assert stat.S_IMODE(os.stat(sidecar).st_mode) == 0o600


def test_same_cache_path_reuses_one_database_proxy_object(tmp_path):
    db_path = tmp_path / "shared.sqlite"
    first = Etebase.__new__(Etebase)
    first.username = "first@example.com"
    first.server_identity = cache_server_identity(None)
    first._init_db(str(db_path))
    first_database = first._database
    with first_database.connection_context():
        assert {"externaldavalias", "externaldavsubmission", "externaldavtoken"} <= set(first_database.get_tables())

    second = Etebase.__new__(Etebase)
    second.username = "second@example.com"
    second.server_identity = first.server_identity
    second._init_db(str(db_path))

    assert second._database is first_database
    assert db.database_proxy.obj is first_database


def test_remote_tombstone_without_name_reuses_remote_identity_and_original_href(tmp_path):
    database = pw.SqliteDatabase(
        str(tmp_path / "remote-delete.sqlite"),
        pragmas={"foreign_keys": 1},
    )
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

    mock_account = MagicMock()
    mock_col_mgr = MagicMock()
    mock_item_mgr = MagicMock()
    mock_account.get_collection_manager.return_value = mock_col_mgr
    mock_col_mgr.get_item_manager.return_value = mock_item_mgr

    user_obj = User.create(username="remote-delete@example.com")
    cache_col = CollectionEntity.create(
        local_user=user_obj,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    original = ItemEntity.create(
        collection=cache_col,
        uid="contact-1",
        remote_uid="remote-item-1",
        eb_item=b"original-cache",
    )
    HrefMapper.create(content=original, href="contact-1.vcf")

    remote_collection = MagicMock(collection_type="etebase.vcard")
    mock_col_mgr.cache_load.return_value = remote_collection
    tombstone = MagicMock(
        uid="remote-item-1",
        meta={},
        deleted=True,
        etag="deleted-etag",
    )
    mock_item_mgr.cache_save.return_value = b"tombstone-cache"
    mock_item_mgr.list.return_value = MagicMock(
        data=[tombstone],
        done=True,
        stoken="after-delete",
    )

    etebase = Etebase.__new__(Etebase)
    etebase.etebase = mock_account
    etebase.username = user_obj.username
    etebase._database = database
    etebase.stored_session = "fake"
    etebase.user = user_obj

    etebase.pull_collection(cache_col.uid)

    rows = list(ItemEntity.select().where(ItemEntity.collection == cache_col))
    assert len(rows) == 1
    assert rows[0].id == original.id
    assert rows[0].deleted is True
    assert rows[0].remote_uid == "remote-item-1"
    assert HrefMapper.get_by_id(original.id).href == "contact-1.vcf"
    change = DavChange.get(
        (DavChange.collection == cache_col)
        & (DavChange.href == "contact-1.vcf")
    )
    assert change.deleted is True
    assert change.revision == 1
    assert CollectionEntity.get_by_id(cache_col.id).dav_revision == 1


def test_partial_cache_duplicate_remote_uids_reports_bounded_migration_stage(tmp_path):
    cache_path = tmp_path / "partial-cache.sqlite"
    database = pw.SqliteDatabase(str(cache_path), pragmas={"foreign_keys": 1})
    database.execute_sql(
        "CREATE TABLE collectionentity (id INTEGER PRIMARY KEY)"
    )
    database.execute_sql(
        "CREATE TABLE itementity ("
        "id INTEGER PRIMARY KEY, "
        "collection_id INTEGER NOT NULL, "
        "remote_uid VARCHAR(255)"
        ")"
    )
    database.execute_sql("INSERT INTO collectionentity (id) VALUES (1)")
    database.execute_sql(
        "INSERT INTO itementity (collection_id, remote_uid) VALUES (1, 'duplicate')"
    )
    database.execute_sql(
        "INSERT INTO itementity (collection_id, remote_uid) VALUES (1, 'duplicate')"
    )

    with pytest.raises(BoundedDiagnosticError) as error:
        local_cache_module._migrate_cache_schema(database)

    assert error.value.diagnostic_code == "CacheSchemaRemoteUidIntegrityError"


def test_partial_cache_duplicate_remote_uids_are_bounded_during_table_init(tmp_path):
    cache_path = tmp_path / "partial-init-cache.sqlite"
    database = pw.SqliteDatabase(str(cache_path), pragmas={"foreign_keys": 1})
    db.database_proxy.initialize(database)
    database.execute_sql(
        "CREATE TABLE collectionentity (id INTEGER PRIMARY KEY)"
    )
    database.execute_sql(
        "CREATE TABLE itementity ("
        "id INTEGER PRIMARY KEY, "
        "collection_id INTEGER NOT NULL, "
        "uid VARCHAR(255) NOT NULL, "
        "eb_item BLOB NOT NULL, "
        "new INTEGER NOT NULL DEFAULT 0, "
        "dirty INTEGER NOT NULL DEFAULT 0, "
        "deleted INTEGER NOT NULL DEFAULT 0, "
        "remote_uid VARCHAR(255)"
        ")"
    )
    database.execute_sql("INSERT INTO collectionentity (id) VALUES (1)")
    database.execute_sql(
        "INSERT INTO itementity (collection_id, uid, eb_item, remote_uid) "
        "VALUES (1, 'first', X'01', 'duplicate')"
    )
    database.execute_sql(
        "INSERT INTO itementity (collection_id, uid, eb_item, remote_uid) "
        "VALUES (1, 'second', X'02', 'duplicate')"
    )
    etebase = Etebase.__new__(Etebase)

    with pytest.raises(BoundedDiagnosticError) as error:
        etebase._init_db_tables(database)

    assert error.value.diagnostic_code == "CacheSchemaRemoteUidIntegrityError"


def test_partial_cache_duplicate_token_revisions_reports_bounded_migration_stage(
    tmp_path,
):
    cache_path = tmp_path / "partial-token-cache.sqlite"
    database = pw.SqliteDatabase(str(cache_path), pragmas={"foreign_keys": 1})
    database.execute_sql(
        "CREATE TABLE collectionentity (id INTEGER PRIMARY KEY)"
    )
    database.execute_sql(
        "CREATE TABLE itementity ("
        "id INTEGER PRIMARY KEY, "
        "collection_id INTEGER NOT NULL, "
        "remote_uid VARCHAR(255)"
        ")"
    )
    database.execute_sql(
        "CREATE TABLE davsynctoken ("
        "id INTEGER PRIMARY KEY, "
        "collection_id INTEGER NOT NULL, "
        "revision INTEGER NOT NULL, "
        "state_hash VARCHAR(255)"
        ")"
    )
    database.execute_sql("INSERT INTO collectionentity (id) VALUES (1)")
    database.execute_sql(
        "INSERT INTO davsynctoken (collection_id, revision) VALUES (1, 4)"
    )
    database.execute_sql(
        "INSERT INTO davsynctoken (collection_id, revision) VALUES (1, 4)"
    )

    with pytest.raises(BoundedDiagnosticError) as error:
        local_cache_module._migrate_cache_schema(database)

    assert error.value.diagnostic_code == (
        "CacheSchemaTokenRevisionIntegrityError"
    )


def test_v1_cache_is_migrated_additively_without_bumping_legacy_version(tmp_path):
    cache_path = tmp_path / "legacy-v1.sqlite"
    legacy_db = pw.SqliteDatabase(str(cache_path), pragmas={"foreign_keys": 1})

    class LegacyBase(pw.Model):
        class Meta:
            database = legacy_db

    class LegacyConfig(LegacyBase):
        db_version = pw.IntegerField()

        class Meta:
            table_name = "config"

    class LegacyUser(LegacyBase):
        username = pw.CharField(unique=True)
        stoken = pw.CharField(null=True)

        class Meta:
            table_name = "user"

    class LegacyCollection(LegacyBase):
        local_user = pw.ForeignKeyField(LegacyUser, on_delete="CASCADE")
        uid = pw.CharField()
        eb_col = pw.BlobField()
        new = pw.BooleanField(default=False)
        dirty = pw.BooleanField(default=False)
        deleted = pw.BooleanField(default=False)
        stoken = pw.CharField(null=True)
        local_stoken = pw.CharField(null=True)

        class Meta:
            table_name = "collectionentity"

    class LegacyItem(LegacyBase):
        collection = pw.ForeignKeyField(LegacyCollection, on_delete="CASCADE")
        uid = pw.CharField()
        eb_item = pw.BlobField()
        new = pw.BooleanField(default=False)
        dirty = pw.BooleanField(default=False)
        deleted = pw.BooleanField(default=False)

        class Meta:
            table_name = "itementity"

    class LegacyHref(LegacyBase):
        content = pw.ForeignKeyField(
            LegacyItem,
            primary_key=True,
            on_delete="CASCADE",
        )
        href = pw.CharField()

        class Meta:
            table_name = "hrefmapper"

    legacy_db.create_tables(
        [LegacyConfig, LegacyUser, LegacyCollection, LegacyItem, LegacyHref]
    )
    LegacyConfig.create(db_version=1)
    legacy_user = LegacyUser.create(username="legacy@example.com", stoken="native-only-cursor")
    legacy_collection = LegacyCollection.create(
        local_user=legacy_user,
        uid="contacts",
        eb_col=b"legacy-collection",
        local_stoken="contacts-cursor",
    )
    legacy_item = LegacyItem.create(
        collection=legacy_collection,
        uid="contact-1",
        eb_item=b"legacy-item",
    )
    LegacyHref.create(content=legacy_item, href="contact-1.vcf")
    legacy_db.close()

    etebase = Etebase.__new__(Etebase)
    etebase.username = "legacy@example.com"
    etebase.server_identity = cache_server_identity(None)
    etebase._init_db(str(cache_path), adopt_legacy=True)

    migrated_collection = CollectionEntity.get(uid="contacts")
    migrated_item = ItemEntity.get(uid="contact-1")
    assert etebase.user.stoken is None
    assert migrated_collection.local_stoken == "contacts-cursor"
    assert migrated_collection.eb_col == b"legacy-collection"
    assert migrated_item.eb_item == b"legacy-item"
    assert migrated_collection.dav_revision == 0
    assert migrated_item.remote_uid is None
    assert HrefMapper.get_by_id(migrated_item.id).href == "contact-1.vcf"
    assert models.Config.get().db_version == 1
    assert {
        migration.name for migration in models.SchemaMigration.select()
    } == {"dav-revision-v1", "dav-revision-chain-v3", "external-calendar-list-v1"}
    assert {"davrevision", "externaldavalias", "externaldavsubmission", "externaldavtoken"} <= set(
        etebase._database.get_tables()
    )
    unresolved_columns = {
        column.name
        for column in etebase._database.get_columns("davunresolveditem")
    }
    assert {"reason", "local_item_id"} <= unresolved_columns
    User.update(stoken="expanded-list-cursor").where(User.id == etebase.user.id).execute()
    etebase._database.close()
    etebase._init_db(str(cache_path))
    assert etebase.user.stoken == "expanded-list-cursor"


@pytest.mark.parametrize(
    "stored_url, reader_first",
    [
        ("https://custom.example:8443/etebase/", False),
        (None, False),
        ("https://custom.example:8443/etebase/", True),
        (None, True),
    ],
)
def test_configured_legacy_cache_keeps_sync_state(
    tmp_path, monkeypatch, mock_col_mgr, stored_url, reader_first,
):
    path = tmp_path / "cache.sqlite"
    creds_path = tmp_path / "creds.json"
    startup_url = "https://startup.example"
    effective_url = stored_url or startup_url
    username = "legacy@example.com"
    monkeypatch.setattr(config, "DATABASE_FILE", str(path))
    monkeypatch.setattr(config, "ETEBASE_STARTUP_SERVER_URL", startup_url)
    monkeypatch.setattr(config, "ETEBASE_SERVER_URL", startup_url)
    monkeypatch.setattr(db.database_proxy, "obj", None)
    account = MagicMock()
    account.restore.return_value.get_collection_manager.return_value = mock_col_mgr
    monkeypatch.setattr(local_cache_module, "Account", account)
    client = MagicMock()
    monkeypatch.setattr(local_cache_module, "Client", client)
    monkeypatch.setattr(local_cache_module.birthdays, "reconcile_after_sync", MagicMock())

    original = Etebase(username, "stored-session", effective_url)
    remote_col = _make_mock_collection("contacts", "etebase.vcard")
    mock_item_mgr = mock_col_mgr.get_item_manager.return_value
    options = MagicMock()
    options.stoken.return_value = options
    monkeypatch.setattr(local_cache_module, "FetchOptions", lambda: options)
    mock_col_mgr.list.return_value = SimpleNamespace(
        data=[], removed_memberships=[], done=True, stoken="next-cursor",
    )
    mock_item_mgr.list.return_value = SimpleNamespace(
        data=[], done=True, stoken="next-item-cursor",
    )

    with db.atomic_connection():
        User.update(stoken="saved-cursor").where(User.id == original.user.id).execute()
        pending = CollectionEntity.create(
            local_user=original.user,
            uid=remote_col.uid,
            eb_col=mock_col_mgr.cache_save(remote_col),
            dirty=True,
            dav_href="contacts-dav",
            local_stoken="saved-item-cursor",
        )
        dav_token = models.DavSyncToken.create(
            collection=pending, token="retained-dav-token", revision=0, created_at=1,
            state_hash=local_cache_module.dav_collection_state_hash(pending),
        )
        original._database.execute_sql('ALTER TABLE "user" DROP COLUMN server_identity')

    creds = Credentials(str(creds_path))
    creds.set_etebase(username, "stored-session", stored_url)
    if stored_url is None:
        del creds.content["users"][username]["serverUrl"]
    creds.save()
    # A custom-server sign-in updates the live default before the legacy account opens.
    monkeypatch.setattr(config, "ETEBASE_SERVER_URL", "https://other-signin.example")
    cache = EteSyncCache(str(creds_path), str(path))

    if reader_first:
        db.database_proxy.initialize(None)
        reader, _ = cache.fresh_for_user(username)
        assert reader.user.id == original.user.id
        assert reader.user.stoken == "saved-cursor"
        assert reader.user.server_identity == cache_server_identity(effective_url)
        client.assert_called_with("silentsuite-bridge", effective_url)
        mock_col_mgr.cache_load.assert_not_called()

    restored, _ = cache.etesync_for_user(username)
    assert restored.user.id == original.user.id
    assert restored.user.stoken == "saved-cursor"
    assert restored.user.server_identity == cache_server_identity(effective_url)
    client.assert_called_with("silentsuite-bridge", effective_url)
    with db.atomic_connection():
        assert CollectionEntity.get_by_id(pending.id).dirty
        assert models.DavSyncToken.get_by_id(dav_token.id).token == "retained-dav-token"

    restored.sync()
    assert options.stoken.call_args_list[0].args == ("saved-cursor",)
    mock_col_mgr.upload.assert_called_once_with(remote_col, None)
    assert creds.list_cache_cleanups() == []

    db.database_proxy.initialize(None)
    reopened, _ = EteSyncCache(str(creds_path), str(path)).etesync_for_user(username)
    assert reopened.user.id == original.user.id
    assert reopened.user.stoken == "next-cursor"
    assert reopened.user.server_identity == cache_server_identity(effective_url)
    with db.atomic_connection():
        synced = CollectionEntity.get_by_id(pending.id)
        assert not synced.dirty
        assert synced.dav_href == "contacts-dav"
        assert synced.local_stoken == "next-item-cursor"
        assert models.DavSyncToken.get_by_id(dav_token.id).token == "retained-dav-token"


def test_revision_ledger_activation_rolls_back_marker_when_token_deletion_fails(
    mem_db, user, monkeypatch
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    models.DavSyncToken.create(
        collection=cache_col,
        revision=0,
        token="private-legacy-token",
        created_at=1,
    )
    original_execute_sql = mem_db.execute_sql

    def fail_token_deletion(sql, *args, **kwargs):
        if "DELETE FROM" in sql and "davsynctoken" in sql:
            raise RuntimeError("injected migration failure")
        return original_execute_sql(sql, *args, **kwargs)

    monkeypatch.setattr(mem_db, "execute_sql", fail_token_deletion)
    with pytest.raises(RuntimeError, match="injected migration failure"):
        local_cache_module._activate_dav_revision_ledger()

    assert models.SchemaMigration.get_or_none(
        models.SchemaMigration.name == "dav-revision-chain-v3"
    ) is None
    assert models.DavSyncToken.select().count() == 1

    monkeypatch.setattr(mem_db, "execute_sql", original_execute_sql)
    local_cache_module._activate_dav_revision_ledger()
    assert models.SchemaMigration.get(
        models.SchemaMigration.name == "dav-revision-chain-v3"
    )
    assert models.DavSyncToken.select().count() == 0


def test_dav_revision_integrity_failure_reports_bounded_stage_and_rolls_back(
    mem_db,
    user,
    monkeypatch,
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    monkeypatch.setattr(
        models.DavRevision,
        "create",
        MagicMock(side_effect=pw.IntegrityError("private revision details")),
    )

    with pytest.raises(BoundedDiagnosticError) as error:
        local_cache_module.record_dav_change(
            cache_col,
            "contact.vcf",
            previous_state_hash="previous-state",
            deleted=True,
        )

    assert error.value.diagnostic_code == "CacheRevisionIntegrityError"
    assert "private revision details" not in str(error.value)
    assert CollectionEntity.get_by_id(cache_col.id).dav_revision == 0
    assert models.DavChange.select().count() == 0


def test_backfill_remote_uids_uses_cached_envelopes_without_remote_io(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    cache_item = ItemEntity.create(
        collection=cache_col,
        uid="contact-1",
        eb_item=b"item-cache",
    )
    remote_item = MagicMock(uid="remote-item-1")
    item_mgr = MagicMock()
    item_mgr.cache_load.return_value = remote_item
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock()
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    unresolved = etebase._backfill_remote_uids()

    assert unresolved == 0
    assert ItemEntity.get_by_id(cache_item.id).remote_uid == "remote-item-1"
    item_mgr.cache_load.assert_called_once_with(b"item-cache")


def test_backfill_integrity_failure_reports_bounded_stage(mem_db, user, monkeypatch):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    ItemEntity.create(
        collection=cache_col,
        uid="malformed-contact",
        eb_item=b"malformed-cache",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("private parser details")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock()
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user
    monkeypatch.setattr(
        etebase,
        "_quarantine_legacy_cache_item",
        MagicMock(side_effect=pw.IntegrityError("private quarantine details")),
    )

    with pytest.raises(BoundedDiagnosticError) as error:
        etebase._backfill_remote_uids()

    assert error.value.diagnostic_code == "CacheBackfillIntegrityError"
    assert "private quarantine details" not in str(error.value)


def test_backfill_replaces_unsafe_legacy_href_and_invalidates_tokens(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    cache_item = ItemEntity.create(
        collection=cache_col,
        uid="legacy/contact",
        eb_item=b"item-cache",
    )
    mapper = HrefMapper.create(content=cache_item, href="legacy/contact.vcf")
    models.DavSyncToken.create(
        collection=cache_col,
        token="old-token",
        revision=0,
        created_at=1,
    )
    remote_item = MagicMock(uid="remote-item-1")
    item_mgr = MagicMock()
    item_mgr.cache_load.return_value = remote_item
    col = MagicMock(collection_type="etebase.vcard")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = col
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    assert etebase._backfill_remote_uids() == 0

    mapper = HrefMapper.get_by_id(mapper.content_id)
    assert mapper.href == local_cache_module.opaque_dav_href("remote-item-1", ".vcf")
    assert "/" not in mapper.href
    assert models.DavSyncToken.select().count() == 0


def test_backfill_unsafe_href_avoids_retained_tombstone_collision(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    tombstone = ItemEntity.create(
        collection=cache_col,
        uid="retained-tombstone",
        remote_uid="retained-remote",
        eb_item=b"tombstone-cache",
        deleted=True,
        dirty=True,
    )
    preferred_href = local_cache_module.opaque_dav_href("remote-item-1", ".vcf")
    HrefMapper.create(content=tombstone, href=preferred_href)
    legacy = ItemEntity.create(
        collection=cache_col,
        uid="legacy/contact",
        eb_item=b"legacy-cache",
    )
    HrefMapper.create(content=legacy, href="legacy/contact.vcf")
    item_mgr = MagicMock()
    item_mgr.cache_load.return_value = MagicMock(uid="remote-item-1")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock(
        collection_type="etebase.vcard"
    )
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    assert etebase._backfill_remote_uids() == 0

    hrefs = {
        mapper.href
        for mapper in HrefMapper.select().join(ItemEntity).where(
            ItemEntity.collection == cache_col
        )
    }
    assert len(hrefs) == 2
    assert preferred_href in hrefs
    assert all(local_cache_module.is_safe_dav_href(href) for href in hrefs)


def test_backfill_quarantines_legacy_duplicate_remote_identity(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    first = ItemEntity.create(
        collection=cache_col,
        uid="contact-1",
        eb_item=b"item-cache-1",
    )
    duplicate = ItemEntity.create(
        collection=cache_col,
        uid="contact-duplicate",
        eb_item=b"item-cache-2",
    )
    HrefMapper.create(content=first, href="contact-1.vcf")
    HrefMapper.create(content=duplicate, href="contact-duplicate.vcf")
    remote_item = MagicMock(uid="remote-item-1")
    item_mgr = MagicMock()
    item_mgr.cache_load.return_value = remote_item
    item_mgr.cache_save.return_value = b"duplicate-retry-cache"
    col_mgr = MagicMock()
    col = MagicMock()
    col_mgr.cache_load.return_value = col
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    unresolved = etebase._backfill_remote_uids()

    assert unresolved == 1
    assert ItemEntity.get_by_id(first.id).deleted is False
    assert ItemEntity.get_by_id(duplicate.id).deleted is True
    assert list(cache_col.items.where(ItemEntity.deleted == False)) == [first]  # noqa: E712
    quarantine = models.DavUnresolvedItem.get(collection=cache_col)
    assert quarantine.eb_item == b"item-cache-2"
    change = DavChange.get(collection=cache_col)
    assert change.href == "contact-duplicate.vcf"
    assert change.deleted is True
    revision_count = models.DavRevision.select().count()
    item_mgr.cache_load.reset_mock()

    assert etebase._backfill_remote_uids() == 0
    assert models.DavUnresolvedItem.get_by_id(quarantine.id).attempts == 0
    assert models.DavRevision.select().count() == revision_count
    item_mgr.cache_load.assert_not_called()

    etebase._retry_unresolved_items(cache_col, col, item_mgr)

    assert ItemEntity.get_by_id(first.id).eb_item == b"item-cache-1"
    quarantine = models.DavUnresolvedItem.get(collection=cache_col)
    assert quarantine.reason == "legacy_duplicate"
    assert quarantine.local_item_id == duplicate.id
    assert quarantine.attempts == 0


def test_backfill_prefers_clean_remote_uid_owner_over_earlier_dirty_row(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    pending = ItemEntity.create(
        collection=cache_col,
        uid="pending-contact",
        eb_item=b"pending-envelope",
        dirty=True,
        new=True,
    )
    clean = ItemEntity.create(
        collection=cache_col,
        uid="clean-contact",
        eb_item=b"clean-envelope",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.return_value = MagicMock(uid="shared-remote-item")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock(collection_type="etebase.vcard")
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    assert etebase._backfill_remote_uids() == 1

    assert ItemEntity.get_by_id(clean.id).remote_uid == "shared-remote-item"
    preserved = ItemEntity.get_by_id(pending.id)
    assert preserved.remote_uid is None
    assert preserved.deleted is False
    assert preserved.dirty is True
    assert preserved.new is True
    assert models.DavUnresolvedItem.get().local_item_id == pending.id


def test_dirty_new_legacy_duplicate_is_forked_before_push(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    owner = ItemEntity.create(
        collection=cache_col,
        uid="contact-1",
        eb_item=b"owner-envelope",
    )
    pending = ItemEntity.create(
        collection=cache_col,
        uid="contact-2",
        eb_item=b"pending-envelope",
        dirty=True,
        new=True,
    )
    HrefMapper.create(content=owner, href="contact-1.vcf")
    HrefMapper.create(content=pending, href="contact-2.vcf")
    owner_remote = MagicMock(uid="shared-remote-item")
    pending_remote = MagicMock(
        uid="shared-remote-item",
        meta={"name": "contact-2"},
        content=b"pending-content",
        deleted=False,
    )
    edited_remote = MagicMock(
        uid="shared-remote-item",
        meta={"name": "contact-2"},
        content=b"edited-content",
        deleted=False,
    )
    forked_remote = MagicMock(
        uid="fresh-remote-item",
        deleted=False,
        etag="etag-forked",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = lambda envelope: {
        b"owner-envelope": owner_remote,
        b"pending-envelope": pending_remote,
        b"edited-envelope": edited_remote,
    }[envelope]
    item_mgr.create.return_value = forked_remote
    item_mgr.cache_save.return_value = b"forked-envelope"
    col = MagicMock(collection_type="etebase.vcard")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = col
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    assert etebase._backfill_remote_uids() == 1
    assert ItemEntity.get_by_id(pending.id).deleted is False
    assert list(etebase._collection_dirty_get(cache_col)) == []
    (
        ItemEntity.update(eb_item=b"edited-envelope")
        .where(ItemEntity.id == pending.id)
        .execute()
    )

    etebase._retry_unresolved_items(cache_col, col, item_mgr)

    recovered = ItemEntity.get_by_id(pending.id)
    assert ItemEntity.get_by_id(owner.id).remote_uid == "shared-remote-item"
    assert recovered.remote_uid == "fresh-remote-item"
    assert recovered.eb_item == b"forked-envelope"
    assert recovered.deleted is False
    assert recovered.dirty is True
    assert recovered.new is True
    assert models.DavUnresolvedItem.select().count() == 0
    assert list(etebase._collection_dirty_get(cache_col)) == [recovered]
    change = models.DavRevision.get(collection=cache_col)
    assert change.href == "contact-2.vcf"
    assert change.deleted is False
    assert change.etag == "etag-forked"
    item_mgr.create.assert_called_once_with(
        {"name": "contact-2"},
        b"edited-content",
    )


def test_deleted_dirty_new_legacy_duplicate_resolves_without_remote_write(
    mem_db,
    user,
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    owner = ItemEntity.create(
        collection=cache_col,
        uid="contact-1",
        remote_uid="shared-remote-item",
        eb_item=b"owner-envelope",
    )
    pending = ItemEntity.create(
        collection=cache_col,
        uid="contact-2",
        eb_item=b"deleted-envelope",
        deleted=True,
        dirty=True,
        new=True,
    )
    models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="legacy-cache:pending",
        eb_item=b"stale-live-envelope",
        deleted=True,
        reason="legacy_duplicate",
        local_item=pending,
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = lambda envelope: {
        b"stale-live-envelope": MagicMock(
            uid="shared-remote-item",
            deleted=False,
        ),
        b"deleted-envelope": MagicMock(
            uid="shared-remote-item",
            deleted=True,
        ),
    }[envelope]
    etebase = Etebase.__new__(Etebase)
    etebase.user = user

    etebase._retry_unresolved_items(cache_col, MagicMock(), item_mgr)

    resolved = ItemEntity.get_by_id(pending.id)
    assert ItemEntity.get_by_id(owner.id).remote_uid == "shared-remote-item"
    assert resolved.remote_uid is None
    assert resolved.deleted is True
    assert resolved.dirty is False
    assert resolved.new is False
    assert models.DavUnresolvedItem.select().count() == 0
    assert list(etebase._collection_dirty_get(cache_col)) == []
    item_mgr.create.assert_not_called()
    item_mgr.batch.assert_not_called()
    item_mgr.transaction.assert_not_called()


def test_unresolved_retry_preserves_concurrent_local_item_mutation(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    local_item = ItemEntity.create(
        collection=cache_col,
        uid="contact-1",
        eb_item=b"stale-envelope",
    )
    HrefMapper.create(content=local_item, href="contact-1.vcf")
    models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="remote-contact",
        eb_item=b"deferred-envelope",
        reason="legacy_corrupt",
        local_item=local_item,
    )
    remote_item = MagicMock(
        uid="remote-contact",
        deleted=False,
        etag="remote-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.return_value = remote_item

    def concurrent_local_mutation(_item):
        (
            ItemEntity.update(eb_item=b"local-envelope", dirty=True)
            .where(ItemEntity.id == local_item.id)
            .execute()
        )
        return b"remote-envelope"

    item_mgr.cache_save.side_effect = concurrent_local_mutation
    etebase = Etebase.__new__(Etebase)
    etebase.user = user

    etebase._retry_unresolved_items(
        cache_col,
        MagicMock(collection_type="etebase.vcard"),
        item_mgr,
    )

    persisted = ItemEntity.get_by_id(local_item.id)
    assert persisted.eb_item == b"local-envelope"
    assert persisted.dirty is True
    assert persisted.remote_uid is None
    assert models.DavUnresolvedItem.select().count() == 1

    item_mgr.cache_save.side_effect = None
    item_mgr.cache_save.return_value = b"unused-remote-envelope"
    etebase._retry_unresolved_items(
        cache_col,
        MagicMock(collection_type="etebase.vcard"),
        item_mgr,
    )

    recovered = ItemEntity.get_by_id(local_item.id)
    assert recovered.eb_item == b"local-envelope"
    assert recovered.dirty is True
    assert recovered.remote_uid == "remote-contact"
    assert models.DavUnresolvedItem.select().count() == 0


def test_clean_unresolved_retry_defers_concurrent_local_revival(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    ItemEntity.create(
        collection=cache_col,
        uid="owner",
        remote_uid="shared-remote-item",
        eb_item=b"owner-envelope",
    )
    local_item = ItemEntity.create(
        collection=cache_col,
        uid="quarantined",
        eb_item=b"stale-envelope",
        deleted=True,
    )
    unresolved = models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="legacy-cache:quarantined",
        eb_item=b"stale-envelope",
        deleted=True,
        reason="legacy_corrupt",
        local_item=local_item,
    )
    stale_item = MagicMock(
        uid="shared-remote-item",
        meta={"name": "quarantined"},
        content=b"stale-content",
        deleted=False,
    )
    item_mgr = MagicMock()

    def revive_during_parse(_envelope):
        (
            ItemEntity.update(
                eb_item=b"revived-envelope",
                deleted=False,
                dirty=True,
            )
            .where(ItemEntity.id == local_item.id)
            .execute()
        )
        return stale_item

    item_mgr.cache_load.side_effect = revive_during_parse
    etebase = Etebase.__new__(Etebase)
    etebase.user = user

    etebase._retry_unresolved_items(cache_col, MagicMock(), item_mgr)

    revived = ItemEntity.get_by_id(local_item.id)
    assert revived.eb_item == b"revived-envelope"
    assert revived.deleted is False
    assert revived.dirty is True
    assert models.DavUnresolvedItem.get_by_id(unresolved.id)
    item_mgr.create.assert_not_called()


def test_attached_retry_defers_concurrent_identity_and_quarantine_change(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    local_item = ItemEntity.create(
        collection=cache_col,
        uid="pending",
        eb_item=b"pending-envelope",
        dirty=True,
        new=True,
    )
    unresolved = models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="legacy-cache:pending",
        eb_item=b"pending-envelope",
        reason="legacy_corrupt",
        local_item=local_item,
    )
    parsed_item = MagicMock(uid="parsed-remote", deleted=False)
    item_mgr = MagicMock()

    def mutate_ownership_during_parse(_envelope):
        (
            ItemEntity.update(remote_uid="concurrent-remote")
            .where(ItemEntity.id == local_item.id)
            .execute()
        )
        (
            models.DavUnresolvedItem.update(
                reason="concurrent_update",
                attempts=7,
            )
            .where(models.DavUnresolvedItem.id == unresolved.id)
            .execute()
        )
        return parsed_item

    item_mgr.cache_load.side_effect = mutate_ownership_during_parse
    etebase = Etebase.__new__(Etebase)
    etebase.user = user

    etebase._retry_unresolved_items(cache_col, MagicMock(), item_mgr)

    assert ItemEntity.get_by_id(local_item.id).remote_uid == "concurrent-remote"
    retained = models.DavUnresolvedItem.get_by_id(unresolved.id)
    assert retained.reason == "concurrent_update"
    assert retained.attempts == 7
    item_mgr.create.assert_not_called()


def test_unresolved_retry_bookkeeping_uses_immediate_transactions(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    failed = models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="failed-item",
        eb_item=b"failed-envelope",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("private parser details")
    transaction_states = []
    original_execute_sql = mem_db.execute_sql

    def inspect_execute(sql, params=None, commit=None):
        if sql.startswith('UPDATE "davunresolveditem"'):
            transaction_states.append(mem_db.in_transaction())
        return original_execute_sql(sql, params, commit)

    etebase = Etebase.__new__(Etebase)
    etebase.user = user
    with patch.object(mem_db, "execute_sql", side_effect=inspect_execute):
        etebase._retry_unresolved_items(cache_col, MagicMock(), item_mgr)

    assert models.DavUnresolvedItem.get_by_id(failed.id).attempts == 1
    assert transaction_states == [True]


def test_unresolved_retry_resolution_delete_uses_immediate_transaction(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    resolved = models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="resolved-item",
        eb_item=b"resolved-envelope",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.return_value = MagicMock(uid="resolved-item")
    transaction_states = []
    original_execute_sql = mem_db.execute_sql

    def inspect_execute(sql, params=None, commit=None):
        if sql.startswith('DELETE FROM "davunresolveditem"'):
            transaction_states.append(mem_db.in_transaction())
        return original_execute_sql(sql, params, commit)

    etebase = Etebase.__new__(Etebase)
    etebase.user = user
    apply_states = []

    def apply_without_resolving(*_args, **kwargs):
        apply_states.append((mem_db.in_transaction(), kwargs["resolve_unresolved"]))
        return True

    etebase._apply_pulled_item = MagicMock(side_effect=apply_without_resolving)
    with patch.object(mem_db, "execute_sql", side_effect=inspect_execute):
        etebase._retry_unresolved_items(cache_col, MagicMock(), item_mgr)

    assert models.DavUnresolvedItem.get_or_none(id=resolved.id) is None
    assert transaction_states == [True]
    assert apply_states == [(True, False)]


def test_unattached_retry_defers_concurrent_quarantine_refresh(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    unresolved = models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="remote-item",
        eb_item=b"stale-envelope",
    )
    item_mgr = MagicMock()

    def refresh_during_parse(_envelope):
        (
            models.DavUnresolvedItem.update(
                eb_item=b"fresh-envelope",
                attempts=3,
            )
            .where(models.DavUnresolvedItem.id == unresolved.id)
            .execute()
        )
        return MagicMock(uid="remote-item")

    item_mgr.cache_load.side_effect = refresh_during_parse
    etebase = Etebase.__new__(Etebase)
    etebase.user = user
    etebase._apply_pulled_item = MagicMock(return_value=True)

    etebase._retry_unresolved_items(cache_col, MagicMock(), item_mgr)

    retained = models.DavUnresolvedItem.get_by_id(unresolved.id)
    assert retained.eb_item == b"fresh-envelope"
    assert retained.attempts == 3
    etebase._apply_pulled_item.assert_not_called()


def test_attached_cache_load_failure_defers_concurrent_local_change(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    local_item = ItemEntity.create(
        collection=cache_col,
        uid="pending",
        eb_item=b"stale-envelope",
        dirty=True,
    )
    unresolved = models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="legacy-cache:pending",
        eb_item=b"stale-envelope",
        reason="legacy_corrupt",
        local_item=local_item,
    )
    item_mgr = MagicMock()

    def edit_then_fail(_envelope):
        (
            ItemEntity.update(eb_item=b"edited-envelope")
            .where(ItemEntity.id == local_item.id)
            .execute()
        )
        raise ValueError("private parser details")

    item_mgr.cache_load.side_effect = edit_then_fail
    etebase = Etebase.__new__(Etebase)
    etebase.user = user

    etebase._retry_unresolved_items(cache_col, MagicMock(), item_mgr)

    assert ItemEntity.get_by_id(local_item.id).eb_item == b"edited-envelope"
    assert models.DavUnresolvedItem.get_by_id(unresolved.id).attempts == 0


def test_unresolved_retry_integrity_failure_reports_bounded_stage(
    mem_db,
    user,
    monkeypatch,
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="remote-contact",
        eb_item=b"deferred-envelope",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("private parser details")
    monkeypatch.setattr(
        models.DavUnresolvedItem,
        "save",
        MagicMock(side_effect=pw.IntegrityError("private retry details")),
    )
    etebase = Etebase.__new__(Etebase)

    with pytest.raises(BoundedDiagnosticError) as error:
        etebase._retry_unresolved_items(
            cache_col,
            MagicMock(collection_type="etebase.vcard"),
            item_mgr,
        )

    assert error.value.diagnostic_code == "CacheUnresolvedRetryIntegrityError"
    assert "private retry details" not in str(error.value)


def test_backfill_quarantines_malformed_legacy_envelope(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    malformed = ItemEntity.create(
        collection=cache_col,
        uid="malformed-contact",
        eb_item=b"malformed-cache",
    )
    HrefMapper.create(content=malformed, href="malformed-contact.vcf")
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("private parser details")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock()
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    assert etebase._backfill_remote_uids() == 1

    assert ItemEntity.get_by_id(malformed.id).deleted is True
    quarantine = models.DavUnresolvedItem.get(collection=cache_col)
    assert quarantine.eb_item == b"malformed-cache"
    change = DavChange.get(collection=cache_col)
    assert change.href == "malformed-contact.vcf"
    assert change.deleted is True

    quarantine.attempts = 8
    quarantine.save(only=[models.DavUnresolvedItem.attempts])
    item_mgr.cache_load.reset_mock()
    etebase._retry_unresolved_items(cache_col, col_mgr.cache_load.return_value, item_mgr)
    etebase._retry_unresolved_items(cache_col, col_mgr.cache_load.return_value, item_mgr)

    assert models.DavUnresolvedItem.get_by_id(quarantine.id).attempts == 8
    item_mgr.cache_load.assert_not_called()


def test_backfill_preserves_malformed_dirty_new_item_until_retry(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    pending = ItemEntity.create(
        collection=cache_col,
        uid="pending-contact",
        eb_item=b"malformed-local-envelope",
        dirty=True,
        new=True,
    )
    HrefMapper.create(content=pending, href="pending-contact.vcf")
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("private parser details")
    col = MagicMock(collection_type="etebase.vcard")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = col
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    assert etebase._backfill_remote_uids() == 1

    preserved = ItemEntity.get_by_id(pending.id)
    assert preserved.deleted is False
    assert preserved.dirty is True
    assert preserved.new is True
    assert models.DavRevision.select().count() == 0
    quarantine = models.DavUnresolvedItem.get(collection=cache_col)
    assert quarantine.local_item_id == pending.id
    assert quarantine.deleted is False
    assert list(etebase._collection_dirty_get(cache_col)) == []
    quarantine.attempts = local_cache_module.DAV_UNRESOLVED_RETRY_LIMIT
    quarantine.save(only=[models.DavUnresolvedItem.attempts])

    remote_item = MagicMock(uid="remote-contact", deleted=False)
    item_mgr.cache_load.side_effect = None
    item_mgr.cache_load.return_value = remote_item
    item_mgr.cache_save.return_value = b"remote-envelope"
    etebase._retry_unresolved_items(cache_col, col, item_mgr)

    recovered = ItemEntity.get_by_id(pending.id)
    assert recovered.deleted is False
    assert recovered.dirty is True
    assert recovered.new is True
    assert recovered.remote_uid == "remote-contact"
    assert models.DavUnresolvedItem.select().count() == 0
    assert list(etebase._collection_dirty_get(cache_col)) == [recovered]


def test_backfill_quarantine_advances_past_retained_revision(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
        dav_revision=0,
    )
    malformed = ItemEntity.create(
        collection=cache_col,
        uid="malformed-contact",
        eb_item=b"malformed-cache",
    )
    HrefMapper.create(content=malformed, href="malformed-contact.vcf")
    models.DavRevision.create(
        collection=cache_col,
        href="retained-contact.vcf",
        revision=1,
        deleted=True,
        state_hash="retained-state",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("private parser details")
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock()
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    assert etebase._backfill_remote_uids() == 1

    assert CollectionEntity.get_by_id(cache_col.id).dav_revision == 2
    assert [
        row.revision
        for row in models.DavRevision.select()
        .where(models.DavRevision.collection == cache_col)
        .order_by(models.DavRevision.revision)
    ] == [1, 2]
    assert models.DavUnresolvedItem.get(collection=cache_col).reason == (
        "legacy_corrupt"
    )


def test_partial_upgrade_backfill_sync_dav_read_and_restart_is_idempotent(
    mem_db,
    user,
):
    from silentsuite_bridge.radicale.storage import Collection

    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
        dav_revision=0,
    )
    legacy = ItemEntity.create(
        collection=cache_col,
        uid="remote-contact",
        eb_item=b"legacy-envelope",
    )
    HrefMapper.create(content=legacy, href="legacy-contact.vcf")
    models.DavRevision.create(
        collection=cache_col,
        href="retained-contact.vcf",
        revision=1,
        deleted=True,
        state_hash="retained-state",
    )

    remote_item = MagicMock(
        uid="remote-contact",
        meta={},
        deleted=False,
        etag="remote-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("legacy parser failure")
    item_mgr.cache_save.return_value = b"remote-envelope"
    remote_collection = MagicMock(
        uid="contacts",
        col_type="etebase.vcard",
        collection_type="etebase.vcard",
    )
    remote_collection.list.return_value = []
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = remote_collection
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr

    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.username = user.username
    etebase.server_identity = cache_server_identity(None)
    etebase._set_db(mem_db, adopt_legacy=True)

    cache_col = CollectionEntity.get_by_id(cache_col.id)
    assert cache_col.dav_revision == 2
    assert models.DavUnresolvedItem.select().count() == 1

    item_mgr.cache_load.side_effect = None
    item_mgr.cache_load.return_value = remote_item
    etebase.sync_collection_list = MagicMock()
    etebase.list = MagicMock(return_value=[MagicMock(uid="contacts")])

    def sync_collection(_uid):
        etebase._retry_unresolved_items(cache_col, remote_collection, item_mgr)
        etebase._apply_pulled_item(
            cache_col,
            remote_collection,
            item_mgr,
            remote_item,
        )

    etebase.sync_collection = sync_collection
    etebase.sync()

    migrated = ItemEntity.get_by_id(legacy.id)
    assert migrated.remote_uid == "remote-contact"
    assert migrated.deleted is False
    assert models.DavUnresolvedItem.select().count() == 0

    storage = MagicMock()
    storage.etesync = MagicMock()
    storage.etesync.get.return_value = remote_collection
    remote_collection.cache_col = cache_col
    token, _hrefs = Collection(storage, f"/{user.username}/contacts").sync(None)
    assert token.startswith("http://radicale.org/ns/sync/")

    revision_before_restart = CollectionEntity.get_by_id(
        cache_col.id
    ).dav_revision
    restart = Etebase.__new__(Etebase)
    restart.etebase = account
    restart.username = user.username
    restart.server_identity = etebase.server_identity
    restart._set_db(mem_db)

    assert CollectionEntity.get_by_id(cache_col.id).dav_revision == (
        revision_before_restart
    )
    assert ItemEntity.select().count() == 1
    assert models.DavUnresolvedItem.select().count() == 0


def test_pulled_item_without_name_reuses_identityless_legacy_uid(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    legacy = ItemEntity.create(
        collection=cache_col,
        uid="remote-contact",
        eb_item=b"legacy-envelope",
    )
    HrefMapper.create(content=legacy, href="legacy-contact.vcf")
    item = MagicMock(
        uid="remote-contact",
        meta={},
        deleted=False,
        etag="remote-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"remote-envelope"
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(
        cache_col,
        MagicMock(collection_type="etebase.vcard"),
        item_mgr,
        item,
    ) is True

    rows = list(ItemEntity.select().where(ItemEntity.collection == cache_col))
    assert len(rows) == 1
    assert rows[0].id == legacy.id
    assert rows[0].remote_uid == "remote-contact"
    assert rows[0].eb_item == b"remote-envelope"
    assert HrefMapper.get(content=rows[0]).href == "legacy-contact.vcf"


def test_pulled_item_integrity_failure_reports_bounded_stage(
    mem_db,
    user,
    monkeypatch,
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    item = MagicMock(
        uid="remote-contact",
        meta={},
        deleted=False,
        etag="remote-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"remote-envelope"
    etebase = Etebase.__new__(Etebase)
    monkeypatch.setattr(
        ItemEntity,
        "save",
        MagicMock(side_effect=pw.IntegrityError("private row details")),
    )

    with pytest.raises(BoundedDiagnosticError) as error:
        etebase._apply_pulled_item(
            cache_col,
            MagicMock(collection_type="etebase.vcard"),
            item_mgr,
            item,
        )

    assert error.value.diagnostic_code == "CachePullItemIntegrityError"
    assert "private row details" not in str(error.value)


def test_pulled_carddav_item_uses_single_segment_opaque_href(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    col = MagicMock(collection_type="etebase.vcard")
    item = MagicMock(
        uid="remote-item-unsafe",
        meta={"name": "urn:uuid:contact/with/slashes"},
        deleted=False,
        etag="etag-unsafe",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"item-cache"
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(cache_col, col, item_mgr, item) is True

    cache_item = ItemEntity.get(remote_uid="remote-item-unsafe")
    mapper = HrefMapper.get(content=cache_item)
    assert cache_item.uid == "urn:uuid:contact/with/slashes"
    assert mapper.href.endswith(".vcf")
    assert "/" not in mapper.href


def test_pulled_item_replaces_provisional_mapper_with_encrypted_shared_href(
    mem_db,
    user,
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="calendar",
        eb_col=b"collection-cache",
    )
    cache_item = ItemEntity.create(
        collection=cache_col,
        uid="event-name",
        remote_uid="remote-event",
        eb_item=b"old-envelope",
    )
    HrefMapper.create(
        content=cache_item,
        href=local_cache_module.opaque_dav_href("remote-event", ".ics"),
    )
    models.DavSyncToken.create(
        collection=cache_col,
        token="existing-token",
        revision=0,
        created_at=1,
    )
    item = MagicMock(
        uid="remote-event",
        meta={"name": "event-name", "dav_href": "shared-event.ics"},
        deleted=False,
        etag="shared-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"shared-envelope"
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(
        cache_col,
        MagicMock(collection_type="etebase.vevent"),
        item_mgr,
        item,
    ) is True

    assert HrefMapper.get(content=cache_item).href == "shared-event.ics"
    assert models.DavSyncToken.select().where(
        models.DavSyncToken.collection == cache_col
    ).count() == 0


def test_shared_href_collision_owner_is_independent_of_pull_order(mem_db, user):
    def pull_in_order(collection_uid, remote_uids):
        cache_col = CollectionEntity.create(
            local_user=user,
            uid=collection_uid,
            eb_col=collection_uid.encode(),
        )
        etebase = Etebase.__new__(Etebase)
        item_mgr = MagicMock()
        item_mgr.cache_save.side_effect = lambda item: item.uid.encode()
        for remote_uid in remote_uids:
            item = MagicMock(
                uid=remote_uid,
                meta={
                    "name": f"name-{remote_uid}",
                    "dav_href": "shared-event.ics",
                },
                deleted=False,
                etag=f"etag-{remote_uid}",
            )
            assert etebase._apply_pulled_item(
                cache_col,
                MagicMock(collection_type="etebase.vevent"),
                item_mgr,
                item,
            ) is True
        return {
            mapper.content.remote_uid: mapper.href
            for mapper in (
                HrefMapper.select(HrefMapper, ItemEntity)
                .join(ItemEntity)
                .where(ItemEntity.collection == cache_col)
            )
        }

    forward = pull_in_order("calendar-forward", ["remote-a", "remote-b"])
    reverse = pull_in_order("calendar-reverse", ["remote-b", "remote-a"])

    assert forward == reverse
    assert forward == {
        "remote-a": "shared-event.ics",
        "remote-b": local_cache_module.opaque_dav_href("remote-b", ".ics"),
    }


def test_shared_href_collision_with_opaque_fallback_is_replica_deterministic(
    mem_db,
    user,
):
    opaque_b = local_cache_module.opaque_dav_href("remote-b", ".ics")
    specs = {
        "remote-a": {"name": "name-a", "dav_href": opaque_b},
        "remote-b": {"name": "name-b"},
    }

    def pull_in_order(collection_uid, remote_uids):
        cache_col = CollectionEntity.create(
            local_user=user,
            uid=collection_uid,
            eb_col=collection_uid.encode(),
        )
        etebase = Etebase.__new__(Etebase)
        item_mgr = MagicMock()
        item_mgr.cache_save.side_effect = lambda item: item.uid.encode()
        for remote_uid in remote_uids:
            item = MagicMock(
                uid=remote_uid,
                meta=specs[remote_uid],
                deleted=False,
                etag=f"etag-{remote_uid}",
            )
            assert etebase._apply_pulled_item(
                cache_col,
                MagicMock(collection_type="etebase.vevent"),
                item_mgr,
                item,
            ) is True
        return {
            mapper.content.remote_uid: mapper.href
            for mapper in (
                HrefMapper.select(HrefMapper, ItemEntity)
                .join(ItemEntity)
                .where(ItemEntity.collection == cache_col)
            )
        }

    forward = pull_in_order("fallback-forward", ["remote-a", "remote-b"])
    reverse = pull_in_order("fallback-reverse", ["remote-b", "remote-a"])

    assert forward == reverse
    assert forward == {
        "remote-a": opaque_b,
        "remote-b": local_cache_module.opaque_dav_href("remote-b:1", ".ics"),
    }


def test_href_allocator_handles_long_collision_chain_without_recursion(
    mem_db,
    user,
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="long-collision-chain",
        eb_col=b"collection-cache",
    )
    initial_href = local_cache_module.opaque_dav_href("0001", ".ics")
    for index in range(1, 1101):
        identity = f"{index:04d}"
        item = ItemEntity.create(
            collection=cache_col,
            uid=f"item-{identity}",
            remote_uid=identity,
            eb_item=identity.encode(),
        )
        if index == 1:
            href = initial_href
        elif index == 2:
            href = local_cache_module.opaque_dav_href("0001:1", ".ics")
        else:
            href = local_cache_module.opaque_dav_href(f"{index - 1:04d}", ".ics")
        HrefMapper.create(content=item, href=href)

    target = ItemEntity.create(
        collection=cache_col,
        uid="item-0000",
        remote_uid="0000",
        eb_item=b"0000",
    )

    mapper = local_cache_module.ensure_dav_href(
        target,
        initial_href,
        ".ics",
    )

    hrefs = [
        row.href
        for row in (
            HrefMapper.select(HrefMapper)
            .join(ItemEntity)
            .where(ItemEntity.collection == cache_col)
        )
    ]
    assert mapper.href == initial_href
    assert len(hrefs) == 1101
    assert len(set(hrefs)) == 1101


def test_href_allocator_resolves_all_legacy_claimants_for_one_href(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="multiway-collision",
        eb_col=b"collection-cache",
    )
    shared_href = "shared-event.ics"
    for identity in ("remote-b", "remote-c", "remote-d"):
        item = ItemEntity.create(
            collection=cache_col,
            uid=f"item-{identity}",
            remote_uid=identity,
            eb_item=identity.encode(),
        )
        HrefMapper.create(content=item, href=shared_href)
    target = ItemEntity.create(
        collection=cache_col,
        uid="item-remote-a",
        remote_uid="remote-a",
        eb_item=b"remote-a",
    )

    mapper = local_cache_module.ensure_dav_href(
        target,
        shared_href,
        ".ics",
    )

    mappings = {
        row.content.remote_uid: row.href
        for row in (
            HrefMapper.select(HrefMapper, ItemEntity)
            .join(ItemEntity)
            .where(ItemEntity.collection == cache_col)
        )
    }
    assert mapper.href == shared_href
    assert mappings["remote-a"] == shared_href
    assert len(set(mappings.values())) == 4


def test_equal_normalized_identities_do_not_use_local_row_order(mem_db, user):
    shared_href = "shared-event.ics"

    def allocate(collection_uid, first_kind):
        cache_col = CollectionEntity.create(
            local_user=user,
            uid=collection_uid,
            eb_col=collection_uid.encode(),
        )
        specs = {
            "legacy": {
                "uid": "shared-identity",
                "remote_uid": None,
                "eb_item": b"legacy-cache",
            },
            "remote": {
                "uid": "different-cache-uid",
                "remote_uid": "shared-identity",
                "eb_item": b"remote-cache",
            },
        }
        first = ItemEntity.create(collection=cache_col, **specs[first_kind])
        HrefMapper.create(content=first, href=shared_href)
        second_kind = "remote" if first_kind == "legacy" else "legacy"
        second = ItemEntity.create(collection=cache_col, **specs[second_kind])
        local_cache_module.ensure_dav_href(second, shared_href, ".ics")
        return {
            (row.content.remote_uid, row.content.uid): row.href
            for row in (
                HrefMapper.select(HrefMapper, ItemEntity)
                .join(ItemEntity)
                .where(ItemEntity.collection == cache_col)
            )
        }

    legacy_first = allocate("identity-order-one", "legacy")
    remote_first = allocate("identity-order-two", "remote")

    assert legacy_first == remote_first
    assert legacy_first[(None, "shared-identity")] == shared_href
    assert legacy_first[("shared-identity", "different-cache-uid")] == (
        local_cache_module.opaque_dav_href("shared-identity", ".ics")
    )


def test_retained_tombstone_keeps_href_ownership_across_insertion_order(
    mem_db,
    user,
):
    shared_href = "retained-tombstone.ics"

    def allocate(collection_uid, tombstone_first):
        cache_col = CollectionEntity.create(
            local_user=user,
            uid=collection_uid,
            eb_col=collection_uid.encode(),
        )
        specs = {
            "tombstone": {
                "uid": "z-tombstone",
                "remote_uid": "z-tombstone",
                "eb_item": b"deleted-cache",
                "deleted": True,
            },
            "live": {
                "uid": "a-live",
                "remote_uid": "a-live",
                "eb_item": b"live-cache",
                "deleted": False,
            },
        }
        first_kind = "tombstone" if tombstone_first else "live"
        second_kind = "live" if tombstone_first else "tombstone"
        first = ItemEntity.create(collection=cache_col, **specs[first_kind])
        HrefMapper.create(content=first, href=shared_href)
        second = ItemEntity.create(collection=cache_col, **specs[second_kind])
        local_cache_module.ensure_dav_href(second, shared_href, ".ics")
        return {
            row.content.remote_uid: row.href
            for row in (
                HrefMapper.select(HrefMapper, ItemEntity)
                .join(ItemEntity)
                .where(ItemEntity.collection == cache_col)
            )
        }

    tombstone_first = allocate("tombstone-order-one", True)
    live_first = allocate("tombstone-order-two", False)

    assert tombstone_first == live_first
    assert tombstone_first["z-tombstone"] == shared_href
    assert tombstone_first["a-live"] == local_cache_module.opaque_dav_href(
        "a-live", ".ics"
    )


def test_pulled_item_hash_is_captured_under_immediate_writer_lock(
    mem_db, user, monkeypatch,
):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    item = MagicMock(
        uid="remote-contact",
        meta={"name": "contact-name"},
        deleted=False,
        etag="remote-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"remote-envelope"
    active = False
    lock_types = []
    original_atomic = mem_db.atomic
    original_hash = local_cache_module.dav_collection_state_hash

    @contextmanager
    def tracked_atomic(*args, **kwargs):
        nonlocal active
        lock_types.append(
            (
                args[0] if args else kwargs.get("lock_type"),
                mem_db.in_transaction(),
            )
        )
        with original_atomic(*args, **kwargs):
            active = True
            try:
                yield
            finally:
                active = False

    def checked_hash(collection):
        assert active is True
        return original_hash(collection)

    monkeypatch.setattr(mem_db, "atomic", tracked_atomic)
    monkeypatch.setattr(
        local_cache_module,
        "dav_collection_state_hash",
        checked_hash,
    )
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(
        cache_col,
        MagicMock(collection_type="etebase.vcard"),
        item_mgr,
        item,
    ) is True
    assert ("IMMEDIATE", False) in lock_types


def test_remote_pull_cannot_overwrite_newer_dirty_local_item(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    cache_item = ItemEntity.create(
        collection=cache_col,
        uid="contact-name",
        remote_uid="remote-contact",
        eb_item=b"newer-local-write",
        dirty=True,
    )
    HrefMapper.create(content=cache_item, href="contact.vcf")
    remote_item = MagicMock(
        uid="remote-contact",
        meta={"name": "contact-name"},
        deleted=False,
        etag="stale-remote-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"stale-remote-envelope"
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(
        cache_col,
        MagicMock(collection_type="etebase.vcard"),
        item_mgr,
        remote_item,
    ) == "preserved"

    persisted = ItemEntity.get_by_id(cache_item.id)
    assert persisted.eb_item == b"newer-local-write"
    assert persisted.dirty is True
    assert cache_col.dav_revision == 0
    item_mgr.cache_save.assert_not_called()


def test_unknown_tombstone_cannot_rebind_identity_bound_contact(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    bound = ItemEntity.create(
        collection=cache_col,
        uid="contact-name",
        remote_uid="remote-original",
        eb_item=b"original-cache",
    )
    HrefMapper.create(content=bound, href="contact-name.vcf")
    # An unrelated identityless row keeps the unknown deletion ambiguous.
    ItemEntity.create(
        collection=cache_col,
        uid="legacy-unrelated",
        remote_uid=None,
        eb_item=b"legacy-cache",
    )
    col = MagicMock(collection_type="etebase.vcard")
    tombstone = MagicMock(
        uid="remote-unrelated",
        meta={"name": "contact-name"},
        deleted=True,
        etag="deleted-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"tombstone-cache"
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(
        cache_col, col, item_mgr, tombstone
    ) is False

    refreshed = ItemEntity.get_by_id(bound.id)
    assert refreshed.remote_uid == "remote-original"
    assert refreshed.deleted is False
    unresolved = models.DavUnresolvedItem.get(collection=cache_col)
    assert unresolved.remote_uid == "remote-unrelated"
    assert DavChange.select().count() == 0


def test_colliding_live_remote_item_is_quarantined_without_blocking_pull(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    bound = ItemEntity.create(
        collection=cache_col,
        uid="contact-name",
        remote_uid="remote-original",
        eb_item=b"original-cache",
    )
    HrefMapper.create(content=bound, href="contact-name.vcf")
    live_collision = MagicMock(
        uid="remote-unrelated",
        meta={"name": "contact-name"},
        deleted=False,
        etag="live-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"collision-cache"
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(
        cache_col,
        MagicMock(collection_type="etebase.vcard"),
        item_mgr,
        live_collision,
    ) is False

    refreshed = ItemEntity.get_by_id(bound.id)
    assert refreshed.remote_uid == "remote-original"
    assert refreshed.deleted is False
    unresolved = models.DavUnresolvedItem.get(collection=cache_col)
    assert unresolved.remote_uid == "remote-unrelated"
    assert unresolved.deleted is False
    assert ItemEntity.select().where(ItemEntity.collection == cache_col).count() == 1


def test_full_sync_reports_durable_unresolved_conflicts(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="remote-unresolved",
        eb_item=b"unresolved-cache",
        deleted=False,
    )
    etebase = Etebase.__new__(Etebase)
    etebase.user = user
    etebase.sync_collection_list = MagicMock()
    etebase.list = MagicMock(return_value=[])

    with pytest.raises(
        local_cache_module.DavUnresolvedItemsError,
        match="synchronization is incomplete",
    ):
        etebase.sync()


def test_metadata_fallback_only_claims_legacy_identityless_row(mem_db, user):
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    legacy = ItemEntity.create(
        collection=cache_col,
        uid="legacy-contact",
        remote_uid=None,
        eb_item=b"legacy-cache",
    )
    HrefMapper.create(content=legacy, href="legacy-contact.vcf")
    col = MagicMock(collection_type="etebase.vcard")
    tombstone = MagicMock(
        uid="remote-legacy",
        meta={"name": "legacy-contact"},
        deleted=True,
        etag="deleted-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"tombstone-cache"
    etebase = Etebase.__new__(Etebase)

    assert etebase._apply_pulled_item(cache_col, col, item_mgr, tombstone)

    refreshed = ItemEntity.get_by_id(legacy.id)
    assert refreshed.remote_uid == "remote-legacy"
    assert refreshed.deleted is True
    assert DavChange.get(collection=cache_col).href == "legacy-contact.vcf"


def test_unmatched_identityless_tombstone_is_quarantined_without_duplicate(tmp_path):
    database = pw.SqliteDatabase(
        str(tmp_path / "unresolved-delete.sqlite"),
        pragmas={"foreign_keys": 1},
    )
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
    user_obj = User.create(username="unresolved@example.com")
    cache_col = CollectionEntity.create(
        local_user=user_obj,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    # An unrelated identityless row keeps the unknown deletion ambiguous.
    legacy = ItemEntity.create(
        collection=cache_col,
        uid="legacy-unrelated",
        remote_uid=None,
        eb_item=b"legacy-cache",
    )
    legacy_state = (
        legacy.uid, legacy.remote_uid, legacy.eb_item, False, False, False
    )
    tombstone = MagicMock(
        uid="remote-missing-1",
        meta={},
        deleted=True,
        etag="deleted-etag",
    )
    item_mgr = MagicMock()
    item_mgr.cache_save.return_value = b"quarantined-envelope"
    item_mgr.list.return_value = MagicMock(
        data=[tombstone],
        done=True,
        stoken="after-unresolved",
    )
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock(collection_type="etebase.vcard")
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user_obj

    etebase.pull_collection(cache_col.uid)

    assert ItemEntity.select().count() == 1
    persisted_legacy = ItemEntity.get_by_id(legacy.id)
    assert (
        persisted_legacy.uid,
        persisted_legacy.remote_uid,
        persisted_legacy.eb_item,
        persisted_legacy.new,
        persisted_legacy.dirty,
        persisted_legacy.deleted,
    ) == legacy_state
    unresolved = models.DavUnresolvedItem.get(collection=cache_col)
    assert unresolved.remote_uid == "remote-missing-1"
    assert unresolved.deleted is True
    assert unresolved.eb_item == b"quarantined-envelope"
    assert CollectionEntity.get_by_id(cache_col.id).local_stoken == "after-unresolved"
    assert DavChange.select().count() == 0

    recovered = ItemEntity.create(
        collection=cache_col,
        uid="contact-recovered",
        remote_uid="remote-missing-1",
        eb_item=b"original-envelope",
    )
    HrefMapper.create(content=recovered, href="contact-recovered.vcf")
    item_mgr.cache_load.return_value = tombstone
    item_mgr.list.return_value = MagicMock(
        data=[],
        done=True,
        stoken="after-retry",
    )

    etebase.pull_collection(cache_col.uid)

    assert ItemEntity.get_by_id(recovered.id).deleted is True
    assert models.DavUnresolvedItem.select().count() == 0
    recovered_change = DavChange.get(
        (DavChange.collection == cache_col)
        & (DavChange.href == "contact-recovered.vcf")
    )
    assert recovered_change.deleted is True


def test_corrupt_quarantine_row_does_not_block_fresh_collection_sync(tmp_path):
    database = pw.SqliteDatabase(
        str(tmp_path / "corrupt-quarantine.sqlite"),
        pragmas={"foreign_keys": 1},
    )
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
    user = User.create(username="corrupt-quarantine@example.com")
    cache_col = CollectionEntity.create(
        local_user=user,
        uid="contacts",
        eb_col=b"collection-cache",
    )
    unresolved = models.DavUnresolvedItem.create(
        collection=cache_col,
        remote_uid="remote-corrupt",
        eb_item=b"corrupt-envelope",
        deleted=True,
    )
    item_mgr = MagicMock()
    item_mgr.cache_load.side_effect = ValueError("private corrupt envelope details")
    item_mgr.list.return_value = MagicMock(
        data=[],
        done=True,
        stoken="after-corrupt-quarantine",
    )
    col_mgr = MagicMock()
    col_mgr.cache_load.return_value = MagicMock(collection_type="etebase.vcard")
    col_mgr.get_item_manager.return_value = item_mgr
    account = MagicMock()
    account.get_collection_manager.return_value = col_mgr
    etebase = Etebase.__new__(Etebase)
    etebase.etebase = account
    etebase.user = user

    etebase.pull_collection(cache_col.uid)

    unresolved = models.DavUnresolvedItem.get_by_id(unresolved.id)
    assert unresolved.attempts == 1
    assert CollectionEntity.get_by_id(cache_col.id).local_stoken == (
        "after-corrupt-quarantine"
    )
    item_mgr.list.assert_called_once()
