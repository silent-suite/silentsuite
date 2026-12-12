"""Owner approvals of External sharing grants, read from end-to-end encrypted records.

The server lists each grant's sources, but only the owner's own records say what the owner
agreed to share. The web app writes one item per grant into an Admin-owned collection of
``COLLECTION_TYPE``. Etebase authenticates item content with the collection key, so the
server cannot create or change an approval. The Bridge only reads these records: it never
writes them, never syncs the collection into its local cache and never serves it over DAV.
"""

import json
import re
from dataclasses import dataclass

from etebase import CollectionAccessLevel, FetchOptions

COLLECTION_TYPE = "silentsuite.sharing-approvals"
KINDS = frozenset({"events", "tasks", "contacts", "notes"})
MODES = frozenset({"full", "scheduler"})
ACCESS_LEVELS = frozenset({"read_only", "read_write"})
MAX_RECORD_BYTES = 4096
PAGE_SIZE = 64
MAX_PAGES = 64
_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_RECORD_KEYS = {"v", "grantId", "mode", "accessLevel", "sources"}
_SOURCE_KEYS = {"uid", "kind"}


def _one_of(value, allowed):
    # Records and listings are untrusted JSON: a list or object must not reach a set lookup.
    return isinstance(value, str) and value in allowed


def _opaque(value):
    return isinstance(value, str) and _ID.fullmatch(value) is not None


class ApprovalsUnavailableError(Exception):
    """The approval records could not be read completely. Nothing is published meanwhile."""


@dataclass(frozen=True)
class Approval:
    mode: str
    access_level: str
    sources: frozenset
    # The first approved source. For a scheduling share it is the calendar that receives bookings.
    first: str | None = None


def _pages(fetch, check):
    cursor = None
    seen = set()
    for _ in range(MAX_PAGES):
        check()
        page = fetch(FetchOptions().stoken(cursor).limit(PAGE_SIZE))
        check()
        yield from page.data
        if page.done:
            return
        cursor = page.stoken
        if not cursor or cursor in seen:
            raise ApprovalsUnavailableError()
        seen.add(cursor)
    raise ApprovalsUnavailableError()


def parse(raw):
    """Return ``(grant_id, Approval)`` for one record, or None when it is not a valid version 1 record."""
    if len(raw) > MAX_RECORD_BYTES:
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError):
        return None
    # The same strict shape the web app accepts.
    if not isinstance(data, dict) or data.keys() != _RECORD_KEYS or type(data["v"]) is not int or data["v"] != 1:
        return None
    grant_id, mode, level, rows = data["grantId"], data["mode"], data["accessLevel"], data["sources"]
    if (
        not _opaque(grant_id) or not _one_of(mode, MODES) or not _one_of(level, ACCESS_LEVELS)
        or not isinstance(rows, list) or not 1 <= len(rows) <= 8
    ):
        return None
    sources = set()
    for row in rows:
        if (
            not isinstance(row, dict) or row.keys() != _SOURCE_KEYS
            or not _opaque(row["uid"]) or not _one_of(row["kind"], KINDS)
        ):
            return None
        sources.add((row["uid"], row["kind"]))
    return grant_id, Approval(mode, level, frozenset(sources), rows[0]["uid"])


def load(account, check=lambda: None):
    """Read every approval record of the signed-in owner as ``{grant_id: [Approval, ...]}``.

    Only collections of the exact type that the owner administers count, and the union of
    their items is used. Raises ApprovalsUnavailableError when the listing is incomplete.
    """
    manager = account.get_collection_manager()
    approvals = {}
    for collection in _pages(lambda options: manager.list([COLLECTION_TYPE], options), check):
        if (
            collection.deleted or collection.collection_type != COLLECTION_TYPE
            or collection.access_level != CollectionAccessLevel.Admin or not collection.verify()
        ):
            continue
        items = manager.get_item_manager(collection)
        for item in _pages(items.list, check):
            if item.deleted or not item.verify():
                continue
            if item.missing_content:
                check()
                items.download_content(item)
                check()
            record = parse(bytes(item.content))
            meta = item.meta
            # A record with missing or malformed metadata is skipped, not allowed to block the others.
            if record is not None and isinstance(meta, dict) and meta.get("name") == record[0]:
                approvals.setdefault(record[0], []).append(record[1])
    return approvals


def allows(approvals, grant):
    """Whether an approval covers the grant as the server lists it.

    Every listed source (uid and kind) must be approved, the mode must match, and the listed
    access level must not be wider than the approved one. A scheduling share must also book
    into the approved first calendar; its other calendars only contribute busy time.
    """
    mode, grant_id = grant.get("mode"), grant.get("id")
    # Legacy listings omit the access level and per-source kinds of event and scheduling shares.
    level = grant.get("accessLevel", "read_write")
    rows = grant.get("sources") or [{"uid": grant.get("sourceUid")}]
    if (
        not _one_of(mode, MODES) or not _opaque(grant_id) or not _one_of(level, ACCESS_LEVELS)
        or not isinstance(rows, list)
    ):
        return False
    first = rows[0].get("uid") if rows and isinstance(rows[0], dict) else None
    if mode == "scheduler" and grant.get("sourceUid", first) != first:
        return False
    listed = set()
    for row in rows:
        if not isinstance(row, dict) or not _opaque(row.get("uid")) or not _one_of(row.get("kind", "events"), KINDS):
            return False
        listed.add((row["uid"], row.get("kind", "events")))
    return any(
        approval.mode == mode
        and level in (approval.access_level, "read_only")
        and listed <= approval.sources
        and (mode != "scheduler" or approval.first == first)
        for approval in approvals.get(grant_id, ())
    )
