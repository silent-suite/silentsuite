"""Publish existing full-detail shares through the signed-in Etebase session."""

import base64
import itertools
import json
import logging
import re
import threading
import time
from datetime import datetime, timezone

import msgpack
from etebase import CollectionAccessLevel, FetchOptions

from . import birthdays, config, scheduler_busy, sharing_approvals
from .local_cache import collection_keys_are_distinct, db, models
from .outbound_projection import (
    EXTENSIONS,
    ProjectionError,
    capped_bytes,
    new_href,
    note_is_skipped,
    project,
    read_note,
    resource_uid,
)
from .radicale.etesync_cache import etesync_for_user

logger = logging.getLogger("silentsuite-bridge.outbound")
COLLECTION_TYPES = {
    "events": "etebase.vevent",
    "tasks": "etebase.vtodo",
    "contacts": "etebase.vcard",
    "notes": "etebase.md.note",
}
MAX_BYTES = 2 * 1024 * 1024
MAX_OBJECTS = 2_000
PUBLISH_FAILURES = ("item_too_large", "share_too_large", "invalid_item", "source_unavailable")
PAGE_SIZE = 64
MAX_PAGES = 34
POLL_INTERVAL = 1.5
CONFLICT_DELAY = 3
REFRESH_RETRY = 15
RENEW_AFTER = 45
_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_HREF = re.compile(r"[A-Za-z0-9._~-]{1,128}")
_publishers = {}
_publishers_lock = threading.Lock()


def sharing_status(enabled):
    """Return only the aggregate state of publishers that are running here."""
    statuses = []
    if enabled:
        with _publishers_lock:
            statuses = [publisher.status for stop, publisher in _publishers.values() if not stop.is_set()]
    last = max((updated for _, updated in statuses if updated is not None), default=None)
    return {
        "shareCount": sum(count for count, _ in statuses),
        "lastSuccessfulUpdateAt": datetime.fromtimestamp(last, timezone.utc).isoformat() if last is not None else None,
    }


def _forget_publisher(user, stopped):
    with _publishers_lock:
        registered = _publishers.get(user)
        if registered is not None and registered[0] is stopped:
            del _publishers[user]


class _PausedError(Exception):
    """The account, setting or native revision changed during the operation."""


class _PendingEditsError(_PausedError):
    """Local edits to a shared collection have not been uploaded yet."""


class _SourceMovedError(_PausedError):
    """A shared collection changed after the server reported its token."""


class _IntentError(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def _seconds(value):
    if not isinstance(value, str):
        return None
    try:
        date = datetime.fromisoformat(value)
        return date.timestamp() if date.tzinfo is not None else None
    except (ValueError, OverflowError, OSError):
        return None


def _guard(grant):
    return {"generation": grant["generation"], "sourceToken": grant["sourceToken"]}


def _renew_due(grant):
    last = _seconds(grant.get("lastPublishedAt"))
    return grant.get("phase") not in {"fresh", "conflict"} or last is None or not 0 <= time.time() - last < RENEW_AFTER


def _encode(body):
    wire = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(wire) > MAX_BYTES:
        raise ProjectionError("share_too_large")
    return wire


def _valid_href(href, kind):
    return (
        isinstance(href, str)
        and _HREF.fullmatch(href)
        and href.endswith(EXTENSIONS[kind])
        and len(href) > len(EXTENSIONS[kind])
    )


def _sources(grant):
    rows = grant["sources"]
    if not isinstance(rows, list) or not 1 <= len(rows) <= 8:
        raise ValueError("Invalid sources")
    result = {}
    for row in rows:
        uid, kind, token = row["uid"], row["kind"], row["token"]
        if not _ID.fullmatch(uid) or uid in result or kind not in COLLECTION_TYPES or not _ID.fullmatch(token):
            raise ValueError("Invalid source")
        result[uid] = row
    if next(iter(result)) != grant["sourceUid"]:
        raise ValueError("Invalid primary source")
    return result


def _bindings(state, sources):
    by_uid = {}
    by_href = {}
    for row in state["full"]:
        source_uid, kind, href = row["sourceUid"], row["sourceKind"], row["href"]
        uid, etag = row["nativeUid"], row["nativeEtag"]
        uid_key, href_key = (source_uid, uid), (source_uid, href)
        if (
            source_uid not in sources
            or kind != sources[source_uid]["kind"]
            or not _valid_href(href, kind)
            or not _ID.fullmatch(uid)
            or uid == source_uid
            or not _ID.fullmatch(etag)
            or uid_key in by_uid
            or href_key in by_href
        ):
            raise ProjectionError()
        by_uid[uid_key] = row
        by_href[href_key] = row
    return by_uid, by_href


def _encrypted_wire(manager, item, base, deleted):
    # etebase-py 0.32 / Rust SDK 0.6.1 store this versioned MessagePack
    # tuple, including the saved CAS etag and encrypted chunk bodies.
    cache_version, packed = msgpack.unpackb(manager.cache_save(item, with_content=True))
    uid, version, key, revision, etag = msgpack.unpackb(bytes(packed))
    revision_uid, meta, is_deleted, chunks = revision
    if (
        cache_version != 1 or uid != item.uid or etag != base or is_deleted is not deleted
        or revision_uid == base or revision_uid != item.etag
    ):
        raise _IntentError("conflict")
    return {
        "uid": uid,
        "version": version,
        "encryptionKey": _base64(key),
        "etag": etag,
        "content": {
            "uid": revision_uid,
            "meta": _base64(meta),
            "deleted": is_deleted,
            "chunks": [[chunk_uid, _base64(body)] for chunk_uid, body in chunks],
        },
    }


def _base64(data):
    return None if data is None else base64.b64encode(data).decode("ascii")


def _read_meta(item):
    """Item metadata for reading. Missing metadata or another shape has no fields, as in the web app."""
    meta = item.meta
    return meta if isinstance(meta, dict) else {}


def _reject(owner, grant, work, reason):
    expires = _seconds(work.get("expiresAt"))
    if isinstance(work.get("id"), str) and _ID.fullmatch(work["id"]) and expires is not None and expires > time.time():
        owner(
            "POST", f"/grants/{grant['id']}/work/{work['id']}/reject",
            {"generation": grant["generation"], "sourceUid": work["sourceUid"], "reason": reason},
        )


class Publisher:
    """A poller keeps only retry timing between polls. The server owns every CAS guard."""

    def __init__(self):
        self.capable = False
        self.refresh_after = {}
        self.work_after = {}
        # Grant id -> the generations for which an unapproved grant was already reported.
        self.refused = {}
        # Grant id -> whether the owner's approval covers it. Unchecked grants are absent.
        self.approved = {}
        self.approvals_after = 0
        self.status = (0, None)

    def _updated(self):
        self.status = (self.status[0], time.time())

    def _count(self, active):
        self.status = (sum(self.approved.get(grant_id) is True for grant_id in active), self.status[1])

    def _approved(self, grant, approvals, owner, work=None):
        """Check the owner's approval before reading any source of the grant."""
        grant_id = grant["id"]
        allowed = sharing_approvals.allows(approvals(), grant)
        self.approved[grant_id] = allowed
        if allowed:
            self.refused.pop(grant_id, None)
            return True
        # Re-check later in case the owner confirms the share; report it once per generation.
        now = time.monotonic()
        self.refresh_after[grant_id] = self.work_after[grant_id] = now + REFRESH_RETRY
        try:
            if work is not None:
                # Pending work blocks the report, so refuse it first without reading any source.
                _reject(owner, grant, work, "unavailable")
            if grant["generation"] not in self.refused.get(grant_id, set()):
                reply = owner(
                    "POST", f"/grants/{grant_id}/unavailable", {**_guard(grant), "reason": "source_unavailable"},
                )
                # Only a report the server accepted counts; a failed one is retried after REFRESH_RETRY.
                # The report itself may advance the generation once; remember both.
                generations = self.refused[grant_id] = {grant["generation"]}
                replied = reply.get("grant") if isinstance(reply, dict) else None
                if isinstance(replied, dict) and type(replied.get("generation")) is int:
                    generations.add(replied["generation"])
        except _PausedError:
            raise
        except Exception:  # noqa: BLE001 - a lost or refused report is retried later
            pass
        return False

    def poll(self, session, assert_running, on_commit, *, request=scheduler_busy._request):
        assert_running()
        session._assert_session_current()
        endpoint = scheduler_busy.session_endpoint(session.etebase)

        def check():
            assert_running()
            session._assert_session_current()

        def owner(method, path, body=None):
            check()
            response = request(endpoint, method, path + "?kinds=1", body)
            check()
            return response

        if not self.capable:
            try:
                capability = owner("GET", "/capability")
            except scheduler_busy._Refused as error:
                if error.status == 404:
                    return 60
                raise
            if capability.get("enabled") is not True or not set(COLLECTION_TYPES) <= set(capability.get("kinds", ())):
                return 60
            self.capable = True

        try:
            grants = owner("GET", "/grants")["grants"]
        except scheduler_busy._Refused as error:
            if error.status == 404:
                self.capable = False
                self.status = (0, self.status[1])
                return 60
            raise
        active = {
            grant["id"]: grant for grant in grants if grant.get("mode") == "full" and _ID.fullmatch(grant["id"])
        }
        self.refresh_after = {uid: value for uid, value in self.refresh_after.items() if uid in active}
        self.work_after = {uid: value for uid, value in self.work_after.items() if uid in active}
        self.refused = {uid: value for uid, value in self.refused.items() if uid in active}
        self.approved = {uid: value for uid, value in self.approved.items() if uid in active}
        self._count(active)
        if not active:
            return REFRESH_RETRY

        loaded = []

        def approvals():
            # Read the approval records at most once per poll, and only when a grant needs them.
            # Every load re-decides the status of all listed grants, and a failed one leaves none approved.
            if not loaded:
                try:
                    book = sharing_approvals.load(session.etebase, check)
                except _PausedError:
                    raise
                except Exception:  # noqa: BLE001 - SDK may include private data in errors
                    loaded.append(None)
                    self.approved = {}
                    self.approvals_after = time.monotonic() + REFRESH_RETRY
                else:
                    loaded.append(book)
                    self.approved = {
                        grant_id: sharing_approvals.allows(book, listed) for grant_id, listed in active.items()
                    }
            if loaded[0] is None:
                raise sharing_approvals.ApprovalsUnavailableError()
            return loaded[0]

        # Establish the approval of newly listed grants so the status counts only approved ones.
        if active.keys() - self.approved.keys() and time.monotonic() >= self.approvals_after:
            try:
                approvals()
            except sharing_approvals.ApprovalsUnavailableError:
                pass

        due = []
        # Check for short-lived writes across all grants before scanning any collection.
        for grant_id, listed in active.items():
            if listed.get("accessLevel") == "read_only" and not _renew_due(listed):
                continue
            try:
                state = owner("GET", f"/grants/{grant_id}/state")
                grant = state["grant"]
                if grant["id"] != grant_id or grant["mode"] != "full" or not grant.get("sourceToken"):
                    continue
                work = next(
                    (work for work in state["work"] if (_seconds(work.get("expiresAt")) or 0) > time.time()),
                    None,
                )
                now = time.monotonic()
                if work:
                    if now >= self.work_after.get(grant_id, 0) and grant.get("accessLevel") == "read_write":
                        self.work_after[grant_id] = now + CONFLICT_DELAY
                        if not self._approved(grant, approvals, owner, work):
                            continue
                        if _process_work(session, check, owner, state, work):
                            self._updated()
                            on_commit()
                            self.refresh_after.pop(grant_id, None)
                    continue
                if now >= self.refresh_after.get(grant_id, 0) and _renew_due(grant):
                    due.append((grant_id, state))
            except _PausedError:
                check()
            except Exception:  # noqa: BLE001 - one share's failure must not stop the others
                # A concurrent publisher, revoked share or lost response is reconciled on the next poll.
                pass

        # One snapshot per poll keeps a scan of several large shares from starving writes.
        if due:
            grant_id, state = min(due, key=lambda row: self.refresh_after.get(row[0], 0))
            try:
                if self._approved(state["grant"], approvals, owner) and _refresh(session, check, owner, state):
                    self._updated()
            except _PausedError:
                check()
            except Exception:  # noqa: BLE001 - retried after REFRESH_RETRY
                pass
            finally:
                self.refresh_after[grant_id] = time.monotonic() + REFRESH_RETRY
        self._count(active)
        return POLL_INTERVAL


def _require_idle(session, uids):
    with db.atomic_connection():
        collections = models.CollectionEntity.select().where(
            (models.CollectionEntity.local_user == session.user) & models.CollectionEntity.uid.in_(tuple(uids))
        )
        if collections.where(models.CollectionEntity.new | models.CollectionEntity.dirty).exists():
            raise _PendingEditsError()
        if models.ItemEntity.select().where(
            models.ItemEntity.collection.in_(collections.select(models.CollectionEntity.id))
            & (models.ItemEntity.new | models.ItemEntity.dirty)
        ).exists():
            raise _PendingEditsError()


def _cached_envelopes(session):
    """(uid, envelope) of every collection the local sync cached for this account."""
    with db.atomic_connection():
        return [
            (row.uid, row.eb_col)
            for row in models.CollectionEntity.select(models.CollectionEntity.uid, models.CollectionEntity.eb_col)
            .where(models.CollectionEntity.local_user == session.user)
        ]


def _open_source(session, check, source):
    manager = session.etebase.get_collection_manager()
    check()
    collection = manager.fetch(source["uid"])
    check()
    if collection.stoken != source["token"]:
        raise _SourceMovedError()
    if (
        collection.uid != source["uid"]
        or collection.deleted
        or collection.access_level != CollectionAccessLevel.Admin
        or not collection.verify()
        or collection.collection_type != COLLECTION_TYPES[source["kind"]]
        # The same check local sync applies before it uses a collection key.
        or not collection_keys_are_distinct(
            [*_cached_envelopes(session), (collection.uid, manager.cache_save(collection))]
        )
    ):
        raise ProjectionError("source_unavailable")
    items = manager.get_item_manager(collection)
    if source["kind"] == "events":
        root = collection.item
        if not root.verify():
            raise ProjectionError("source_unavailable")
        if root.missing_content:
            check()
            items.download_content(root)
            check()
        raw = capped_bytes("events", root.content)
        try:
            raw.decode("utf-8")
        except UnicodeError:
            raise ProjectionError() from None
        if birthdays.parse_birthday_marker(raw):
            raise ProjectionError("source_unavailable")
    return collection, items


def _list_source(collection, items, check, added=0):
    """Yield the live items. ``added`` native rows must still fit the scan budget afterwards."""
    cursor = None
    seen = set()
    seen_cursors = set()
    for _ in range(MAX_PAGES):
        check()
        page = items.list(FetchOptions().stoken(cursor).limit(PAGE_SIZE).with_collection(True))
        check()
        rows = list(page.data)
        if len(rows) > PAGE_SIZE:
            raise ProjectionError("source_unavailable")
        for item in rows:
            if not item.uid or item.uid in seen or not item.verify():
                raise ProjectionError("source_unavailable")
            seen.add(item.uid)
            if item.uid == collection.uid:
                if item.deleted or item.etag != collection.etag:
                    raise _PausedError()
            elif not item.deleted:
                if not item.etag:
                    raise ProjectionError("source_unavailable")
                yield item
        if page.done and collection.uid in seen:
            # Every row counts toward the budget, including the root and deleted items.
            if len(seen) + added > MAX_PAGES * PAGE_SIZE:
                raise ProjectionError("share_too_large")
            return
        cursor = page.stoken
        if page.done or not cursor or cursor in seen_cursors or not rows:
            raise ProjectionError("source_unavailable")
        seen_cursors.add(cursor)
    raise ProjectionError("source_unavailable")


def _content(items, item, check):
    if item.missing_content:
        check()
        items.download_content(item)
        check()
    return item.content


def _snapshot(session, check, state, sources, by_uid, by_href, change=None):
    """The encoded publication of every source.

    ``change`` is a recipient write that is not committed yet: ``(replaced_uid, row)``. Its
    published row takes the place of the native item it replaces, or is added for a create.
    """
    full, skipped = [], []
    total = 0
    for uid, source in sources.items():
        kind = source["kind"]
        collection, items = _open_source(session, check, source)
        resource_uids = set()
        changed = change is not None and change[1]["sourceUid"] == uid
        # A create adds a native row that every later scan of this source must also read.
        rows = _list_source(collection, items, check, added=int(changed and change[0] is None))
        if changed:
            rows = itertools.chain((item for item in rows if item.uid != change[0]), [None])
        for item in rows:
            if len(full) + len(skipped) >= MAX_OBJECTS:
                raise ProjectionError("share_too_large")
            if item is None:
                row = change[1]
                total += len(row["content"].encode("utf-8"))
                if total > MAX_BYTES:
                    raise ProjectionError("share_too_large")
                full.append(row)
                continue
            binding = {"sourceUid": uid, "nativeUid": item.uid, "nativeEtag": item.etag}
            meta = _read_meta(item) if kind == "notes" else {}
            if kind == "notes" and note_is_skipped(meta):
                skipped.append(binding)
                continue
            content, resource_id = project(kind, _content(items, item, check), meta)
            if resource_id is not None:
                if resource_id in resource_uids:
                    raise ProjectionError()
                resource_uids.add(resource_id)
            total += len(content.encode("utf-8"))
            if total > MAX_BYTES:
                raise ProjectionError("share_too_large")
            old = by_uid.get((uid, item.uid))
            if old:
                href = old["href"]
            else:
                for _ in range(8):
                    href = new_href(kind, meta)
                    if (uid, href) not in by_href:
                        break
                else:
                    raise ProjectionError("source_unavailable")
            by_href[uid, href] = binding
            full.append({**binding, "href": href, "content": content})
    snapshot = {**_guard(state["grant"]), "full": full}
    if skipped:
        snapshot["skipped"] = skipped
    return _encode(snapshot)


def _refresh(session, check, owner, state):
    grant = state["grant"]
    path = f"/grants/{grant['id']}"
    sources = _sources(grant)
    _require_idle(session, sources)
    try:
        by_uid, by_href = _bindings(state, sources)
        payload = _snapshot(session, check, state, sources, by_uid, by_href)
    except _PausedError:
        raise
    except ProjectionError as error:
        reason = error.reason
    except Exception:  # noqa: BLE001 - SDK may include private data in errors
        reason = "source_unavailable"
    else:
        _require_idle(session, sources)
        try:
            owner("POST", path + "/publish", payload)
            return True
        except scheduler_busy._Refused as error:
            if error.status not in (400, 413, 422):
                raise
            # The server already recorded a fixed validation failure under the same guard.
            if error.code in PUBLISH_FAILURES:
                return False
            # Rejected before parsing, such as 413 capacity: record a reason like the web publisher.
            reason = "share_too_large" if error.status == 413 else "invalid_item"
    owner("POST", path + "/unavailable", {**_guard(grant), "reason": reason})
    return False


def _prepare_work(session, check, source, work, bound):
    kind, operation = source["kind"], work["kind"]
    uid, base = work["nativeUid"], work["nativeEtag"]
    creating = operation == "create"
    if creating:
        if uid is not None or base is not None or bound is not None:
            raise _IntentError("conflict")
    elif not bound or uid != bound["nativeUid"] or base != bound["nativeEtag"]:
        raise _IntentError("conflict")

    collection, manager = _open_source(session, check, source)
    item, meta = None, {}
    if not creating:
        check()
        item = manager.fetch(uid)
        check()
        if item.uid != uid or uid == collection.uid or item.etag != base or item.deleted or not item.verify():
            raise _IntentError("conflict")
        if kind == "notes" and note_is_skipped(_read_meta(item)):
            raise _IntentError("unsupported")
        if operation == "delete":
            if work["content"] is not None:
                raise _IntentError("conflict")
            item.delete()
            return _encrypted_wire(manager, item, base, True), None
        # Only a plain map can take the new fields without losing what another client stored.
        if item.meta is not None and not isinstance(item.meta, dict):
            raise _IntentError("unsupported")
        meta = dict(item.meta or {})

    content = work["content"]
    if not isinstance(content, str):
        raise _IntentError("unsupported")
    data = capped_bytes(kind, content)
    if kind == "notes":
        title, body = read_note(content)
        if title is not None:
            meta["name"] = title
        elif creating:
            meta["name"] = work["href"][:-3]
        data = capped_bytes(kind, body)
    else:
        incoming_uid = resource_uid(kind, content)
        if item is not None:
            _, current_uid = project(kind, _content(manager, item, check), {})
            if incoming_uid != current_uid:
                raise _IntentError("conflict")
        # Another item of the collection may already use this UID.
        for other in _list_source(collection, manager, check):
            if other.uid == uid:
                continue
            try:
                _, other_uid = project(kind, _content(manager, other, check), {})
            except ProjectionError:
                raise _IntentError("unavailable") from None
            if other_uid == incoming_uid:
                raise _IntentError("conflict")
    meta["mtime"] = time.time_ns() // 1_000_000
    # The export adds frontmatter, so a note body that fits the cap alone can still be too
    # large to publish. Refuse it here rather than make the whole share unavailable.
    published, _ = project(kind, data, meta if kind == "notes" else {})
    if creating:
        item = manager.create(meta, data)
        if item.uid == collection.uid:
            raise _IntentError("conflict")
    else:
        item.content = data
        item.meta = meta
    wire = _encrypted_wire(manager, item, base, False)
    return wire, {
        "sourceUid": source["uid"], "nativeUid": item.uid, "nativeEtag": item.etag,
        "href": work["href"], "content": published,
    }


def _process_work(session, check, owner, state, work):
    grant = state["grant"]
    sources = _sources(grant)
    source_uid = work["sourceUid"]
    if not isinstance(work["id"], str) or not _ID.fullmatch(work["id"]) or not isinstance(source_uid, str):
        return False

    # A malformed state is not this change's fault; the next poll reads it again.
    by_uid, by_href = _bindings(state, sources)
    expires = _seconds(work["expiresAt"])
    path = f"/grants/{grant['id']}/work/{work['id']}"
    # Rejections use the same reasons as the web publisher, so a change never waits for its expiry.
    try:
        source = sources.get(source_uid)
        if (
            source is None or work["sourceKind"] != source["kind"]
            or work["kind"] not in {"create", "replace", "delete"}
            or not _valid_href(work["href"], source["kind"])
        ):
            raise _IntentError("conflict")
        _require_idle(session, [source_uid])
        item, row = _prepare_work(session, check, source, work, by_href.get((source_uid, work["href"])))
        try:
            payload = _encode({**_guard(grant), "sourceUid": source_uid, "item": item})
        except ProjectionError:
            raise _IntentError("unavailable") from None
        if row is not None:
            # The next publication carries every item of the share, and JSON escaping makes it
            # larger than the items themselves. Measure it as the refresh will, with this
            # change applied, so a saved change cannot make the whole share unavailable.
            by_href[source_uid, row["href"]] = row
            # A commit advances the generation, which the next publication carries.
            after = {**state, "grant": {**grant, "generation": grant["generation"] + 1}}
            _snapshot(session, check, after, sources, by_uid, by_href, (work["nativeUid"], row))
        _require_idle(session, [source_uid])
    except _PendingEditsError:
        reason = "unavailable"
    except _SourceMovedError:
        reason = "conflict"
    except _PausedError:
        raise
    except _IntentError as error:
        reason = error.reason
    except ProjectionError as error:
        reason = "unavailable" if error.reason == "source_unavailable" else "unsupported"
    except Exception:  # noqa: BLE001 - SDK may include private data in errors
        reason = "unavailable"
    else:
        if expires is not None and expires > time.time():
            return owner("POST", path + "/commit", payload).get("committed") is True
        return False

    _reject(owner, grant, work, reason)
    return False


def run_publisher(user, stopped, on_commit):
    """Use a separate SDK session so sharing cannot delay the local DAV sync."""
    publisher = None
    identity = None
    next_poll = 0

    def assert_running():
        if stopped.is_set() or not config.outbound_sharing_enabled():
            raise _PausedError()

    while not stopped.is_set():
        try:
            assert_running()
            if time.monotonic() >= next_poll:
                with etesync_for_user(user, exclusive=False) as (session, _):
                    current = (session.stored_session, session.remote_url)
                    if publisher is None or current != identity:
                        publisher = Publisher()
                        identity = current
                        with _publishers_lock:
                            assert_running()
                            _publishers[user] = (stopped, publisher)
                    delay = publisher.poll(session, assert_running, on_commit)
                next_poll = time.monotonic() + delay
        except _PausedError:
            if publisher is not None:
                _forget_publisher(user, stopped)
            publisher = None
            identity = None
            next_poll = 0
        except Exception:  # noqa: BLE001 - keep private SDK data out of logs
            logger.debug("External sharing poll did not complete")
            next_poll = time.monotonic() + REFRESH_RETRY
        stopped.wait(POLL_INTERVAL)
    _forget_publisher(user, stopped)
