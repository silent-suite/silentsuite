import hashlib
import json
import secrets
from contextlib import contextmanager
from functools import wraps
from uuid import UUID

from django.db import connections, transaction
from django.db.models import Exists, F, Max, OuterRef, Subquery, Value
from django.db.models.functions import Coalesce, Greatest
from django.utils import timezone

from etebase_server.django import models as native
from etebase_server.fastapi.db_hack import django_db_cleanup

from . import config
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
    return query.values("source_id", "owner_id").first()


def lock_source_and_grant(grant_id, *, owner_id=None):
    reference = grant_reference(grant_id, owner_id=owner_id)
    if reference is None:
        raise missing()
    # Caller holds the native stoken lock when writing native or publication
    # state. A DAV stage takes only its admission lock before locking the source.
    source = (
        live_sources(reference["owner_id"])
        .select_for_update(of=("self",))
        .filter(pk=reference["source_id"])
        .first()
    )
    grant = Grant.objects.select_for_update().filter(pk=grant_id, **reference).first()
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


def fresh(grant, token, now):
    return bool(token and grant.published_token == token and grant.valid_until and grant.valid_until > now)


def grant_json(grant, source_uid, token, now):
    if grant.published_at is None:
        phase = "unpublished"
    elif not fresh(grant, token, now):
        phase = "stale"
    else:
        phase = "conflict" if grant.conflicted else "fresh"
    return {
        "id": str(grant.pk),
        "sourceUid": source_uid,
        "mode": grant.mode,
        "label": grant.label,
        "zone": grant.zone,
        "generation": grant.generation,
        "sourceToken": token,
        "phase": phase,
        "lastPublishedAt": utc_string(grant.published_at) if grant.published_at else None,
        "coverageStart": utc_string(grant.coverage_start) if grant.coverage_start else None,
        "coverageEnd": utc_string(grant.coverage_end) if grant.coverage_end else None,
    }


def intent_json(intent):
    return {
        "id": str(intent.pk),
        "kind": intent.kind,
        "href": intent.href,
        "ics": intent.ics,
        "nativeUid": intent.native_uid,
        "nativeEtag": intent.native_etag,
        "expiresAt": utc_string(intent.expires_at),
    }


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


def booking_allowed(grant, proposed, previous: Resource | None):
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
    for interval in grant.busy:
        busy_start = utc_instant(interval["start"])
        busy_end = utc_instant(interval["end"])
        if any(lo < hi and lo < busy_end and hi > busy_start for lo, hi in additions):
            return False
    return True
