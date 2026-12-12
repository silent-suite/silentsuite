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
MAX_RECORD_BYTES = 16 * 1024
PAGE_SIZE = 64
MAX_PAGES = 64
_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")


class ApprovalsUnavailableError(Exception):
    """The approval records could not be read completely. Nothing is published meanwhile."""


@dataclass(frozen=True)
class Approval:
    mode: str
    access_level: str
    sources: frozenset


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
    if not isinstance(data, dict) or type(data.get("v")) is not int or data["v"] != 1:
        return None
    grant_id, mode, level, rows = data.get("grantId"), data.get("mode"), data.get("accessLevel"), data.get("sources")
    if (
        not isinstance(grant_id, str) or not _ID.fullmatch(grant_id)
        or mode not in MODES or level not in ACCESS_LEVELS
        or not isinstance(rows, list) or not 1 <= len(rows) <= 8
    ):
        return None
    sources = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("uid"), str) or row.get("kind") not in KINDS:
            return None
        sources.add((row["uid"], row["kind"]))
    return grant_id, Approval(mode, level, frozenset(sources))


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
            if record is not None and item.meta.get("name") == record[0]:
                approvals.setdefault(record[0], []).append(record[1])
    return approvals


def allows(approvals, grant):
    """Whether an approval covers the grant as the server lists it.

    Every listed source (uid and kind) must be approved, the mode must match, and the listed
    access level must not be wider than the approved one.
    """
    mode = grant.get("mode")
    # Legacy listings omit the access level and per-source kinds of event and scheduling shares.
    level = grant.get("accessLevel", "read_write")
    rows = grant.get("sources") or [{"uid": grant.get("sourceUid")}]
    if level not in ACCESS_LEVELS or not isinstance(rows, list):
        return False
    listed = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("uid"), str):
            return False
        listed.add((row["uid"], row.get("kind", "events")))
    return any(
        approval.mode == mode
        and level in (approval.access_level, "read_only")
        and listed <= approval.sources
        for approval in approvals.get(grant.get("id"), ())
    )
