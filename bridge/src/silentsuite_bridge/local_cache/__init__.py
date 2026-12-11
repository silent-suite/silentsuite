"""Local cache layer for Etebase data.

Manages a local SQLite database that caches Etebase collections
and items for fast CalDAV/CardDAV responses. Handles bidirectional
sync with the Etebase server.

Forked and adapted from etesync-dav (AGPL-3.0).
Original: https://github.com/etesync/etesync-dav
"""

import hashlib
import logging
import os
import pathlib
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from functools import wraps

import msgpack
import peewee as pw
import vobject
from etebase import Account, Client, CollectionAccessLevel, FetchOptions
from etebase import etebase_python as _etebase_sdk

from .. import birthdays, config, etebase_transport, scheduler_busy
from ..privacy_logging import BoundedDiagnosticError, bounded_exception_class
from ..sync_reports import SERVICE_FOR_TYPE
from . import db, models

logger = logging.getLogger("silentsuite-bridge.cache")
_cache_database_init_lock = threading.RLock()
DAV_UNRESOLVED_RETRY_LIMIT = 8


class DavUnresolvedItemsError(RuntimeError):
    """DAV reconciliation retained pending items."""

    def __init__(self, message, *, unresolved=None, service=None):
        super().__init__(message)
        self.unresolved = unresolved
        self.service = service


def _unresolved_item_is_skipped(unresolved):
    """Return whether a quarantined remote item no longer fails the cycle.

    A live remote item that is no longer retried (exhausted retries, or a
    legacy duplicate) and has no unsynced local change waiting on it only
    stays hidden from DAV clients; failing every later cycle would keep the
    account in error with nothing the user can do. Deletions, rows still
    being retried and rows holding local intent keep failing the cycle.
    """
    if unresolved.deleted:
        return False
    if unresolved.local_item_id is not None:
        local_item = models.ItemEntity.get_or_none(
            models.ItemEntity.id == unresolved.local_item_id
        )
        if local_item is not None and (local_item.dirty or local_item.new):
            return False
    return (
        unresolved.reason == "legacy_duplicate"
        or unresolved.attempts >= DAV_UNRESOLVED_RETRY_LIMIT
    )


class DavCollectionPathError(ValueError):
    """A DAV collection path has more than one live owner."""


class CollectionIntegrityError(ValueError):
    """A listed collection failed its integrity check."""


def collection_verifies(col):
    """Whether a collection's main item verifies under the collection's own key."""
    try:
        return bool(col.verify())
    except Exception:  # noqa: BLE001 - any verify failure means the check failed
        return False


def _verified_collection(col):
    # A collection's wrapped key is not bound to its uid, so its main item is
    # verified before the key is used, tombstones included. Raising leaves the
    # cached collection and its pending local changes in place.
    if not collection_verifies(col):
        logger.warning("Collection rejected (collection_integrity)")
        raise CollectionIntegrityError("collection failed its integrity check")
    return col


def _wrapped_collection_key(eb_col):
    """The collection key, still wrapped, from a collection's cache_save envelope, or None.

    etebase 0.6.1 (etebase-py 0.32.0) stores msgpack [version, data], where data packs the
    collection as an array whose third field is the wrapped key. The envelope is written by the
    binding on this machine, so its shape is not chosen by the server.
    """
    try:
        _version, data = msgpack.unpackb(bytes(eb_col), strict_map_key=False)
        key = msgpack.unpackb(bytes(data), strict_map_key=False)[2]
    except Exception:  # noqa: BLE001 - not an envelope this check can read
        return None
    return key if isinstance(key, bytes) and key else None


def collection_keys_are_distinct(entries):
    """False when two collection uids in (uid, envelope) pairs store byte-identical wrapped keys.

    Every collection key is wrapped with a fresh random nonce, so two collections never share
    wrap bytes unless a stored wrap was copied onto another collection; that is what this
    catches. It does not catch a key wrapped again (a re-invite does that legitimately, so
    wraps are never pinned per uid) or a collection's key changing over time. Pinning the
    key fingerprint itself, as the web and Android clients do, needs a patched etebase-py
    binding that exposes the collection MAC.
    """
    owners = {}
    for uid, eb_col in entries:
        key = _wrapped_collection_key(eb_col)
        if key is not None and owners.setdefault(key, uid) != uid:
            return False
    return True


def _refuse_shared_collection_keys(entries):
    if not collection_keys_are_distinct(entries):
        logger.warning("Collection rejected (collection_key_shared)")
        raise CollectionIntegrityError("collection key is stored for another collection")


def _load_collection(col_mgr, eb_col):
    """A retained collection, verified before its key is used."""
    return _verified_collection(col_mgr.cache_load(eb_col))


class CacheServerIdentityError(ValueError):
    """A retained cache cannot be used for the requested sign-in."""


def cache_server_identity(server_url):
    if server_url is None:
        server_url = config.ETEBASE_SERVER_URL
    return hashlib.sha256(server_url.rstrip("/").encode("utf-8")).hexdigest()


def require_cache_server_identity(retained, requested, *, allow_legacy=False):
    if retained == requested or (retained is None and allow_legacy):
        return
    if retained is None:
        raise CacheServerIdentityError(
            "The server for this local copy is unknown. Remove the account's local "
            "data before signing in. Removing local data can discard unsynced changes."
        )
    raise CacheServerIdentityError(
        "The local copy belongs to a different server. Sign in on that server, "
        "or remove the account's local data before switching servers. "
        "Removing local data can discard unsynced changes."
    )


def resolve_dav_collection_uid(username, segment):
    if getattr(db.database_proxy, "obj", None) is None:
        return segment
    with db.atomic_connection():
        if not db.database_proxy.table_exists("collectionentity"):
            return segment
        matches = list(
            models.CollectionEntity.select(models.CollectionEntity.uid)
            .join(models.User)
            .where(
                (models.User.username == username)
                & ~models.CollectionEntity.deleted
                & ((models.CollectionEntity.uid == segment)
                   | (models.CollectionEntity.dav_href == segment))
            ).limit(2)
        )
    if len(matches) > 1:
        raise DavCollectionPathError("ambiguous DAV collection path")
    return matches[0].uid if matches else segment


def dav_collection_path(username, uid):
    if getattr(db.database_proxy, "obj", None) is None:
        return uid
    with db.atomic_connection():
        if not db.database_proxy.table_exists("collectionentity"):
            return uid
        row = (
            models.CollectionEntity.select(models.CollectionEntity.dav_href)
            .join(models.User)
            .where((models.User.username == username)
                   & (models.CollectionEntity.uid == uid)
                   & ~models.CollectionEntity.deleted)
            .first()
        )
    return row.dav_href if row is not None and row.dav_href else uid


def _bounded_integrity(diagnostic_code):
    """Translate one constrained-write failure into a fixed product code."""

    def decorate(function):
        @wraps(function)
        def wrapped(*args, **kwargs):
            try:
                return function(*args, **kwargs)
            except BoundedDiagnosticError:
                raise
            except pw.IntegrityError:
                raise BoundedDiagnosticError(diagnostic_code) from None

        return wrapped

    return decorate


@contextmanager
def _private_umask():
    old_umask = os.umask(0o077)
    try:
        yield
    finally:
        os.umask(old_umask)


def _ensure_private_cache_dir(path):
    directory = os.path.dirname(path)
    if directory != "":
        if not os.path.exists(directory):
            os.makedirs(directory, mode=0o700)
        os.chmod(directory, 0o700)


def _restrict_cache_database_files(path):
    if not path or path == ":memory:":
        return
    for cache_path in (path, f"{path}-wal", f"{path}-shm"):
        if os.path.exists(cache_path):
            os.chmod(cache_path, 0o600)


def _init_cache_database(db_path=None):
    """Initialize the cache DB proxy only when it is not already initialized.

    Reuse the initialized database only when it targets the requested cache path.
    """
    path = db_path or config.DATABASE_FILE
    database = getattr(db.database_proxy, "obj", None)
    if database is not None:
        if db_path is None:
            return database, False
        current_path = getattr(database, "database", None)
        normalized_current = (
            current_path
            if current_path == ":memory:"
            else os.path.abspath(os.path.expanduser(str(current_path)))
        )
        normalized_requested = (
            path
            if path == ":memory:"
            else os.path.abspath(os.path.expanduser(str(path)))
        )
        if normalized_current == normalized_requested:
            return database, False

    from playhouse.sqlite_ext import SqliteExtDatabase

    _ensure_private_cache_dir(path)

    with _private_umask():
        database = SqliteExtDatabase(
            path,
            timeout=5.0,
            pragmas={
                "journal_mode": "wal",
                "foreign_keys": 1,
            },
        )
    db.database_proxy.initialize(database)
    return database, True


_BASE_CACHE_MODELS = (
    models.Config,
    models.User,
    models.CollectionEntity,
    models.ItemEntity,
    models.HrefMapper,
)


def _create_and_migrate_base_tables(database):
    """Create missing legacy tables, migrate existing ones, then add model indexes."""
    existing_tables = set(database.get_tables())
    for model in _BASE_CACHE_MODELS:
        table_name = model._meta.table_name
        if table_name not in existing_tables:
            model.create_table(safe=True)
            existing_tables.add(table_name)
    _migrate_cache_schema(database)
    database.create_tables(_BASE_CACHE_MODELS, safe=True)


def _ensure_cache_tables(database):
    with _private_umask(), database.atomic():
        _create_and_migrate_base_tables(database)
        database.create_tables(
            [
                models.DavChange,
                models.DavRevision,
                models.DavSyncToken,
                models.DavUnresolvedItem,
                models.SchemaMigration,
                models.ExternalDavAlias,
                models.ExternalDavSubmission,
                models.ExternalDavToken,
            ],
            safe=True,
        )
        models.Config.get_or_create(defaults={"db_version": 1})
        models.SchemaMigration.get_or_create(
            name="dav-revision-v1",
            defaults={"applied_at": get_millis()},
        )
        _activate_dav_revision_ledger()
        _activate_external_calendar_discovery()
    _restrict_cache_database_files(getattr(database, "database", None))


def _migrate_user_server_identity(database):
    if "server_identity" not in {column.name for column in database.get_columns("user")}:
        database.execute_sql('ALTER TABLE "user" ADD COLUMN server_identity VARCHAR(255)')


def _migrate_cache_schema(database):
    """Add cache columns without changing the legacy db_version value."""
    tables = set(database.get_tables())
    if "user" in tables:
        _migrate_user_server_identity(database)
    if "collectionentity" not in tables or "itementity" not in tables:
        return

    indexes = {
        row[0] for row in database.execute_sql("SELECT name FROM sqlite_master WHERE type='index'")
    }
    collection_columns = {column.name for column in database.get_columns("collectionentity")}
    item_columns = {column.name for column in database.get_columns("itementity")}
    if "dav_href" not in collection_columns:
        database.execute_sql("ALTER TABLE collectionentity ADD COLUMN dav_href VARCHAR(255)")
    if "dav_revision" not in collection_columns:
        database.execute_sql(
            "ALTER TABLE collectionentity "
            "ADD COLUMN dav_revision INTEGER NOT NULL DEFAULT 0"
        )
    if "remote_uid" not in item_columns:
        database.execute_sql(
            "ALTER TABLE itementity ADD COLUMN remote_uid VARCHAR(255)"
        )
    if "itementity_collection_remote_uid" not in indexes:
        try:
            database.execute_sql(
                "CREATE UNIQUE INDEX IF NOT EXISTS "
                "itementity_collection_remote_uid "
                "ON itementity (collection_id, remote_uid)"
            )
        except pw.IntegrityError:
            raise BoundedDiagnosticError(
                "CacheSchemaRemoteUidIntegrityError"
            ) from None
    if "davsynctoken" in tables:
        token_columns = {
            column.name for column in database.get_columns("davsynctoken")
        }
        if "state_hash" not in token_columns:
            database.execute_sql(
                "ALTER TABLE davsynctoken ADD COLUMN state_hash VARCHAR(255)"
            )
        if "davsynctoken_collection_revision" not in indexes:
            try:
                database.execute_sql(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "davsynctoken_collection_revision "
                    "ON davsynctoken (collection_id, revision)"
                )
            except pw.IntegrityError:
                raise BoundedDiagnosticError(
                    "CacheSchemaTokenRevisionIntegrityError"
                ) from None
    if "davrevision" in tables:
        revision_columns = {
            column.name for column in database.get_columns("davrevision")
        }
        if "state_hash" not in revision_columns:
            database.execute_sql(
                "ALTER TABLE davrevision ADD COLUMN state_hash VARCHAR(255)"
            )
        if "previous_state_hash" not in revision_columns:
            database.execute_sql(
                "ALTER TABLE davrevision "
                "ADD COLUMN previous_state_hash VARCHAR(255)"
            )
    if "davunresolveditem" in tables:
        unresolved_columns = {
            column.name for column in database.get_columns("davunresolveditem")
        }
        if "reason" not in unresolved_columns:
            database.execute_sql(
                "ALTER TABLE davunresolveditem "
                "ADD COLUMN reason VARCHAR(255) NOT NULL "
                "DEFAULT 'remote_unresolved'"
            )
        if "local_item_id" not in unresolved_columns:
            database.execute_sql(
                "ALTER TABLE davunresolveditem ADD COLUMN local_item_id INTEGER"
            )
    # Ordinary session initialization must remain a reader when no cleanup is due.
    if database.execute_sql(
        "SELECT 1 FROM collectionentity WHERE deleted=1 AND dav_href IS NOT NULL LIMIT 1"
    ).fetchone() is not None:
        database.execute_sql("UPDATE collectionentity SET dav_href=NULL WHERE deleted=1 AND dav_href IS NOT NULL")
    if "collectionentity_local_user_dav_href" not in indexes:
        database.execute_sql(
            "CREATE UNIQUE INDEX IF NOT EXISTS collectionentity_local_user_dav_href "
            "ON collectionentity (local_user_id, dav_href)"
        )


def _activate_dav_revision_ledger():
    """Invalidate pre-ledger tokens once so all retained tokens are provable."""
    database = models.SchemaMigration._meta.database
    with database.atomic():
        _, created = models.SchemaMigration.get_or_create(
            name="dav-revision-chain-v3",
            defaults={"applied_at": get_millis()},
        )
        if created:
            models.DavSyncToken.delete().execute()


def _activate_external_calendar_discovery():
    # A cursor from a native-types-only listing can omit existing linked calendars.
    with db.database_proxy.atomic():
        _, created = models.SchemaMigration.get_or_create(
            name="external-calendar-list-v1", defaults={"applied_at": get_millis()}
        )
        if created:
            models.User.update(stoken=None).execute()


def clear_cached_user(username, db_path=None):
    """Delete one user's cache while serializing proxy setup and migrations."""
    with _cache_database_init_lock:
        return _clear_cached_user_locked(username, db_path)


def _cache_file_exists(path):
    try:
        os.stat(path)
    except FileNotFoundError:
        return False
    return True


@contextmanager
def _cache_reader():
    """Read without creating tables or reconnecting a closed cache proxy."""
    with _cache_database_init_lock:
        table = models.User._meta.table_name
        database = getattr(db.database_proxy, "obj", None)
        if database is not None and not database.is_closed():
            with db.atomic_connection():
                yield database.execute_sql if database.table_exists(table) else None
            return
        path = database.database if database is not None else config.DATABASE_FILE
        if not _cache_file_exists(path):
            yield None
            return
        uri = pathlib.Path(os.path.abspath(path)).as_uri() + "?mode=ro"
        try:
            with _private_umask():
                connection = sqlite3.connect(uri, timeout=5.0, uri=True)
        except sqlite3.OperationalError:
            if _cache_file_exists(path):
                raise
            yield None
            return
        try:
            exists = connection.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                (table,),
            ).fetchone()
            yield connection.execute if exists else None
        finally:
            connection.close()


def list_cached_users():
    """Return usernames that still have rows in the local cache."""
    with _cache_reader() as execute:
        if execute is None:
            return []
        table = models.User._meta.table_name
        return sorted(row[0] for row in execute(f'SELECT username FROM "{table}"'))


def cached_user_server_identity(username):
    """Return (row exists, identity), including a missing legacy column as NULL."""
    with _cache_reader() as execute:
        if execute is None:
            return False, None
        table = models.User._meta.table_name
        result = execute(f'SELECT * FROM "{table}" WHERE username=?', (username,))
        row = result.fetchone()
        if row is None:
            return False, None
        columns = [column[0] for column in result.description]
        return True, row[columns.index("server_identity")] if "server_identity" in columns else None


def clear_unconfigured_cached_users(configured_users, db_path=None):
    """Clear orphaned account caches left by an interrupted deferred removal."""
    configured = {(user or "").strip() for user in configured_users}
    with _cache_database_init_lock:
        database, initialized_here = _init_cache_database(db_path)
        if database.is_closed():
            with _private_umask():
                database.connect(reuse_if_open=True)
        try:
            _ensure_cache_tables(database)
            orphaned = [
                user.username
                for user in models.User.select(models.User.username)
                if user.username not in configured
            ]
        finally:
            if initialized_here and not database.is_closed():
                database.close()
        for username in orphaned:
            _clear_cached_user_locked(username, db_path)
        return len(orphaned)


def _clear_cached_user_locked(username, db_path=None):
    """Delete one user's cached rows without needing a live Etebase session.

    Returns True when a cache user row existed and was deleted. Missing users are
    an idempotent no-op.
    """
    normalized = (username or "").strip()
    if not normalized:
        raise ValueError("Account username is required")

    database, initialized_here = _init_cache_database(db_path)
    if database.is_closed():
        with _private_umask():
            database.connect(reuse_if_open=True)

    try:
        _ensure_cache_tables(database)
        with database.atomic():
            user = models.User.get_or_none(models.User.username == normalized)
            if user is None:
                return False

            collection_ids = [
                col.id
                for col in models.CollectionEntity.select(
                    models.CollectionEntity.id
                ).where(models.CollectionEntity.local_user == user)
            ]
            if collection_ids:
                item_ids = [
                    item.id
                    for item in models.ItemEntity.select(models.ItemEntity.id).where(
                        models.ItemEntity.collection.in_(collection_ids)
                    )
                ]
                if item_ids:
                    models.HrefMapper.delete().where(
                        models.HrefMapper.content.in_(item_ids)
                    ).execute()
                models.ItemEntity.delete().where(
                    models.ItemEntity.collection.in_(collection_ids)
                ).execute()
                models.CollectionEntity.delete().where(
                    models.CollectionEntity.id.in_(collection_ids)
                ).execute()
            user.delete_instance()
            return True
    finally:
        if initialized_here and not database.is_closed():
            database.close()


def _extract_uid(vobject_item):
    """Extract UID from a vobject item, handling wrapper components.

    For VCALENDAR wrappers, the UID is on the child (VEVENT, VTODO, VJOURNAL).
    For VCARD, the UID is directly on the item.
    """
    if hasattr(vobject_item, "uid"):
        return vobject_item.uid.value if hasattr(vobject_item.uid, "value") else str(vobject_item.uid)
    # Try child components for VCALENDAR
    for child_name in ("vevent", "vtodo", "vjournal"):
        child = getattr(vobject_item, child_name, None)
        if child is not None and hasattr(child, "uid"):
            return child.uid.value if hasattr(child.uid, "value") else str(child.uid)
    raise ValueError(f"Cannot extract UID from vobject item: {vobject_item.name}")


def batch(iterable, n=1):
    length = len(iterable)
    for ndx in range(0, length, n):
        yield iterable[ndx : min(ndx + n, length)]


def get_millis():
    return int(round(time.time() * 1000))


def dav_collection_state_hash(cache_col):
    """Keep the legacy content proof, reading optional hrefs in one join."""
    digest = hashlib.sha256()

    def add(value):
        if value is None:
            payload = b"<null>"
        elif isinstance(value, bytes):
            payload = value
        else:
            payload = str(value).encode("utf-8")
        digest.update(len(payload).to_bytes(8, "big"))
        digest.update(payload)

    current_col = models.CollectionEntity.get_by_id(cache_col.id)
    for value in (current_col.eb_col, current_col.new, current_col.dirty,
                  current_col.deleted, current_col.dav_revision):
        add(value)
    rows = (
        models.ItemEntity.select(
            models.ItemEntity.id, models.ItemEntity.uid, models.ItemEntity.remote_uid,
            models.ItemEntity.eb_item, models.ItemEntity.new, models.ItemEntity.dirty,
            models.ItemEntity.deleted, models.HrefMapper.href,
        )
        .join(models.HrefMapper, pw.JOIN.LEFT_OUTER,
              on=(models.HrefMapper.content == models.ItemEntity.id))
        .where(models.ItemEntity.collection == current_col)
        .order_by(models.ItemEntity.id)
        .tuples()
    )
    for row in rows:
        for value in row:
            add(value)
    return digest.hexdigest()


class _DavStateBatch:
    """Carry proof links only within an existing multi-item writer transaction."""

    def __init__(self, cache_col):
        if not db.database_proxy.in_transaction():
            raise RuntimeError("DAV batch requires a writer transaction")
        self.collection = cache_col
        self.initial_hash = dav_collection_state_hash(cache_col)
        self.state_hash = self.initial_hash
        self.prefix = f"dav-batch:{secrets.token_hex(12)}:{cache_col.id}"
        self.last_revision = None
        self.reanchored = False
        self.tainted = False
        self.item_changed = False

    def __enter__(self):
        return self

    def __exit__(self, exc_type, _exc, _traceback):
        if exc_type is None:
            self.finish()

    def marker(self, revision):
        return f"{self.prefix}:{revision}"

    def previous_hash(self):
        if self.tainted:
            # An unrecorded write must break the next historical link.
            return f"{self.prefix}:gap:{secrets.token_hex(8)}"
        return self.state_hash

    def recorded(self, revision):
        self.last_revision = revision
        self.state_hash = self.marker(revision)
        self.tainted = False

    def finish(self):
        if self.last_revision is None:
            if self.reanchored and not self.tainted:
                reanchor_dav_state(self.collection, self.initial_hash)
            return
        current_revision = models.CollectionEntity.get_by_id(self.collection.id).dav_revision
        tail = (
            (models.DavRevision.collection == self.collection.id)
            & (models.DavRevision.revision == current_revision)
            & (models.DavRevision.revision == self.last_revision)
            & (models.DavRevision.state_hash == self.state_hash)
        )
        rows = list(models.DavRevision.select(models.DavRevision.id).where(tail).limit(2))
        if len(rows) != 1:
            raise RuntimeError("DAV batch lost its current proof")
        if self.tainted:
            # A later unrecorded write leaves the current proof unprovable.
            return
        state_hash = dav_collection_state_hash(self.collection)
        changed = models.DavRevision.update(state_hash=state_hash).where(tail).execute()
        if changed != 1:
            raise RuntimeError("DAV batch could not finalize its current proof")


def is_safe_dav_href(href):
    """Return whether href is one conservative, ASCII-safe DAV path segment."""
    return (
        isinstance(href, str)
        and bool(href)
        and href not in {".", ".."}
        and len(href) <= 255
        and re.fullmatch(r"[A-Za-z0-9._-]+", href) is not None
    )


def opaque_dav_href(identity, suffix):
    """Derive a stable opaque href without exposing a remote or legacy identity."""
    return hashlib.sha256(str(identity).encode("utf-8")).hexdigest() + suffix


_dav_href_allocation_lock = threading.RLock()


@contextmanager
def _dav_href_writer_lock(cache_item):
    database = db.database_proxy.obj
    borrowed = database.in_transaction()
    with database.atomic("IMMEDIATE"):
        if borrowed:
            # A nested atomic block is a savepoint, not an IMMEDIATE upgrade.
            database.execute_sql(
                "UPDATE collectionentity SET dav_revision=dav_revision WHERE id=?",
                (cache_item.collection_id,),
            )
        with _dav_href_allocation_lock:
            yield


def ensure_dav_href(
    cache_item, preferred_href, suffix, *, strict=False, replace_existing=False
):
    """Return one collection-unique href, including retained tombstones."""
    def conflicts_for(item, href):
        return list(
            models.HrefMapper.select(models.HrefMapper)
            .join(models.ItemEntity)
            .where(
                (models.HrefMapper.href == href)
                & (models.ItemEntity.collection == item.collection_id)
                & (models.HrefMapper.content != item.id)
            )
            .order_by(models.ItemEntity.remote_uid, models.ItemEntity.uid)
        )

    if not replace_existing:
        mapper = models.HrefMapper.get_or_none(models.HrefMapper.content == cache_item)
        if mapper is not None and is_safe_dav_href(mapper.href) and not conflicts_for(cache_item, mapper.href):
            return mapper

    with _dav_href_writer_lock(cache_item):
        mapper = models.HrefMapper.get_or_none(
            models.HrefMapper.content == cache_item
        )
        candidate = (
            mapper.href
            if mapper is not None and not replace_existing
            else preferred_href
        )
        if not is_safe_dav_href(candidate):
            if strict:
                raise ValueError("invalid DAV href")
            candidate = opaque_dav_href(
                cache_item.remote_uid or cache_item.uid,
                suffix,
            )

        def identity(item):
            return str(item.remote_uid or item.uid)

        def ownership_key(item):
            return (
                0 if item.deleted else 1,
                identity(item),
                str(item.remote_uid or ""),
                str(item.uid or ""),
            )

        def fallback_candidates(item):
            item_identity = identity(item)
            yield opaque_dav_href(item_identity, suffix)
            counter = 1
            while True:
                yield opaque_dav_href(f"{item_identity}:{counter}", suffix)
                counter += 1

        def persist(target_item, target_mapper, href):
            if target_mapper is None:
                return models.HrefMapper.create(content=target_item, href=href)
            if target_mapper.href != href:
                target_mapper.href = href
                target_mapper.save(only=[models.HrefMapper.href])
                models.DavSyncToken.delete().where(
                    models.DavSyncToken.collection == target_item.collection_id
                ).execute()
            return target_mapper

        def next_fallback(target_item, excluded):
            for fallback in fallback_candidates(target_item):
                if fallback in excluded:
                    continue
                return fallback
            raise AssertionError("unreachable DAV href allocation")

        # Resolve collision chains with an explicit stack. A recursive allocator
        # lets attacker-controlled encrypted href metadata exhaust Python's call
        # stack; this loop is bounded by the number of collection items and
        # resolves every retained/legacy claimant, not only the first row.
        max_steps = None
        steps = 0
        stack = [("assign", cache_item, mapper, candidate, frozenset())]
        while stack:
            steps += 1
            if max_steps is not None and steps > max_steps:
                raise RuntimeError("DAV href allocation did not converge")
            operation, target_item, target_mapper, href, excluded = stack.pop()
            if operation == "persist":
                persist(target_item, target_mapper, href)
                continue

            conflict_mappers = conflicts_for(target_item, href)
            if not conflict_mappers:
                persist(target_item, target_mapper, href)
                continue
            if strict:
                raise ValueError("DAV href already exists")
            if max_steps is None:
                item_count = models.ItemEntity.select().where(
                    models.ItemEntity.collection == cache_item.collection_id
                ).count()
                max_steps = max(32, item_count * 8)

            claimants = [(target_item, target_mapper)] + [
                (conflict_mapper.content, conflict_mapper)
                for conflict_mapper in conflict_mappers
            ]
            winner_item, winner_mapper = min(
                claimants,
                key=lambda claimant: ownership_key(claimant[0]),
            )
            losers = sorted(
                (
                    claimant
                    for claimant in claimants
                    if claimant[0].id != winner_item.id
                ),
                key=lambda claimant: ownership_key(claimant[0]),
                reverse=True,
            )
            stack.append(("persist", winner_item, winner_mapper, href, excluded))
            for loser_item, loser_mapper in losers:
                loser_excluded = excluded | {href}
                stack.append(
                    (
                        "assign",
                        loser_item,
                        loser_mapper,
                        next_fallback(loser_item, loser_excluded),
                        loser_excluded,
                    )
                )

        return models.HrefMapper.get(models.HrefMapper.content == cache_item)


def retire_settled_tombstone(cache_item):
    """Drop a settled tombstone so a new item may reuse its local name.

    Only a deletion with no pending local intent and no attached quarantine
    qualifies. Its DAV deletion stays in the change ledger; the caller must
    run inside its writer transaction and record the replacement there, so
    retained tokens see one revision covering both writes. Returns whether
    the row was removed.
    """
    if not cache_item.deleted or cache_item.dirty or cache_item.new:
        return False
    if models.DavUnresolvedItem.select().where(
        models.DavUnresolvedItem.local_item == cache_item
    ).exists():
        return False
    models.HrefMapper.delete().where(
        models.HrefMapper.content == cache_item
    ).execute()
    models.ItemEntity.delete().where(
        models.ItemEntity.id == cache_item.id
    ).execute()
    return True


@_bounded_integrity("CacheRevisionIntegrityError")
def record_dav_change(
    cache_col, href, *, previous_state_hash, etag=None, deleted=False, batch=None
):
    """Atomically advance a collection revision and record its latest href change."""
    with db.database_proxy.atomic("IMMEDIATE"):
        current_revision = models.CollectionEntity.get_by_id(
            cache_col.id
        ).dav_revision
        retained_revision = (
            models.DavRevision.select(pw.fn.MAX(models.DavRevision.revision))
            .where(models.DavRevision.collection == cache_col)
            .scalar()
            or 0
        )
        revision = max(current_revision, retained_revision) + 1
        if batch is not None:
            if batch.collection.id != cache_col.id:
                raise RuntimeError("DAV batch collection mismatch")
            previous_state_hash = batch.previous_hash()
        (
            models.CollectionEntity.update(dav_revision=revision)
            .where(models.CollectionEntity.id == cache_col.id)
            .execute()
        )
        (
            models.DavChange.insert(
                collection=cache_col,
                href=href,
                revision=revision,
                etag=etag,
                deleted=deleted,
            )
            .on_conflict(
                conflict_target=[
                    models.DavChange.collection,
                    models.DavChange.href,
                ],
                update={
                    models.DavChange.revision: revision,
                    models.DavChange.etag: etag,
                    models.DavChange.deleted: deleted,
                },
            )
            .execute()
        )
        models.DavRevision.create(
            collection=cache_col,
            href=href,
            revision=revision,
            etag=etag,
            deleted=deleted,
            previous_state_hash=previous_state_hash,
            state_hash=(batch.marker(revision) if batch is not None
                        else dav_collection_state_hash(cache_col)),
        )
        cache_col.dav_revision = revision
        if batch is not None:
            batch.recorded(revision)
        return revision


def reanchor_dav_state(cache_col, previous_state_hash, *, batch=None):
    """Carry current-revision DAV proofs across a non-DAV-visible cache write.

    Ordinary writers such as the collection-envelope refresh and the upload
    acknowledgement rewrite hashed envelope bytes or dirty/new flags without
    changing anything a DAV client can observe. Without this step every such
    write looks identical to an unledgered downgrade-era mutation, the token
    chain breaks, and the next REPORT from a client holding an older token is
    answered with ``valid-sync-token`` instead of the pending deltas (including
    the literal 404 for a remotely deleted href).

    Only proofs whose stored hash equals ``previous_state_hash`` are moved to
    the post-write hash. Anything else stays unproven, so the integrity guard
    in ``Collection.sync`` keeps failing closed. Must run inside the writer's
    own transaction. Returns True when at least one proof was re-anchored.
    """
    if batch is not None:
        if batch.collection.id != cache_col.id:
            raise RuntimeError("DAV batch collection mismatch")
        # Only these already-proven writes may fold into the batch's tail.
        batch.reanchored = True
        return False
    current_col = models.CollectionEntity.get_by_id(cache_col.id)
    state_hash = dav_collection_state_hash(current_col)
    if state_hash == previous_state_hash:
        return False
    revision = current_col.dav_revision
    moved = (
        models.DavRevision.update(state_hash=state_hash)
        .where(
            (models.DavRevision.collection == current_col)
            & (models.DavRevision.revision == revision)
            & (models.DavRevision.state_hash == previous_state_hash)
        )
        .execute()
    )
    moved += (
        models.DavSyncToken.update(state_hash=state_hash)
        .where(
            (models.DavSyncToken.collection == current_col)
            & (models.DavSyncToken.revision == revision)
            & (models.DavSyncToken.state_hash == previous_state_hash)
        )
        .execute()
    )
    return moved > 0


CONFLICT_COPY_LABEL = " (conflict copy)"
_CONFLICT_COPY_CANDIDATES = 8
_CONFLICT_COPY_COMPONENTS = ("VEVENT", "VTODO", "VJOURNAL")


def _parse_conflict_copy(content):
    """Parse a local edit for its conflict copy; None if it cannot be copied."""
    try:
        parsed = vobject.readOne(content.decode("utf-8"))
    except Exception:
        return None
    if parsed.name == "VCARD":
        return parsed
    if parsed.name == "VCALENDAR" and any(
        child.name in _CONFLICT_COPY_COMPONENTS for child in parsed.getChildren()
    ):
        return parsed
    return None


def _label_conflict_copy(component, label_name, uid):
    """Give one component the copy UID and a recognisable label."""
    if "uid" in component.contents:
        component.uid.value = uid
    else:
        component.add("uid").value = uid
    if label_name in component.contents:
        line = component.contents[label_name][0]
        line.value = f"{line.value}{CONFLICT_COPY_LABEL}"
    else:
        component.add(label_name).value = CONFLICT_COPY_LABEL.strip()


def _conflict_copy_content(parsed, uid):
    """Serialize ``parsed`` as a copy: every item component gets ``uid``.

    All components of an event or task move together, so recurrence
    overrides stay attached to their copied master.
    """
    if parsed.name == "VCARD":
        _label_conflict_copy(parsed, "fn", uid)
    else:
        for child in parsed.getChildren():
            if child.name in _CONFLICT_COPY_COMPONENTS:
                _label_conflict_copy(child, "summary", uid)
    return parsed.serialize().encode("utf-8")


def _log_collection_failure(stage, error):
    """Log one deferred collection failure: no identifiers, message or trace."""
    logger.warning(
        "%s failed; other collections continue (%s)",
        stage,
        bounded_exception_class(error),
    )


# The etebase SDK raises one exception type, ``etebase_python.Error``, for
# every failure: the Rust error variant (Unauthorized, PermissionDenied, ...)
# and the HTTP status are dropped and ``str(error)`` is the server's ``detail``.
# An HTTP 401 from the server's token check carries one of these details
# (server/etebase_server/fastapi/dependencies.py); a 401 without a readable
# detail becomes "Unauthorized" in the SDK. Exact comparison only: the text is
# never logged or stored.
# Expiry, logout and administrative token deletion can all produce
# "Invalid token.". Account.fetch_token() signs a fresh login challenge
# without using the rejected token, so keep explicit sign-in for this error.
_SESSION_REFUSED_DETAILS = frozenset(
    {
        "Invalid token.",
        "Malformed Authorization header.",
        "User inactive or deleted.",
        "Unauthorized",
    }
)


def is_session_refused(error):
    """Return True when the server refused this account's stored session (401)."""
    return (
        isinstance(error, _etebase_sdk.Error)
        and str(error) in _SESSION_REFUSED_DETAILS
    )


class StorageException(Exception):
    pass


class SessionSuperseded(StorageException):
    pass


class DoesNotExist(StorageException):
    pass


class Etebase:
    """Manages an Etebase account with local SQLite cache.

    Handles authentication, sync, and CRUD operations for
    collections and items.
    """

    def _assert_session_current(self):
        checker = getattr(self, "_session_is_current", None)
        if checker is not None and not checker():
            raise SessionSuperseded("Account session was replaced")

    @contextmanager
    def _mutation_session_guard(self):
        guard = getattr(self, "_session_guard", None)
        if guard is None:
            self._assert_session_current()
            yield
            return
        with guard() as current:
            if not current:
                raise SessionSuperseded("Account session was replaced")
            yield

    def __init__(self, username, stored_session, remote_url=None, *, read_only=False, adopt_legacy=False):
        if remote_url is None:
            remote_url = config.ETEBASE_SERVER_URL

        db_path = config.DATABASE_FILE
        self.remote_url = remote_url
        self.stored_session = stored_session
        self.server_identity = cache_server_identity(remote_url)
        self.etebase = etebase_transport.restore(Account, Client, remote_url, stored_session)
        self.username = username

        if read_only:
            self._open_read_only_cache(adopt_legacy=adopt_legacy)
        else:
            self._init_db(db_path, adopt_legacy=adopt_legacy)

    def _open_read_only_cache(self, *, adopt_legacy):
        database = getattr(db.database_proxy, "obj", None)
        if database is None:
            with _cache_database_init_lock:
                if not _cache_file_exists(config.DATABASE_FILE):
                    raise RuntimeError("Local cache is not initialized")
                database, _ = _init_cache_database(config.DATABASE_FILE)
        self._database = database
        with db.atomic_connection():
            # The row can predate the server_identity column.
            user = models.User.select(pw.SQL("*")).where(
                models.User.username == self.username
            ).get()
            if user.server_identity is not None or not adopt_legacy:
                require_cache_server_identity(user.server_identity, self.server_identity)
                self.user = user
                return

        # A configured legacy account can need a one-time metadata write even
        # when its first consumer is a fresh DAV reader.
        with _cache_database_init_lock, _private_umask(), db.atomic_connection():
            _migrate_user_server_identity(database)
            user = models.User.get(username=self.username)
            self.user = self._bind_user_server(user, adopt_legacy=True)

    def _bind_user_server(self, user, *, adopt_legacy):
        if user.server_identity is None and adopt_legacy:
            (
                models.User.update(server_identity=self.server_identity)
                .where((models.User.id == user.id) & models.User.server_identity.is_null())
                .execute()
            )
            user = models.User.get_by_id(user.id)
        require_cache_server_identity(user.server_identity, self.server_identity)
        return user

    def _set_db(self, database, *, adopt_legacy=False):
        self._database = database
        db.database_proxy.initialize(database)

        with _private_umask():
            with db.atomic_connection():
                self._init_db_tables(database)
                user, _ = models.User.get_or_create(
                    username=self.username,
                    defaults={"server_identity": self.server_identity},
                )
                self.user = self._bind_user_server(user, adopt_legacy=adopt_legacy)
                if hasattr(self, "etebase"):
                    unresolved = self._backfill_remote_uids()
                    if unresolved:
                        logger.warning(
                            "Remote identity backfill left %d cached items unresolved",
                            unresolved,
                        )
        _restrict_cache_database_files(getattr(database, "database", None))


    def _init_db(self, db_path, *, adopt_legacy=False):
        _ensure_private_cache_dir(db_path)
        with _cache_database_init_lock:
            database, _ = _init_cache_database(db_path)
            self._set_db(database, adopt_legacy=adopt_legacy)

    def _init_db_tables(self, database, additional_tables=None):
        _create_and_migrate_base_tables(database)
        database.create_tables(
            [
                models.DavChange,
                models.DavRevision,
                models.DavSyncToken,
                models.DavUnresolvedItem,
                models.SchemaMigration,
                models.ExternalDavAlias,
                models.ExternalDavSubmission,
                models.ExternalDavToken,
            ],
            safe=True,
        )
        if additional_tables:
            database.create_tables(additional_tables, safe=True)

        models.Config.get_or_create(defaults={"db_version": 1})
        models.SchemaMigration.get_or_create(
            name="dav-revision-v1",
            defaults={"applied_at": get_millis()},
        )
        _activate_dav_revision_ledger()
        _activate_external_calendar_discovery()
        _restrict_cache_database_files(getattr(database, "database", None))

    @_bounded_integrity("CacheBackfillIntegrityError")
    def _backfill_remote_uids(self):
        """Recover stable Etebase item identities from cached envelopes only."""
        unresolved = 0
        col_mgr = self.etebase.get_collection_manager()
        for cache_col in self.user.collections:
            # Reads cached item identities only; the sync and DAV paths verify the collection.
            col = col_mgr.cache_load(cache_col.eb_col)
            if col.collection_type == config.EXTERNAL_CALENDAR_TYPE:
                continue
            item_mgr = col_mgr.get_item_manager(col)
            items = cache_col.items.where(
                models.ItemEntity.remote_uid.is_null(True)
            ).order_by(
                models.ItemEntity.dirty.asc(),
                models.ItemEntity.new.asc(),
                models.ItemEntity.deleted.asc(),
                models.ItemEntity.id.asc(),
            )
            for cache_item in items:
                existing_quarantine = models.DavUnresolvedItem.get_or_none(
                    (models.DavUnresolvedItem.local_item == cache_item)
                    & models.DavUnresolvedItem.reason.in_(
                        ("legacy_corrupt", "legacy_duplicate")
                    )
                )
                if existing_quarantine is not None:
                    continue
                try:
                    remote_item = item_mgr.cache_load(cache_item.eb_item)
                except Exception:
                    self._quarantine_legacy_cache_item(
                        cache_col,
                        cache_item,
                        reason="legacy_corrupt",
                    )
                    unresolved += 1
                    continue
                try:
                    cache_item.remote_uid = remote_item.uid
                    cache_item.save(only=[models.ItemEntity.remote_uid])
                except pw.IntegrityError:
                    self._quarantine_legacy_cache_item(
                        cache_col,
                        cache_item,
                        reason="legacy_duplicate",
                    )
                    unresolved += 1
            suffix = ".vcf" if col.collection_type == "etebase.vcard" else ".ics"
            replaced_href = False
            for cache_item in cache_col.items:
                href_mapper = models.HrefMapper.get_or_none(
                    models.HrefMapper.content == cache_item
                )
                if href_mapper is None or is_safe_dav_href(href_mapper.href):
                    continue
                identity = cache_item.remote_uid or cache_item.uid
                ensure_dav_href(
                    cache_item,
                    opaque_dav_href(identity, suffix),
                    suffix,
                    replace_existing=True,
                )
                replaced_href = True
            if replaced_href:
                models.DavSyncToken.delete().where(
                    models.DavSyncToken.collection == cache_col
                ).execute()
        return unresolved

    def _quarantine_legacy_cache_item(self, cache_col, cache_item, *, reason):
        """Hide a legacy row while preserving its envelope for local retry."""
        quarantine_uid = "legacy-cache:" + hashlib.sha256(
            str(cache_item.id).encode("ascii") + b":" + cache_item.eb_item
        ).hexdigest()
        with db.database_proxy.atomic("IMMEDIATE"):
            previous_state_hash = dav_collection_state_hash(cache_col)
            (
                models.DavUnresolvedItem.insert(
                    collection=cache_col,
                    remote_uid=quarantine_uid,
                    eb_item=cache_item.eb_item,
                    deleted=cache_item.deleted,
                    attempts=0,
                    reason=reason,
                    local_item=cache_item,
                )
                .on_conflict(
                    conflict_target=[
                        models.DavUnresolvedItem.collection,
                        models.DavUnresolvedItem.remote_uid,
                    ],
                    update={
                        models.DavUnresolvedItem.eb_item: cache_item.eb_item,
                        models.DavUnresolvedItem.reason: reason,
                        models.DavUnresolvedItem.local_item: cache_item,
                        models.DavUnresolvedItem.attempts:
                            models.DavUnresolvedItem.attempts + 1,
                    },
                )
                .execute()
            )
            cache_item.remote_uid = None
            if cache_item.dirty or cache_item.new:
                # Preserve unsynced local intent and visibility. The push query
                # excludes quarantined rows until retry can bind a remote UID.
                cache_item.save(only=[models.ItemEntity.remote_uid])
                return
            cache_item.deleted = True
            cache_item.save(
                only=[
                    models.ItemEntity.remote_uid,
                    models.ItemEntity.deleted,
                ]
            )
            href_mapper = models.HrefMapper.get_or_none(
                models.HrefMapper.content == cache_item
            )
            if href_mapper is not None:
                record_dav_change(
                    cache_col,
                    href_mapper.href,
                    previous_state_hash=previous_state_hash,
                    deleted=True,
                )

    def sync(self):
        """Full bidirectional sync: push local changes, pull remote changes.

        A collection that fails (for example after losing write access or
        membership while it still has unsynced edits) does not stop the
        others. Its edits stay pending, and the first failure is raised once
        every collection has had its turn so the cycle is reported as failed.
        A refused session (HTTP 401) is raised in preference to earlier
        failures so the account is reported as needing a new sign-in.
        """
        logger.info("=== Starting full sync cycle ===")
        failures = []
        self.sync_report_stage = "collection_list"
        self.sync_report_service = None
        self.sync_report_progress = False
        # Collection uploads failing inside the list sync are deferred here.
        self._deferred_collection_failures = failures
        try:
            self.sync_collection_list()
        finally:
            self._deferred_collection_failures = None
        self.sync_report_stage = "collection_sync"
        services_by_uid = {}
        # A collection that fails its integrity check fails alone and stays pending.
        unverified = []
        for collection in self.list(unverified=unverified):
            service = SERVICE_FOR_TYPE.get(getattr(collection, "col_type", None))
            services_by_uid[collection.uid] = service
            try:
                self.sync_collection(collection.uid)
            except SessionSuperseded:
                raise
            except Exception as exc:
                _log_collection_failure("Collection sync", exc)
                failures.append((exc, "collection_sync", service))
        for exc in unverified:
            _log_collection_failure("Collection sync", exc)
            failures.append((exc, "collection_sync", None))
        if failures:
            logger.warning(
                "Sync cycle left %d collection operation(s) unsynchronized",
                len(failures),
            )
            error, self.sync_report_stage, _ = next(
                (failure for failure in failures if is_session_refused(failure[0])),
                failures[0],
            )
            services = {service for _, _, service in failures}
            if len(services) == 1:
                self.sync_report_service = services.pop()
            raise error
        self.sync_report_stage = "dav_reconcile"
        unresolved = list(
            models.DavUnresolvedItem.select(models.DavUnresolvedItem, models.CollectionEntity)
            .join(models.CollectionEntity)
            .where(
                (models.CollectionEntity.local_user == self.user)
                & (models.CollectionEntity.deleted == False)  # noqa: E712
            )
        )
        pending = [row for row in unresolved if not _unresolved_item_is_skipped(row)]
        if pending:
            logger.warning("Sync completed with unresolved DAV conflicts")
            count = len(pending)
            bucket = "one" if count == 1 else "two_to_five" if count <= 5 else "six_or_more"
            services = {services_by_uid.get(row.collection.uid) for row in pending}
            service = services.pop() if len(services) == 1 else None
            raise DavUnresolvedItemsError(
                "DAV synchronization is incomplete", unresolved=bucket, service=service,
            )
        skipped = unresolved
        if skipped:
            # Aggregate count only: no identifiers.
            logger.warning(
                "Sync complete; %d server item(s) are not shown to DAV clients "
                "because they could not be matched to a single local item "
                "(usually another item in the same collection uses the same "
                "name). They stay unchanged on the server.",
                len(skipped),
            )
        logger.info("=== Full sync cycle complete ===")
        self._after_successful_sync()

    def _after_successful_sync(self):
        """Birthdays generation after a clean cycle (also an empty inventory).

        Runs outside any cache transaction. Called through the module attribute so
        tests and callers see the live hook; a failure never changes the sync result.
        """
        try:
            birthdays.reconcile_after_sync(self)
        except Exception as exc:  # noqa: BLE001 - birthdays must never fail a sync
            logger.warning(
                "Birthdays calendar update skipped (%s)",
                bounded_exception_class(exc),
            )

    def _cached_collection_envelopes(self):
        """(uid, eb_col) of every cached collection of this user, deleted ones included."""
        return [
            (row.uid, row.eb_col)
            for row in models.CollectionEntity.select(
                models.CollectionEntity.uid, models.CollectionEntity.eb_col
            ).where(models.CollectionEntity.local_user == self.user)
        ]

    def sync_collection_list(self):
        """Sync the list of collections (push then pull)."""
        self.push_collection_list()

        col_mgr = self.etebase.get_collection_manager()
        stoken = self.user.stoken
        done = False

        with db.database_proxy.connection_context():
            while not done:
                fetch_options = FetchOptions().stoken(stoken)
                col_list = col_mgr.list(config.DAV_DISCOVERY_TYPES, fetch_options)
                self._assert_session_current()

                done, stoken = self._apply_collection_list_page(col_mgr, col_list)

    def _apply_collection_list_page(self, col_mgr, col_list):
        with self._mutation_session_guard():
            with db.database_proxy.atomic("IMMEDIATE"):
                collections = list(col_list.data)
                envelopes = []
                for col in collections:
                    _verified_collection(col)
                    envelopes.append(col_mgr.cache_save(col))
                # The whole page and every cached row, before any row is replaced.
                _refuse_shared_collection_keys(
                    self._cached_collection_envelopes()
                    + [(col.uid, envelope) for col, envelope in zip(collections, envelopes)]
                )
                for col, envelope in zip(collections, envelopes):
                    if not col.deleted and models.CollectionEntity.select().where(
                        (models.CollectionEntity.local_user == self.user)
                        & ~models.CollectionEntity.deleted
                        & (models.CollectionEntity.dav_href == col.uid)
                        & (models.CollectionEntity.uid != col.uid)
                    ).exists():
                        logger.warning("Collection list rejected (dav_collection_path_conflict)")
                        raise DavCollectionPathError("ambiguous DAV collection path")
                    collection = models.CollectionEntity.get_or_none(
                        local_user=self.user, uid=col.uid
                    )
                    if collection is not None and col.deleted:
                        has_pending_items = collection.items.where(
                            models.ItemEntity.dirty | models.ItemEntity.new
                        ).exists()
                        if has_pending_items:
                            collection.dirty = True
                            collection.save(only=[models.CollectionEntity.dirty])
                            continue
                    if collection is not None and (
                        collection.dirty or collection.new
                    ):
                        continue
                    if collection is None:
                        collection = models.CollectionEntity(
                            local_user=self.user,
                            uid=col.uid,
                        )
                        previous_state_hash = None
                    else:
                        # Envelope refresh: hashed bytes change, DAV view does
                        # not. Keep retained client tokens provable.
                        previous_state_hash = dav_collection_state_hash(
                            collection
                        )
                    revived = collection.deleted and not col.deleted
                    if revived:
                        # Shared again after a removed membership purged its
                        # items: pull every item, not only those changed since.
                        collection.local_stoken = None
                    collection.eb_col = envelope
                    collection.stoken = col.stoken
                    collection.deleted = col.deleted
                    if collection.deleted:
                        collection.dav_href = None
                    collection.save(
                        only=[
                            models.CollectionEntity.local_user,
                            models.CollectionEntity.uid,
                            models.CollectionEntity.eb_col,
                            models.CollectionEntity.stoken,
                            models.CollectionEntity.deleted,
                            models.CollectionEntity.dav_href,
                        ]
                        + ([models.CollectionEntity.local_stoken] if revived else [])
                    )
                    if previous_state_hash is not None:
                        reanchor_dav_state(collection, previous_state_hash)
                    if collection.deleted:
                        models.DavUnresolvedItem.delete().where(
                            models.DavUnresolvedItem.collection == collection
                        ).execute()

                for col_uid in col_list.removed_memberships:
                    try:
                        collection = models.CollectionEntity.get(
                            local_user=self.user, uid=col_uid
                        )
                        if collection.dirty or collection.new:
                            continue
                        has_pending_items = collection.items.where(
                            models.ItemEntity.dirty | models.ItemEntity.new
                        ).exists()
                        if has_pending_items:
                            collection.dirty = True
                            collection.save(only=[models.CollectionEntity.dirty])
                            continue
                        collection.deleted = True
                        collection.dav_href = None
                        collection.save(only=[models.CollectionEntity.deleted, models.CollectionEntity.dav_href])
                        models.DavUnresolvedItem.delete().where(
                            models.DavUnresolvedItem.collection == collection
                        ).execute()
                        # The immediate transaction serializes this check/delete
                        # with DAV writers, which reject deleted collections.
                        for item in collection.items:
                            models.HrefMapper.delete().where(
                                models.HrefMapper.content == item
                            ).execute()
                        models.ItemEntity.delete().where(
                            models.ItemEntity.collection == collection
                        ).execute()
                    except models.CollectionEntity.DoesNotExist:
                        pass

                stoken = col_list.stoken
                (
                    models.User.update(stoken=stoken)
                    .where(models.User.id == self.user.id)
                    .execute()
                )
                self.user.stoken = stoken
                self._assert_session_current()
                return col_list.done, stoken

    def _collection_list_dirty_get(self):
        return self.user.collections.where(
            models.CollectionEntity.dirty | models.CollectionEntity.new
        )

    def push_collection_list(self):
        """Upload changed collections, one failure not blocking the others.

        Failed collections stay dirty. Within ``sync`` the failures are
        handed to the cycle, which raises after the remaining work; a direct
        call raises the first failure once every collection was tried.
        """
        col_mgr = self.etebase.get_collection_manager()
        failures = []

        with db.database_proxy.connection_context():
            # Cached keys are used for uploads below and in the item sync after the list sync;
            # rows cached before this check existed have not passed it yet.
            _refuse_shared_collection_keys(self._cached_collection_envelopes())
            changed = list(self._collection_list_dirty_get())

            for collection in changed:
                original_envelope = collection.eb_col
                original_stoken = collection.stoken
                original_dirty = collection.dirty
                original_new = collection.new
                original_deleted = collection.deleted
                service = None
                try:
                    col = _load_collection(col_mgr, collection.eb_col)
                    service = SERVICE_FOR_TYPE.get(col.collection_type)

                    if col.collection_type == config.EXTERNAL_CALENDAR_TYPE:
                        raise StorageException("linked collection cannot be uploaded by native sync")
                    if collection.deleted:
                        col.delete()
                    col_mgr.upload(col, None)
                    uploaded_envelope = col_mgr.cache_save(col)
                    uploaded_stoken = col.stoken
                except SessionSuperseded:
                    raise
                except Exception as exc:
                    # The collection stays dirty and is retried next cycle.
                    _log_collection_failure("Collection upload", exc)
                    failures.append(exc)
                    deferred = getattr(self, "_deferred_collection_failures", None)
                    if deferred is not None:
                        deferred.append((exc, "collection_list", service))
                    continue
                with self._mutation_session_guard():
                    with db.database_proxy.atomic("IMMEDIATE"):
                        self._assert_session_current()
                        previous_state_hash = dav_collection_state_hash(collection)
                        (
                            models.CollectionEntity.update(
                                eb_col=uploaded_envelope,
                                stoken=uploaded_stoken,
                                dirty=False,
                                new=False,
                            )
                            .where(
                                (models.CollectionEntity.id == collection.id)
                                & (models.CollectionEntity.eb_col == original_envelope)
                                & (models.CollectionEntity.stoken == original_stoken)
                                & (models.CollectionEntity.dirty == original_dirty)
                                & (models.CollectionEntity.new == original_new)
                                & (models.CollectionEntity.deleted == original_deleted)
                            )
                            .execute()
                        )
                        reanchor_dav_state(collection, previous_state_hash)
        if failures and getattr(self, "_deferred_collection_failures", None) is None:
            raise failures[0]

    def sync_collection(self, uid):
        """Sync a single collection (push then pull)."""
        self.push_collection(uid)
        self.pull_collection(uid)

    def _quarantine_unresolved_item(self, cache_col, item_mgr, item):
        cached_envelope = item_mgr.cache_save(item)
        (
            models.DavUnresolvedItem.insert(
                collection=cache_col,
                remote_uid=item.uid,
                eb_item=cached_envelope,
                deleted=item.deleted,
                attempts=0,
            )
            .on_conflict(
                conflict_target=[
                    models.DavUnresolvedItem.collection,
                    models.DavUnresolvedItem.remote_uid,
                ],
                update={
                    models.DavUnresolvedItem.eb_item: cached_envelope,
                    models.DavUnresolvedItem.deleted: item.deleted,
                    models.DavUnresolvedItem.attempts:
                        models.DavUnresolvedItem.attempts + 1,
                },
            )
            .execute()
        )

    def _is_irrelevant_historical_tombstone(self, cache_col, remote_uid):
        """Return whether a deletion for ``remote_uid`` touches nothing cached.

        Read-only. The caller holds the writer transaction and has
        authenticated a deleted envelope whose item UID is ``remote_uid``.
        Any identityless row keeps the deletion ambiguous.
        """
        if models.ItemEntity.select().where(
            (models.ItemEntity.collection == cache_col)
            & (
                (models.ItemEntity.remote_uid == remote_uid)
                | models.ItemEntity.remote_uid.is_null(True)
                | (models.ItemEntity.uid == remote_uid)
            )
        ).exists():
            return False
        return not models.DavUnresolvedItem.select().where(
            (models.DavUnresolvedItem.collection == cache_col)
            & (models.DavUnresolvedItem.remote_uid == remote_uid)
            & (
                models.DavUnresolvedItem.local_item.is_null(False)
                | (models.DavUnresolvedItem.reason != "remote_unresolved")
            )
        ).exists()

    @_bounded_integrity("CachePullItemIntegrityError")
    def _apply_pulled_item(
        self,
        cache_col,
        col,
        item_mgr,
        item,
        *,
        quarantine=True,
        resolve_unresolved=True,
        prepared_meta=None,
        allow_settle=True,
        batch=None,
    ):
        if prepared_meta is None:
            metadata = item.meta
            meta = dict(metadata)
        else:
            # Retry callers pass a dict copied from one authenticated read.
            metadata = meta = prepared_meta
        with db.database_proxy.atomic("IMMEDIATE"):
            previous_state_hash = (
                batch.state_hash if batch is not None else dav_collection_state_hash(cache_col)
            )
            cache_item = models.ItemEntity.get_or_none(
                (models.ItemEntity.collection == cache_col)
                & (models.ItemEntity.remote_uid == item.uid)
            )
            local_uid = meta.get("name") or item.uid
            if cache_item is None:
                cache_item = models.ItemEntity.get_or_none(
                    (models.ItemEntity.collection == cache_col)
                    & (models.ItemEntity.uid == local_uid)
                    & (models.ItemEntity.remote_uid.is_null(True))
                )
                if cache_item is None:
                    if (
                        allow_settle
                        and item.deleted is True
                        and isinstance(metadata, dict)
                        and self._is_irrelevant_historical_tombstone(
                            cache_col, item.uid
                        )
                    ):
                        # Deletion of an item this cache never held: no-op.
                        if resolve_unresolved:
                            models.DavUnresolvedItem.delete().where(
                                (models.DavUnresolvedItem.collection == cache_col)
                                & (models.DavUnresolvedItem.remote_uid == item.uid)
                            ).execute()
                        return "settled"
                    identity_bound_collision = models.ItemEntity.get_or_none(
                        (models.ItemEntity.collection == cache_col)
                        & (models.ItemEntity.uid == local_uid)
                        & (models.ItemEntity.remote_uid.is_null(False))
                    )
                    if identity_bound_collision is not None and not (
                        # A new remote item reusing the name of an item that
                        # was deleted remotely replaces the settled tombstone.
                        item.deleted is False
                        and retire_settled_tombstone(identity_bound_collision)
                    ):
                        if quarantine:
                            self._quarantine_unresolved_item(
                                cache_col, item_mgr, item
                            )
                        return False
            if cache_item is None and item.deleted:
                if quarantine:
                    self._quarantine_unresolved_item(cache_col, item_mgr, item)
                return False
            if cache_item is None:
                cache_item = models.ItemEntity(
                    collection=cache_col,
                    uid=local_uid,
                )

            if cache_item.id is not None and (cache_item.dirty or cache_item.new):
                if cache_item.remote_uid is None:
                    cache_item.remote_uid = item.uid
                    cache_item.save(only=[models.ItemEntity.remote_uid])
                    reanchor_dav_state(cache_col, previous_state_hash, batch=batch)
                if resolve_unresolved:
                    models.DavUnresolvedItem.delete().where(
                        (models.DavUnresolvedItem.collection == cache_col)
                        & (models.DavUnresolvedItem.local_item == cache_item)
                    ).execute()
                return "preserved"

            created = cache_item.id is None
            old_state = (cache_item.uid, cache_item.remote_uid, cache_item.eb_item,
                         cache_item.new, cache_item.dirty, cache_item.deleted)
            cache_item.remote_uid = item.uid
            cache_item.eb_item = item_mgr.cache_save(item)
            cache_item.deleted = item.deleted
            cache_item.save()
            if batch is not None and (created or old_state[-1] != cache_item.deleted):
                batch.item_changed = True

            href_mapper = models.HrefMapper.get_or_none(
                models.HrefMapper.content == cache_item
            )
            suffix = (
                ".vcf"
                if col.collection_type == "etebase.vcard"
                else ".ics"
            )
            shared_href = meta.get("dav_href")
            has_shared_href = is_safe_dav_href(shared_href)
            preferred_href = (
                shared_href
                if has_shared_href
                else opaque_dav_href(item.uid, suffix)
            )
            old_href = href_mapper.href if href_mapper is not None else None
            if href_mapper is None and not item.deleted:
                href_mapper = ensure_dav_href(
                    cache_item,
                    preferred_href,
                    suffix,
                )
            elif href_mapper is not None:
                href_mapper = ensure_dav_href(
                    cache_item,
                    preferred_href if not item.deleted else href_mapper.href,
                    suffix,
                    replace_existing=has_shared_href and not item.deleted,
                )
            mapper_replaced = (
                href_mapper is not None
                and old_href is not None
                and href_mapper.href != old_href
            )
            if mapper_replaced:
                models.DavSyncToken.delete().where(
                    models.DavSyncToken.collection == cache_col
                ).execute()
            if href_mapper is not None:
                record_dav_change(
                    cache_col,
                    href_mapper.href,
                    previous_state_hash=previous_state_hash,
                    etag=item.etag,
                    deleted=item.deleted,
                    batch=batch,
                )
            elif batch is not None and old_state != (
                cache_item.uid, cache_item.remote_uid, cache_item.eb_item,
                cache_item.new, cache_item.dirty, cache_item.deleted,
            ):
                # An identical mapper-less tombstone re-save changes no proof.
                batch.tainted = True
            if resolve_unresolved:
                models.DavUnresolvedItem.delete().where(
                    (models.DavUnresolvedItem.collection == cache_col)
                    & (
                        (models.DavUnresolvedItem.remote_uid == item.uid)
                        | (models.DavUnresolvedItem.local_item == cache_item)
                    )
                ).execute()
            return True

    def _capped_item_blocked_by_settled_tombstone(
        self, cache_col, item_mgr, unresolved
    ):
        """Return whether a capped live quarantine is now retryable.

        Older releases quarantined a live remote item whose name matched a
        settled tombstone, and the retry cap then froze it. Such a row is
        retried normally so the tombstone can be retired. Read-only; the
        envelope is parsed outside any writer transaction.
        """
        settled_tombstones = models.ItemEntity.select().where(
            (models.ItemEntity.collection == cache_col)
            & models.ItemEntity.remote_uid.is_null(False)
            & (models.ItemEntity.remote_uid != unresolved.remote_uid)
            & (models.ItemEntity.deleted == True)  # noqa: E712
            & (models.ItemEntity.dirty == False)  # noqa: E712
            & (models.ItemEntity.new == False)  # noqa: E712
            & ~(
                models.ItemEntity.id
                << models.DavUnresolvedItem.select(
                    models.DavUnresolvedItem.local_item
                ).where(models.DavUnresolvedItem.local_item.is_null(False))
            )
        )
        if (
            unresolved.reason != "remote_unresolved"
            or unresolved.local_item_id is not None
            or unresolved.deleted is not False
            # Exhausted rows are not parsed unless a candidate blocker exists.
            or not settled_tombstones.exists()
        ):
            return False
        try:
            capped_item = item_mgr.cache_load(unresolved.eb_item)
            capped_metadata = capped_item.meta
            capped_uid = capped_item.uid
            capped_deleted = capped_item.deleted
        except Exception:
            return False
        if (
            not isinstance(capped_metadata, dict)
            or capped_uid != unresolved.remote_uid
            or capped_deleted is not False
        ):
            return False
        local_uid = capped_metadata.get("name") or capped_uid
        return settled_tombstones.where(
            models.ItemEntity.uid == local_uid
        ).exists()

    @_bounded_integrity("CacheUnresolvedRetryIntegrityError")
    def _retry_unresolved_items(self, cache_col, col, item_mgr):
        unresolved_items = list(
            models.DavUnresolvedItem.select().where(
                models.DavUnresolvedItem.collection == cache_col
            )
        )
        for unresolved in unresolved_items:
            retry_unresolved_state = (
                unresolved.remote_uid,
                unresolved.eb_item,
                unresolved.deleted,
                unresolved.attempts,
                unresolved.reason,
                unresolved.local_item_id,
            )
            pending_local_item = (
                models.ItemEntity.get_or_none(
                    models.ItemEntity.id == unresolved.local_item_id
                )
                if unresolved.local_item_id is not None
                else None
            )
            preserves_local_intent = pending_local_item is not None and (
                pending_local_item.dirty or pending_local_item.new
            )
            retry_local_state = None
            retry_envelope = unresolved.eb_item
            if pending_local_item is not None:
                retry_envelope = pending_local_item.eb_item
                retry_local_state = (
                    pending_local_item.eb_item,
                    pending_local_item.deleted,
                    pending_local_item.dirty,
                    pending_local_item.new,
                    pending_local_item.remote_uid,
                )
            if unresolved.reason == "legacy_duplicate" and not preserves_local_intent:
                continue
            if (
                unresolved.attempts >= DAV_UNRESOLVED_RETRY_LIMIT
                and not preserves_local_intent
                and not self._capped_item_blocked_by_settled_tombstone(
                    cache_col, item_mgr, unresolved
                )
            ):
                # Settlement only: an exhausted row is never applied, and every
                # non-settling outcome leaves it byte-identical.
                if (
                    unresolved.reason != "remote_unresolved"
                    or unresolved.local_item_id is not None
                    or unresolved.deleted is not True
                ):
                    continue
                try:
                    capped_item = item_mgr.cache_load(unresolved.eb_item)
                    capped_metadata = capped_item.meta
                    capped_uid = capped_item.uid
                    capped_deleted = capped_item.deleted
                except Exception:
                    continue
                if (
                    not isinstance(capped_metadata, dict)
                    or capped_uid != unresolved.remote_uid
                    or capped_deleted is not True
                ):
                    continue
                with db.database_proxy.atomic("IMMEDIATE"):
                    current_unresolved = models.DavUnresolvedItem.get_or_none(
                        (models.DavUnresolvedItem.id == unresolved.id)
                        & (models.DavUnresolvedItem.collection == cache_col)
                    )
                    if (
                        current_unresolved is not None
                        and (
                            current_unresolved.remote_uid,
                            current_unresolved.eb_item,
                            current_unresolved.deleted,
                            current_unresolved.attempts,
                            current_unresolved.reason,
                            current_unresolved.local_item_id,
                        ) == retry_unresolved_state
                        and self._is_irrelevant_historical_tombstone(
                            cache_col, unresolved.remote_uid
                        )
                    ):
                        current_unresolved.delete_instance()
                continue
            try:
                item = item_mgr.cache_load(retry_envelope)
            except Exception as exc:
                with db.database_proxy.atomic("IMMEDIATE"):
                    current_unresolved = models.DavUnresolvedItem.get_or_none(
                        models.DavUnresolvedItem.id == unresolved.id
                    )
                    if current_unresolved is None or (
                        current_unresolved.remote_uid,
                        current_unresolved.eb_item,
                        current_unresolved.deleted,
                        current_unresolved.attempts,
                        current_unresolved.reason,
                        current_unresolved.local_item_id,
                    ) != retry_unresolved_state:
                        continue
                    if retry_local_state is not None:
                        current_local_item = models.ItemEntity.get_or_none(
                            models.ItemEntity.id == unresolved.local_item_id
                        )
                        if current_local_item is None or (
                            current_local_item.eb_item,
                            current_local_item.deleted,
                            current_local_item.dirty,
                            current_local_item.new,
                            current_local_item.remote_uid,
                        ) != retry_local_state:
                            continue
                    current_unresolved.attempts += 1
                    current_unresolved.save(
                        only=[models.DavUnresolvedItem.attempts]
                    )
                logger.warning(
                    "Deferred unresolved DAV item after cache-load failure (%s)",
                    bounded_exception_class(exc),
                )
                continue
            if unresolved.local_item_id is not None:
                remote_envelope = item_mgr.cache_save(item)
                with db.database_proxy.atomic("IMMEDIATE"):
                    current_unresolved = models.DavUnresolvedItem.get_or_none(
                        models.DavUnresolvedItem.id == unresolved.id
                    )
                    if current_unresolved is None or (
                        current_unresolved.remote_uid,
                        current_unresolved.eb_item,
                        current_unresolved.deleted,
                        current_unresolved.attempts,
                        current_unresolved.reason,
                        current_unresolved.local_item_id,
                    ) != retry_unresolved_state:
                        continue
                    local_item = models.ItemEntity.get_or_none(
                        models.ItemEntity.id == unresolved.local_item_id
                    )
                    if retry_local_state is not None and (
                        local_item is None
                        or (
                            local_item.eb_item,
                            local_item.deleted,
                            local_item.dirty,
                            local_item.new,
                            local_item.remote_uid,
                        )
                        != retry_local_state
                    ):
                        continue
                    conflict = models.ItemEntity.get_or_none(
                        (models.ItemEntity.collection == cache_col)
                        & (models.ItemEntity.remote_uid == item.uid)
                        & (models.ItemEntity.id != unresolved.local_item_id)
                    )
                    previous_state_hash = dav_collection_state_hash(cache_col)
                    if (
                        local_item is not None
                        and conflict is not None
                        and (local_item.dirty or local_item.new)
                        and local_item.deleted
                        and item.deleted
                    ):
                        local_item.dirty = False
                        local_item.new = False
                        local_item.save(
                            only=[
                                models.ItemEntity.dirty,
                                models.ItemEntity.new,
                            ]
                        )
                        current_unresolved.delete_instance()
                        reanchor_dav_state(cache_col, previous_state_hash)
                        continue
                    if (
                        local_item is not None
                        and conflict is not None
                        and (local_item.dirty or local_item.new)
                        and not item.deleted
                    ):
                        replacement = item_mgr.create(dict(item.meta), item.content)
                        local_item.remote_uid = replacement.uid
                        local_item.eb_item = item_mgr.cache_save(replacement)
                        local_item.new = True
                        local_item.save(
                            only=[
                                models.ItemEntity.remote_uid,
                                models.ItemEntity.eb_item,
                                models.ItemEntity.new,
                            ]
                        )
                        current_unresolved.delete_instance()
                        href_mapper = models.HrefMapper.get_or_none(
                            models.HrefMapper.content == local_item
                        )
                        if href_mapper is not None:
                            # Envelope replacement can change the DAV ETag.
                            record_dav_change(
                                cache_col,
                                href_mapper.href,
                                previous_state_hash=previous_state_hash,
                                etag=getattr(replacement, "etag", None),
                                deleted=local_item.deleted,
                            )
                        else:
                            models.DavSyncToken.delete().where(
                                models.DavSyncToken.collection == cache_col
                            ).execute()
                        continue
                    if local_item is None or conflict is not None:
                        current_unresolved.reason = "legacy_duplicate"
                        current_unresolved.attempts += 1
                        current_unresolved.save(
                            only=[
                                models.DavUnresolvedItem.reason,
                                models.DavUnresolvedItem.attempts,
                            ]
                        )
                        continue
                    if local_item.dirty or local_item.new:
                        if local_item.remote_uid is None:
                            local_item.remote_uid = item.uid
                            local_item.save(only=[models.ItemEntity.remote_uid])
                            reanchor_dav_state(cache_col, previous_state_hash)
                        current_unresolved.delete_instance()
                        continue
                    local_item.remote_uid = item.uid
                    local_item.eb_item = remote_envelope
                    local_item.deleted = item.deleted
                    local_item.save(
                        only=[
                            models.ItemEntity.remote_uid,
                            models.ItemEntity.eb_item,
                            models.ItemEntity.deleted,
                        ]
                    )
                    href_mapper = models.HrefMapper.get_or_none(
                        models.HrefMapper.content == local_item
                    )
                    if href_mapper is not None:
                        record_dav_change(
                            cache_col,
                            href_mapper.href,
                            previous_state_hash=previous_state_hash,
                            etag=getattr(item, "etag", None),
                            deleted=item.deleted,
                        )
                    current_unresolved.delete_instance()
                continue
            # Authenticate outside the writer; only a genuine dict may settle.
            metadata = item.meta
            retry_uid = item.uid
            retry_deleted = item.deleted
            prepared_meta = dict(metadata) if isinstance(metadata, dict) else None
            consistent = (
                prepared_meta is not None
                and retry_uid == unresolved.remote_uid
                and retry_deleted is True
                and unresolved.deleted is True
            )
            with db.database_proxy.atomic("IMMEDIATE"):
                current_unresolved = models.DavUnresolvedItem.get_or_none(
                    models.DavUnresolvedItem.id == unresolved.id
                )
                if current_unresolved is None or (
                    current_unresolved.remote_uid,
                    current_unresolved.eb_item,
                    current_unresolved.deleted,
                    current_unresolved.attempts,
                    current_unresolved.reason,
                    current_unresolved.local_item_id,
                ) != retry_unresolved_state:
                    continue
                applied = self._apply_pulled_item(
                    cache_col,
                    col,
                    item_mgr,
                    item,
                    quarantine=False,
                    resolve_unresolved=False,
                    prepared_meta=prepared_meta,
                    allow_settle=consistent,
                )
                if not applied:
                    current_unresolved.attempts += 1
                    current_unresolved.save(
                        only=[models.DavUnresolvedItem.attempts]
                    )
                else:
                    current_unresolved.delete_instance()

    def pull_collection(self, uid):
        with db.database_proxy.connection_context():
            col_mgr = self.etebase.get_collection_manager()
            cache_col = models.CollectionEntity.get(local_user=self.user, uid=uid)

            col = _load_collection(col_mgr, cache_col.eb_col)
            if col.collection_type == config.EXTERNAL_CALENDAR_TYPE:
                # The linked replica has its own framed records and SDK CAS writer.
                return
            item_mgr = col_mgr.get_item_manager(col)
            with self._mutation_session_guard():
                self._retry_unresolved_items(cache_col, col, item_mgr)
            stoken = cache_col.local_stoken
            done = False

            while not done:
                fetch_options = FetchOptions().stoken(stoken)
                item_list = item_mgr.list(fetch_options)
                items_data = list(item_list.data)

                logger.info(
                    "PULL collection: fetched %d items",
                    len(items_data),
                )

                applied = tombstones_applied = preserved_local_intent = (
                    page_quarantined
                ) = 0
                with self._mutation_session_guard():
                    with db.database_proxy.atomic("IMMEDIATE"):
                        if items_data:
                            with _DavStateBatch(cache_col) as batch:
                                for item in items_data:
                                    outcome = self._apply_pulled_item(
                                        cache_col, col, item_mgr, item, batch=batch
                                    )
                                    if outcome == "preserved":
                                        preserved_local_intent += 1
                                    elif outcome == "settled":
                                        # A never-held deletion applies nothing.
                                        pass
                                    elif outcome:
                                        applied += 1
                                        if item.deleted:
                                            tombstones_applied += 1
                                    else:
                                        page_quarantined += 1

                        done = item_list.done
                        stoken = item_list.stoken
                        self._assert_session_current()
                        (
                            models.CollectionEntity.update(local_stoken=stoken)
                            .where(models.CollectionEntity.id == cache_col.id)
                            .execute()
                        )
                if items_data and batch.item_changed:
                    self.sync_report_progress = True
                if items_data:
                    # Aggregate counts only: no hrefs, identifiers or content.
                    logger.info(
                        "PULL collection: applied %d remote records "
                        "(%d tombstones), %d preserved local intent, "
                        "%d page-quarantined",
                        applied,
                        tombstones_applied,
                        preserved_local_intent,
                        page_quarantined,
                    )

    def _collection_dirty_get(self, collection):
        quarantined_local_items = models.DavUnresolvedItem.select(
            models.DavUnresolvedItem.local_item
        ).where(models.DavUnresolvedItem.local_item.is_null(False))
        return collection.items.where(
            (models.ItemEntity.dirty | models.ItemEntity.new)
            & ~(models.ItemEntity.id << quarantined_local_items)
        )

    def push_collection(self, uid):
        """Upload pending item changes without overwriting newer server data.

        Items whose server revision moved on since they were last synced are
        conflicts: the server version is kept and a local edit is saved as a
        new "conflict copy" item (a local deletion simply yields to the
        server). Everything else is uploaded with an etag-checked
        transaction, so a change racing this push fails the chunk instead of
        being overwritten; the rows stay dirty and are retried next cycle.
        """
        CHUNK_PUSH = 30

        with db.database_proxy.connection_context():
            col_mgr = self.etebase.get_collection_manager()
            cache_col = models.CollectionEntity.get(local_user=self.user, uid=uid)
            col = _load_collection(col_mgr, cache_col.eb_col)
            if col.collection_type == config.EXTERNAL_CALENDAR_TYPE:
                pending = models.ExternalDavSubmission.select().where(
                    (models.ExternalDavSubmission.collection == cache_col)
                    & ~models.ExternalDavSubmission.submitted
                )
                if pending.exists():
                    from ..external_dav import ExternalDavView
                    ExternalDavView(self, Collection(col_mgr, cache_col), strict=True).replay()
                return
            item_mgr = col_mgr.get_item_manager(col)

            # A second pass uploads conflict copies made by the first.
            for _pass in range(2):
                changed = list(self._collection_dirty_get(cache_col))
                logger.info(
                    "PUSH collection: %d dirty/new items to push", len(changed)
                )
                if not changed:
                    return
                copies = 0
                for chunk in batch(changed, CHUNK_PUSH):
                    copies += self._push_chunk(cache_col, col, item_mgr, chunk)
                if not copies:
                    return

    def _push_chunk(self, cache_col, col, item_mgr, chunk):
        original_rows = [
            (item.id, item.eb_item, item.dirty, item.new) for item in chunk
        ]
        chunk_items = [item_mgr.cache_load(row.eb_item) for row in chunk]
        # Read-only: returns only items whose server revision differs from
        # the revision each local edit was based on.
        remote_by_uid = {
            remote.uid: remote
            for remote in item_mgr.fetch_updates(chunk_items, None).data
        }
        upload = []
        acknowledged = []
        copies = conflicts = 0
        for row, original, local in zip(chunk, original_rows, chunk_items):
            remote = remote_by_uid.get(local.uid)
            if remote is None:
                upload.append((original, local))
            elif remote.etag == local.etag:
                # The server already holds this revision (an earlier upload
                # whose acknowledgement was lost). Store the server envelope:
                # it carries that revision as the base of the next edit.
                acknowledged.append((original, remote))
            else:
                conflicts += 1
                copies += self._resolve_push_conflict(
                    cache_col, col, item_mgr, row, original, local, remote
                )
        if acknowledged:
            self._acknowledge_push(cache_col, item_mgr, acknowledged)
        if upload:
            logger.info(
                "PUSH collection: uploading batch of %d items", len(upload)
            )
            item_mgr.transaction([local for _original, local in upload], None, None)
            logger.info("PUSH collection: batch upload succeeded")
            self._acknowledge_push(cache_col, item_mgr, upload)
            if col.collection_type == scheduler_busy.CALENDAR_TYPE:
                # Never raises: a share it cannot update stays all-busy.
                scheduler_busy.report_upload(self.etebase, item_mgr, col.uid, [local for _original, local in upload])
        if conflicts or acknowledged:
            logger.info(
                "PUSH collection: %d conflicts (%d kept as copies), "
                "%d already on the server",
                conflicts,
                copies,
                len(acknowledged),
            )
        return copies

    def _acknowledge_push(self, cache_col, item_mgr, pairs):
        with self._mutation_session_guard():
            with db.database_proxy.atomic("IMMEDIATE"):
                self._assert_session_current()
                # Acknowledgement rewrites envelopes and clears flags
                # without a DAV-visible change; keep tokens provable.
                previous_state_hash = dav_collection_state_hash(cache_col)
                for original, item in pairs:
                    item_id, original_envelope, original_dirty, original_new = original
                    uploaded_envelope = item_mgr.cache_save(item)
                    (
                        models.ItemEntity.update(
                            eb_item=uploaded_envelope,
                            dirty=False,
                            new=False,
                        )
                        .where(
                            (models.ItemEntity.id == item_id)
                            & (models.ItemEntity.eb_item == original_envelope)
                            & (models.ItemEntity.dirty == original_dirty)
                            & (models.ItemEntity.new == original_new)
                        )
                        .execute()
                    )
                reanchor_dav_state(cache_col, previous_state_hash)

    @staticmethod
    def _first_free_copy_identity(cache_col, base_uid, suffix):
        """Return the first unused (uid, href) for a conflict copy, or None.

        Every occupied candidate belongs to another item: a copy is created
        in the same transaction that settles its original, so it cannot
        exist while the original is still pending at that revision.
        """
        copy_uid = None
        for index in range(1, _CONFLICT_COPY_CANDIDATES + 1):
            candidate = base_uid if index == 1 else f"{base_uid}-{index}"
            if not models.ItemEntity.select().where(
                (models.ItemEntity.collection == cache_col)
                & (models.ItemEntity.uid == candidate)
            ).exists():
                copy_uid = candidate
                break
        if copy_uid is None:
            return None
        for index in range(_CONFLICT_COPY_CANDIDATES + 1):
            href = opaque_dav_href(
                copy_uid if index == 0 else f"{copy_uid}:{index}", suffix
            )
            # Tombstones keep their mapper, so they block a candidate too.
            if not (
                models.HrefMapper.select()
                .join(models.ItemEntity)
                .where(
                    (models.ItemEntity.collection == cache_col)
                    & (models.HrefMapper.href == href)
                )
                .exists()
            ):
                return copy_uid, href
        return None

    def _resolve_push_conflict(
        self, cache_col, col, item_mgr, row, original, local, remote
    ):
        """Settle one conflict: server version wins, a local edit is copied.

        Returns 1 when a copy was created, else 0. Leaves the row pending
        (to retry next cycle) when it changed meanwhile, when the edit
        cannot be parsed, or when no copy identity is free.
        """
        item_id, original_envelope, original_dirty, original_new = original
        parsed = None
        if not local.deleted:
            # Decrypt and parse outside the writer transaction.
            parsed = _parse_conflict_copy(local.content)
            if parsed is None:
                logger.warning(
                    "PUSH collection: a conflicting local edit could not be "
                    "copied; it stays pending"
                )
                return 0
        base_uid = "{}-conflict-{}".format(
            row.uid,
            hashlib.sha256(f"{remote.uid}:{local.etag}".encode("utf-8")).hexdigest()[:12],
        )
        suffix = ".vcf" if col.collection_type == "etebase.vcard" else ".ics"
        with self._mutation_session_guard():
            with db.database_proxy.atomic("IMMEDIATE"):
                self._assert_session_current()
                current = models.ItemEntity.get_or_none(
                    models.ItemEntity.id == item_id
                )
                if current is None or (
                    current.eb_item,
                    current.dirty,
                    current.new,
                ) != (original_envelope, original_dirty, original_new):
                    return 0
                copy_identity = None
                if parsed is not None:
                    copy_identity = self._first_free_copy_identity(
                        cache_col, base_uid, suffix
                    )
                    if copy_identity is None:
                        logger.warning(
                            "PUSH collection: no free identity for a conflict "
                            "copy; the local edit stays pending"
                        )
                        return 0
                with _DavStateBatch(cache_col) as batch:
                    # Server version wins for the original item and its href.
                    state_before_original = batch.state_hash
                    current.eb_item = item_mgr.cache_save(remote)
                    current.deleted = remote.deleted
                    current.dirty = False
                    current.new = False
                    current.save(
                        only=[
                            models.ItemEntity.eb_item,
                            models.ItemEntity.deleted,
                            models.ItemEntity.dirty,
                            models.ItemEntity.new,
                        ]
                    )
                    mapper = models.HrefMapper.get_or_none(
                        models.HrefMapper.content == current
                    )
                    if mapper is not None:
                        record_dav_change(
                            cache_col,
                            mapper.href,
                            previous_state_hash=state_before_original,
                            etag=remote.etag,
                            deleted=remote.deleted,
                            batch=batch,
                        )
                    else:
                        reanchor_dav_state(cache_col, state_before_original, batch=batch)
                    if copy_identity is None:
                        return 0
                    copy_uid, copy_href = copy_identity
                    # Taken after the first revision so the ledger stays chained.
                    state_before_copy = batch.state_hash
                    copy_item = item_mgr.create(
                        {"name": copy_uid, "mtime": get_millis(), "dav_href": copy_href},
                        _conflict_copy_content(parsed, copy_uid),
                    )
                    copy_row = models.ItemEntity.create(
                        collection=cache_col,
                        uid=copy_uid,
                        remote_uid=copy_item.uid,
                        eb_item=item_mgr.cache_save(copy_item),
                        new=True,
                        dirty=True,
                    )
                    models.HrefMapper.create(content=copy_row, href=copy_href)
                    record_dav_change(
                        cache_col,
                        copy_href,
                        previous_state_hash=state_before_copy,
                        etag=copy_item.etag,
                        batch=batch,
                    )
                    return 1

    # --- CRUD operations ---

    def list(self, *, unverified=None):
        """Live collections. One failing its integrity check raises, or with ``unverified``
        given is left out and its error appended there."""
        with db.atomic_connection():
            col_mgr = self.etebase.get_collection_manager()
            cache_objects = list(
                self.user.collections.where(~models.CollectionEntity.deleted)
            )
            collections = []
            for cache_obj in cache_objects:
                try:
                    collections.append(Collection(col_mgr, cache_obj))
                except CollectionIntegrityError as exc:
                    if unverified is None:
                        raise
                    unverified.append(exc)
        return collections

    def get(self, uid):
        with db.atomic_connection():
            col_mgr = self.etebase.get_collection_manager()
            try:
                return Collection(
                    col_mgr,
                    self.user.collections.where(
                        (models.CollectionEntity.uid == uid)
                        & ~models.CollectionEntity.deleted
                    ).get(),
                )
            except models.CollectionEntity.DoesNotExist as e:
                raise DoesNotExist(e)


class Collection:
    """Wrapper around an Etebase collection with local cache."""

    def __init__(self, col_mgr, cache_col):
        self.col_mgr = col_mgr
        self.cache_col = cache_col
        self.col = _load_collection(col_mgr, cache_col.eb_col)

    @property
    def uid(self):
        return self.col.uid

    @property
    def read_only(self):
        # Shared read-only access, or a Birthdays calendar (active or retired): it is a
        # read-only view of contact birthdays, so DAV clients must not write it. The marker
        # is read from the collection content kept by the existing with-content cache envelope.
        return self.col.access_level == CollectionAccessLevel.ReadOnly or birthdays.is_birthdays_collection(self.col)

    @property
    def is_admin(self):
        # Only an admin may delete the whole collection; the server refuses others.
        return (self.col_type != config.EXTERNAL_CALENDAR_TYPE
                and self.col.access_level == CollectionAccessLevel.Admin)

    @property
    def stoken(self):
        return self.cache_col.local_stoken

    @property
    def col_type(self):
        return self.col.collection_type

    @property
    def meta(self):
        return self.col.meta

    def update_meta(self, update_info):
        if self.col_type == config.EXTERNAL_CALENDAR_TYPE:
            raise StorageException("linked collection requires the replica adapter")
        if update_info is None:
            raise RuntimeError("update_info can't be None.")
        with db.database_proxy.atomic("IMMEDIATE"):
            current_cache = models.CollectionEntity.get_by_id(self.cache_col.id)
            if current_cache.deleted:
                raise RuntimeError("collection is unavailable")
            previous_state_hash = dav_collection_state_hash(current_cache)
            current_col = _load_collection(self.col_mgr, current_cache.eb_col)
            meta = dict(current_col.meta)
            meta.update(update_info)
            current_col.meta = meta
            current_cache.eb_col = self.col_mgr.cache_save(current_col)
            current_cache.dirty = True
            current_cache.save(
                only=[
                    models.CollectionEntity.eb_col,
                    models.CollectionEntity.dirty,
                ]
            )
            # Collection metadata is not part of the item sync-collection
            # delta; keep retained item tokens provable.
            reanchor_dav_state(current_cache, previous_state_hash)
            self.cache_col = current_cache
            self.col = current_col

    def create(self, vobject_item, *, dav_href=None):
        if self.col_type == config.EXTERNAL_CALENDAR_TYPE:
            raise StorageException("linked collection requires the replica adapter")
        with db.atomic_connection():
            item_mgr = self.col_mgr.get_item_manager(self.col)
            # Extract UID from the child component (VEVENT, VTODO, VCARD)
            # vobject_item may be a VCALENDAR/VCARD wrapper
            uid = _extract_uid(vobject_item)
            item_meta = {"name": uid, "mtime": get_millis()}
            if dav_href is not None:
                if not is_safe_dav_href(dav_href):
                    raise ValueError("invalid DAV href")
                # Etebase item metadata is encrypted with the item. Keeping
                # the client-selected safe href here lets independent Bridge
                # databases allocate the same DAV identity after sync.
                item_meta["dav_href"] = dav_href
            item = item_mgr.create(item_meta, vobject_item.serialize().encode())
            cache_item = models.ItemEntity(
                collection=self.cache_col,
                uid=uid,
                remote_uid=item.uid,
            )
            cache_item.eb_item = item_mgr.cache_save(item)
            cache_item.deleted = item.deleted
            cache_item.new = True
            return Item(item_mgr, cache_item)

    def get(self, uid):
        if self.col_type == config.EXTERNAL_CALENDAR_TYPE:
            raise StorageException("linked collection requires the replica adapter")
        with db.atomic_connection():
            item_mgr = self.col_mgr.get_item_manager(self.col)
            try:
                return Item(
                    item_mgr,
                    self.cache_col.items.where(
                        (models.ItemEntity.uid == uid)
                        & ~models.ItemEntity.deleted
                    ).get(),
                )
            except models.ItemEntity.DoesNotExist:
                return None

    def delete(self):
        """Mark this collection as deleted and dirty so push_collection_list() will handle it."""
        if self.col_type == config.EXTERNAL_CALENDAR_TYPE:
            raise StorageException("linked collection requires the replica adapter")
        with db.database_proxy.atomic("IMMEDIATE"):
            current_cache = models.CollectionEntity.get_by_id(self.cache_col.id)
            current_cache.deleted = True
            current_cache.dirty = True
            current_cache.dav_href = None
            current_cache.save(
                only=[
                    models.CollectionEntity.deleted,
                    models.CollectionEntity.dirty,
                    models.CollectionEntity.dav_href,
                ]
            )
            self.cache_col = current_cache

    def list(self):
        if self.col_type == config.EXTERNAL_CALENDAR_TYPE:
            raise StorageException("linked collection requires the replica adapter")
        with db.atomic_connection():
            item_mgr = self.col_mgr.get_item_manager(self.col)
            cache_items = list(
                self.cache_col.items.where(~models.ItemEntity.deleted)
            )
            items = [Item(item_mgr, cache_item) for cache_item in cache_items]
        return items


class Item:
    """Wrapper around an Etebase item with local cache."""

    def __init__(self, item_mgr, cache_item):
        self.item_mgr = item_mgr
        self.cache_item = cache_item
        self.item = item_mgr.cache_load(cache_item.eb_item)

    @property
    def uid(self):
        return self.meta["name"]

    @property
    def meta(self):
        return self.item.meta

    @meta.setter
    def meta(self, meta):
        self.item.meta = meta

    @property
    def content(self):
        return self.item.content.decode()

    @content.setter
    def content(self, content):
        self.item.content = content.encode()

    @property
    def etag(self):
        return self.item.etag

    def delete(self):
        self.item.delete()
        self.cache_item.deleted = True
        self.save()

    def save(self):
        item_meta = self.meta
        item_meta["mtime"] = get_millis()
        self.meta = item_meta
        with db.atomic_connection():
            self.cache_item.eb_item = self.item_mgr.cache_save(self.item)
            self.cache_item.dirty = True
            self.cache_item.save()
