import base64
import hashlib
import json
import secrets
from contextlib import contextmanager
from datetime import timedelta
from functools import wraps
from uuid import UUID

from django.db import connections, transaction
from django.db.models import Exists, F, Max, OuterRef, Q, Subquery, Value
from django.db.models.functions import Coalesce, Greatest
from django.utils import timezone
from django.utils.crypto import salted_hmac

from etebase_server.django import models as native
from etebase_server.fastapi.db_hack import django_db_cleanup

from . import config
from .kinds import collection_name, resource_kind
from .models import Grant, Intent, Resource
from .schema import utc_instant, utc_string

PENDING = 102
COMMITTED = (201, 204)


class ShareError(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status
        self.code = code


def missing():
    return ShareError(404, "not_found")


def stale():
    return ShareError(409, "stale")


def invalid():
    return ShareError(400, "invalid_request")


def uid(value: str | UUID) -> UUID:
    if isinstance(value, UUID):
        return value
    try:
        parsed = UUID(value)
    except (AttributeError, TypeError, ValueError):
        raise missing() from None
    if str(parsed) != value:
        raise missing()
    return parsed


def digest(*values) -> str:
    return hashlib.sha256(json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def password_verifier(salt: bytes, password: str) -> bytes:
    return hashlib.sha256(salt + password.encode("ascii")).digest()


def issue_secret() -> str:
    return secrets.token_urlsafe(32)


def clean_database(func):
    """Use a bounded, short-lived Django connection on the calling thread."""
    @wraps(func)
    def wrapped(*args, **kwargs):
        django_db_cleanup()
        db = connections["default"]
        try:
            if db.vendor == "postgresql":
                with db.cursor() as cursor:
                    cursor.execute("SET lock_timeout = '350ms'")
                    cursor.execute("SET statement_timeout = '2s'")
            elif db.vendor == "sqlite":
                with db.cursor() as cursor:
                    cursor.execute("PRAGMA busy_timeout = 350")
            return func(*args, **kwargs)
        finally:
            # The DAV waiter releases this thread and connection between calls.
            db.close()

    return wrapped


@contextmanager
def stage_transaction():
    # SQLite serializes writers and refuses a stale read-to-write upgrade.
    # PostgreSQL needs the same guarantee across unlike grants and processes.
    with transaction.atomic():
        db = connections["default"]
        if db.vendor == "postgresql":
            with db.cursor() as cursor:
                cursor.execute("SELECT pg_try_advisory_xact_lock(%s, %s)", [0x45544542, 0x43444156])
                if not cursor.fetchone()[0]:
                    raise ShareError(503, "busy")
        yield


def live_sources(owner_id):
    membership = native.CollectionMember.objects.filter(
        collection_id=OuterRef("pk"),
        user_id=owner_id,
        accessLevel__in=(native.AccessLevels.ADMIN, native.AccessLevels.READ_WRITE),
    )
    root = native.CollectionItemRevision.objects.filter(item_id=OuterRef("main_item_id"), current=True, deleted=False)
    return native.Collection.objects.filter(
        Exists(membership), Exists(root), owner_id=owner_id, owner__is_active=True, main_item__collection_id=F("pk")
    )


def grant_reference(grant_id, *, owner_id=None):
    query = Grant.objects.filter(pk=grant_id)
    if owner_id is not None:
        query = query.filter(owner_id=owner_id)
    return query.values("source_id", "owner_id", "busy_source_uids", "extra_sources").first()


def lock_source_and_grant(grant_id, *, owner_id=None):
    reference = grant_reference(grant_id, owner_id=owner_id)
    if reference is None:
        raise missing()
    # Caller holds the native stoken lock when writing native or publication
    # state. A DAV stage takes only its admission lock before locking the source.
    # Native writes lock their collection row, so locking every covered source
    # (in key order, before the grant) settles them for a booking decision.
    rows = list(
        live_sources(reference["owner_id"])
        .select_for_update(of=("self",))
        .filter(Q(pk=reference["source_id"]) | Q(uid__in=[
            *reference["busy_source_uids"], *(source["uid"] for source in reference["extra_sources"])
        ]))
        .order_by("pk")
    )
    source = next((row for row in rows if row.pk == reference["source_id"]), None)
    grant = (
        Grant.objects.select_for_update()
        .filter(pk=grant_id, source_id=reference["source_id"], owner_id=reference["owner_id"])
        .first()
    )
    if grant is None:
        raise missing()
    return source, grant


def current_token(source) -> str | None:
    if source is None:
        return None
    # Same ordering as Collection.stoken, without a join from every member
    # to every current item. Read both candidates in the same SQL snapshot.
    item = (
        native.CollectionItemRevision.objects.filter(item__collection=OuterRef("pk"), current=True)
        .values("item__collection")
        .annotate(last=Max("stoken_id"))
        .values("last")
    )
    member = (
        native.CollectionMember.objects.filter(collection=OuterRef("pk"), stoken_id__isnull=False)
        .values("collection")
        .annotate(last=Max("stoken_id"))
        .values("last")
    )
    latest = (
        native.Collection.objects.filter(pk=source.pk)
        .annotate(latest=Greatest(Coalesce(Subquery(item), Value(0)), Coalesce(Subquery(member), Value(0))))
        .values("latest")
    )
    return native.Stoken.objects.filter(pk=Subquery(latest)).values_list("uid", flat=True).first()


def native_revision(source, native_uid):
    if source is None or native_uid is None:
        return None
    return (
        native.CollectionItemRevision.objects.filter(item__collection=source, item__uid=native_uid, current=True)
        .exclude(item_id=source.main_item_id)
        .select_related("item")
        .first()
    )


def source_specs(grant):
    return [
        (grant.source.uid, grant.source_kind),
        *((source["uid"], source["kind"]) for source in grant.extra_sources),
        *((source_uid, "events") for source_uid in grant.busy_source_uids),
    ]


def needs_kinds(grant):
    return grant.source_kind != "events" or bool(grant.extra_sources) or grant.access_level != "read_write"


def require_kinds(grant, kinds):
    if not kinds and needs_kinds(grant):
        raise missing()


def grant_sources(grant):
    """The grant's sources, destination first, each live collection or None."""
    uids = [source_uid for source_uid, _ in source_specs(grant)]
    live = {source.uid: source for source in live_sources(grant.owner_id).filter(uid__in=uids)}
    return [(source_uid, live.get(source_uid)) for source_uid in uids]


def composite_token(tokens):
    """One revision token over [(uid, token)], destination first; None if any calendar is gone."""
    if not tokens or any(token is None for _, token in tokens):
        return None
    if len(tokens) == 1:
        # Single-calendar shares keep the raw stoken, so older owner apps still match it.
        return tokens[0][1]
    payload = json.dumps([[source_uid, token] for source_uid, token in tokens], separators=(",", ":"))
    hashed = hashlib.sha256(b"silentsuite-outbound-sources-v1\0" + payload.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(hashed).decode("ascii").rstrip("=")[:43]


def grant_tokens(grant):
    tokens = [(source_uid, current_token(source)) for source_uid, source in grant_sources(grant)]
    return tokens, composite_token(tokens)


def fresh(grant, token, now):
    if grant.mode == "scheduler":
        # No lease: the publication holds until a covered calendar changes. Served
        # busy time also includes every server-held booking (served_busy), so no
        # owner app needs to be online to keep it correct.
        return bool(token and grant.published_at and grant.published_token == token)
    return bool(token and grant.published_token == token and grant.valid_until and grant.valid_until > now)


def uncopied(grant):
    return Resource.objects.filter(grant=grant, detached=False).exclude(version=F("copied_version"))


def pending_copies(grant):
    # Every accepted recipient change not in the calendar yet, including one whose
    # copy was refused, so the owner is asked before revoking would drop it.
    return Resource.objects.filter(grant=grant).exclude(version=F("copied_version")).count()


def grant_json(grant, tokens, now, *, kinds=False):
    token = composite_token(tokens)
    if grant.published_at is None:
        phase = "unpublished"
    elif not fresh(grant, token, now):
        phase = "stale"
    else:
        phase = "conflict" if grant.conflicted else "fresh"
    result = {
        "id": str(grant.pk),
        "sourceUid": tokens[0][0],
        "mode": grant.mode,
        "label": grant.label,
        "zone": grant.zone,
        "generation": grant.generation,
        "sourceToken": token,
        "sources": [{"uid": source_uid, "token": source_token} for source_uid, source_token in tokens],
        "pendingCopies": pending_copies(grant) if grant.mode == "scheduler" else 0,
        "phase": phase,
        "lastPublishedAt": utc_string(grant.published_at) if grant.published_at else None,
        "coverageStart": utc_string(grant.coverage_start) if grant.coverage_start else None,
        "coverageEnd": utc_string(grant.coverage_end) if grant.coverage_end else None,
    }
    if kinds:
        for index, (source, (_, kind)) in enumerate(zip(result["sources"], source_specs(grant), strict=True)):
            source["kind"] = kind
            if grant.mode == "full":
                home = resource_kind(kind).home
                name = collection_name(kind, index, len(tokens))
                source["davPath"] = f"{config.DAV_BASE}{home}/{grant.pk}/{name}/"
        failure = "source_unavailable" if token is None and grant.mode == "full" else grant.publish_failure
        result.update(accessLevel=grant.access_level, publishFailure=failure or None)
    return result


def intent_json(intent, source=None):
    result = {
        "id": str(intent.pk),
        "kind": intent.kind,
        "href": intent.href,
        "nativeUid": intent.native_uid,
        "nativeEtag": intent.native_etag,
        "expiresAt": utc_string(intent.expires_at),
    }
    if source is None:
        result["ics"] = intent.ics
    else:
        result["sourceUid"], result["sourceKind"] = source
        result["content"] = intent.ics
    return result


def finish(query, status, now, **extra):
    """Finish pending work and erase recipient data in the same write."""
    return query.filter(status=PENDING).update(
        status=status,
        href="",
        uid="",
        ics=None,
        size=0,
        finished_at=now,
        retain_until=now + (config.REPLAY_WINDOW if status in COMMITTED else config.FAILED_WINDOW),
        **extra,
    )


def supersede_work(grant, now):
    finish(Intent.objects.filter(grant=grant), 409, now)


def check_guard(grant, token, request):
    if grant.generation != request.generation or not token or token != request.sourceToken:
        raise stale()


def bytes_and_etag(resource_id, native_etag, body):
    # Include the opaque incarnation and revision so an old precondition
    # cannot come back into force when a later edit restores identical bytes.
    return len(body.encode("utf-8")), digest(str(resource_id), native_etag, body)


def booking_etag(resource_id, version, body):
    # A server-side version instead of the native revision: copying the booking
    # into the owner's calendar must not change the recipient's ETag.
    return len(body.encode("utf-8")), digest(str(resource_id), version, body)


def copy_work_id(resource) -> str:
    # One id per booking version, so a commit for an older version finds no work.
    return str(UUID(hex=digest("copy", str(resource.pk), resource.version)[:32], version=4))


def interval_id(grant, start: str, end: str) -> str:
    # Keyed by a server-only secret and assigned to every served interval, so a
    # recipient cannot tell bookings or merged blocks from owner events by id.
    # Never key it with anything served (the fallback id appears in hrefs).
    mac = salted_hmac("silentsuite.outbound-caldav.busy-id", f"{grant.pk}|{start}|{end}", algorithm="sha256")
    return str(UUID(bytes=mac.digest()[:16], version=4))


def merge_busy(grant, published, extra, now):
    """Canonical merged busy set from published rows and extra (start, end) pairs, past dropped."""
    spans = sorted([(utc_instant(row["start"]), utc_instant(row["end"])) for row in published] + list(extra))
    merged = []
    for start, end in spans:
        if end <= now:
            continue
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    result = []
    for start, end in merged:
        lo, hi = utc_string(start), utc_string(end)
        result.append({"id": interval_id(grant, lo, hi), "start": lo, "end": hi})
    return result


def copy_changes(rows):
    """{resource pk: "edited" | "deleted"} for copied bookings changed in the owner's calendar.

    rows: (pk, source collection pk, native_uid, native_etag) of copied bookings.
    """
    rows = [row for row in rows if row[2] is not None]
    if not rows:
        return {}
    current = {
        (collection_id, item_uid): (revision, deleted)
        for collection_id, item_uid, revision, deleted in native.CollectionItemRevision.objects.filter(
            current=True,
            item__collection_id__in={row[1] for row in rows},
            item__uid__in={row[2] for row in rows},
        ).values_list("item__collection_id", "item__uid", "uid", "deleted")
    }
    changes = {}
    for pk, collection_id, native_uid, native_etag in rows:
        revision, deleted = current.get((collection_id, native_uid), (None, True))
        if deleted:
            changes[pk] = "deleted"
        elif revision != native_etag:
            changes[pk] = "edited"
    return changes


def held_bookings(owner_id, source_uids, now, exclude=None):
    """Live server-held bookings of any of the owner's scheduler shares landing in these calendars."""
    rows = list(
        Resource.objects.filter(
            grant__owner_id=owner_id,
            grant__mode="scheduler",
            grant__source__uid__in=source_uids,
            cancelled=False,
            booking_start__isnull=False,
            booking_end__gt=now,
        )
        .exclude(pk=exclude)
        .values_list("pk", "grant__source_id", "native_uid", "native_etag", "detached", "booking_start", "booking_end")
    )
    changed = copy_changes([row[:4] for row in rows])
    # A copy the owner edited or deleted leaves the union: the owner's calendar is
    # then the source of busy time. Any other booking stays busy, even if its copy
    # was refused, so a refused copy cannot reopen an accepted slot.
    return [(start, end) for pk, _, _, _, _, start, end in rows if pk not in changed]


def served_busy(grant, source_uids, now):
    return merge_busy(grant, grant.busy, held_bookings(grant.owner_id, source_uids, now), now)


def purge_bookings(grant, now):
    """Lazily drop readable booking copies that are no longer needed. Caller holds the grant lock."""
    if grant.mode != "scheduler":
        return
    rows = Resource.objects.filter(grant=grant)
    ended = Q(version=F("copied_version"), booking_end__lt=now - timedelta(days=1)) | Q(
        Q(booking_end__lte=now) | Q(cancelled=True), detached=True
    )
    gone = list(rows.filter(ended).values_list("pk", flat=True))
    changed = copy_changes(
        rows.filter(detached=False, native_uid__isnull=False).values_list(
            "pk", "grant__source_id", "native_uid", "native_etag"
        )
    )
    gone += [pk for pk, change in changed.items() if change == "deleted"]
    edited = [pk for pk, change in changed.items() if change == "edited"]
    # Write only when there is something to change: DAV reads call this, and on
    # SQLite even a DELETE that matches nothing takes the database write lock,
    # which would refuse a recipient's concurrent booking write.
    if gone:
        rows.filter(pk__in=gone).delete()
    if edited:
        rows.filter(pk__in=edited).update(detached=True)


def booking_allowed(grant, proposed, previous: Resource | None, occupied):
    start, end = proposed
    if not grant.coverage_start or not grant.coverage_end:
        return False
    if not grant.coverage_start <= start < end <= grant.coverage_end:
        return False

    additions = [(start, end)]
    if previous and previous.booking_start and previous.booking_end:
        # The owner publisher verifies the provenance-bound old occurrence
        # and reprojects excluding only it. The server independently checks
        # every newly occupied instant against the stored occupied union.
        additions = [
            (start, min(end, previous.booking_start)),
            (max(start, previous.booking_end), end),
        ]
    for busy_start, busy_end in occupied:
        if any(lo < hi and lo < busy_end and hi > busy_start for lo, hi in additions):
            return False
    return True
