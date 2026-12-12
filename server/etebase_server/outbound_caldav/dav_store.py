"""Database adapter for the DAV routes. A result never contains native data."""

import hmac
import json
from datetime import datetime

from django.db import DatabaseError, transaction
from django.db.models import Count, F, Sum
from django.utils import timezone

from . import config
from .kinds import KINDS, collection_name
from .models import Grant, Intent, Resource
from .schema import utc_instant, utc_string
from .service import (
    COMMITTED,
    PENDING,
    ShareError,
    booking_allowed,
    booking_etag,
    clean_database,
    copy_changes,
    digest,
    finish,
    fresh,
    grant_sources,
    grant_tokens,
    held_bookings,
    live_sources,
    lock_source_and_grant,
    merge_busy,
    native_revision,
    password_verifier,
    purge_bookings,
    served_busy,
    source_specs,
    stage_transaction,
    uid as grant_uuid,
)


@clean_database
def authenticate(username, password):
    if not config.enabled_origin() or not isinstance(username, str) or not isinstance(password, str):
        return None
    if len(username) != 43 or len(password) != 43 or not username.isascii() or not password.isascii():
        return None
    grant = Grant.objects.filter(username=username).only("salt", "verifier", "owner_id", "source_id").first()
    # Do the same digest and comparison even for a missing principal.
    salt = bytes(grant.salt) if grant else bytes(32)
    verifier = bytes(grant.verifier) if grant else bytes(32)
    if not hmac.compare_digest(password_verifier(salt, password), verifier) or grant is None:
        return None
    if live_sources(grant.owner_id).filter(pk=grant.source_id).exists():
        return str(grant.pk)
    return None


@clean_database
def snapshot(grantId):
    if not config.enabled_origin():
        return None
    grant_id = grant_uuid(grantId)
    grant = Grant.objects.select_related("source").filter(pk=grant_id).first()
    if grant is None:
        return None
    if grant.mode == "full":
        return full_snapshot(grant)

    with transaction.atomic():
        grant = Grant.objects.select_for_update().filter(pk=grant_id).first()
        if grant is None:
            return None
        source = live_sources(grant.owner_id).filter(pk=grant.source_id).first()
        if source is None:
            return None
        now = timezone.now()
        purge_bookings(grant, now)
        tokens, token = grant_tokens(grant)
        is_fresh = fresh(grant, token, now)
        resources = list(
            Resource.objects.filter(grant=grant, cancelled=False).order_by("href").values("href", "uid", "ics", "etag")
        )
        # Published busy time plus booked slots from any of the owner's shares.
        busy = served_busy(grant, [source_uid for source_uid, _ in tokens], now) if is_fresh else []
        return {
            "mode": grant.mode,
            "fresh": is_fresh,
            "zone": grant.zone,
            "coverageStart": utc_string(grant.coverage_start) if grant.coverage_start else None,
            "coverageEnd": utc_string(grant.coverage_end) if grant.coverage_end else None,
            "fallbackId": str(grant.fallback_id),
            "busy": busy,
            "resources": resources,
        }


def full_snapshot(grant):
    _, token = grant_tokens(grant)
    is_fresh = fresh(grant, token, timezone.now())
    groups = {}
    if is_fresh:
        rows = list(
            Resource.objects.filter(grant=grant).order_by("source_index", "href")
            .values("source_index", "href", "uid", "ics", "etag")
        )
        # A concurrent publication, intent commit or native edit can race the
        # unlocked read. Recheck both guards after materializing the bytes.
        _, token = grant_tokens(grant)
        current = Grant.objects.filter(pk=grant.pk, generation=grant.generation).exists()
        is_fresh = current and fresh(grant, token, timezone.now())
        if is_fresh:
            for row in rows:
                groups.setdefault(row.pop("source_index"), []).append(row)
    if not live_sources(grant.owner_id).filter(pk=grant.source_id).exists():
        return None
    return {
        "mode": grant.mode,
        "fresh": is_fresh,
        "zone": grant.zone,
        "kinds": [kind for _, kind in source_specs(grant)],
        "accessLevel": grant.access_level,
        "resourcesBySource": groups,
        "resources": groups.get(0, []),
    }


def outcome(intent):
    response = {"status": intent.status}
    if intent.status == PENDING:
        response["intentId"] = str(intent.pk)
    if intent.result_etag:
        response["etag"] = intent.result_etag
    return response


def replay(history, fingerprint, source, resource, now, scheduler=False):
    matches = history.filter(status__in=COMMITTED, retain_until__gt=now)
    receipt = matches.filter(fingerprint=fingerprint).order_by("-finished_at", "-pk").first()
    if receipt is None:
        return None
    if scheduler:
        # Scheduler receipts record the booking version they produced. Every
        # accepted write bumps it, so a version match means no later write
        # happened; no reliance on timestamps that can tie.
        if receipt.kind == "delete":
            same_result = resource is None or (resource.pk == receipt.resource_id and resource.cancelled)
        else:
            same_result = (
                resource is not None
                and resource.pk == receipt.resource_id
                and str(resource.version) == receipt.result_revision
                and not resource.cancelled
                and not resource.detached
            )
        return outcome(receipt) if same_result else {"status": 412}
    latest = matches.order_by("-finished_at", "-pk").first()
    revision = native_revision(source, receipt.native_uid)
    if latest.pk != receipt.pk or revision is None or revision.uid != receipt.result_revision:
        return {"status": 412}
    if receipt.kind == "delete":
        same_result = resource is None and revision.deleted
    else:
        same_result = (
            resource is not None
            and resource.pk == receipt.resource_id
            and resource.native_etag == receipt.result_revision
            and not revision.deleted
        )
    return outcome(receipt) if same_result else {"status": 412}


def _stage_booking(
    grant, resources, resource, intents, history, method, href, event_uid, ics, if_match, if_none_match,
    fingerprint, now,
):
    """Decide a recipient booking write at once, with no owner app online. Caller holds the stage locks."""
    from .dav_ical import booking_interval

    tokens, token = grant_tokens(grant)
    is_fresh = fresh(grant, token, now)
    # A cancellation only frees time, so it is accepted while the share is stale.
    if not is_fresh and method != "DELETE":
        return {"status": 503}
    if resource:
        if if_none_match == "*":
            return {"status": 412}
        if resource.cancelled:
            # The name stays reserved until the cancellation reaches the owner's calendar.
            return {"status": 412 if if_match is not None or method == "PUT" else 404}
        if if_match is None:
            return {"status": 428}
        if if_match != resource.etag:
            return {"status": 412}
        if method == "PUT" and event_uid != resource.uid:
            return {"status": 409}
        if resource.detached or (
            resource.native_uid
            and copy_changes([(resource.pk, grant.source_id, resource.native_uid, resource.native_etag)])
        ):
            # The owner changed the copy in their calendar; the owner's version wins.
            Resource.objects.filter(pk=resource.pk).update(detached=True)
            grant.conflicted = True
            grant.save(update_fields=["conflicted"])
            return {"status": 409}
        kind = "replace" if method == "PUT" else "delete"
    else:
        if if_match is not None:
            return {"status": 412}
        if method == "DELETE":
            return {"status": 404}
        if resources.filter(uid=event_uid).exists():
            return {"status": 409}
        # A different new create must use a new name while a deletion receipt
        # is retained, preventing an old create from resurfacing.
        if history.filter(kind="delete", status=204, retain_until__gt=now).exists():
            return {"status": 412}
        kind = "create"

    size = len(ics.encode("utf-8")) if ics else 0
    if method == "PUT":
        interval = booking_interval(ics, grant.zone)
        if interval is None:
            return {"status": 422}
        # The served union, minus this booking's own current interval.
        held = held_bookings(grant.owner_id, [uid for uid, _ in tokens], now, exclude=resource and resource.pk)
        occupied = merge_busy(grant, grant.busy, held, now)
        spans = [(utc_instant(row["start"]), utc_instant(row["end"])) for row in occupied]
        if interval[1] <= now or not booking_allowed(grant, interval, resource, spans):
            return {"status": 409}
        waiting = Resource.objects.filter(grant=grant).exclude(version=F("copied_version"))
        if resource:
            waiting = waiting.exclude(pk=resource.pk)
        usage = waiting.aggregate(count=Count("pk"), size=Sum("size"))
        if (
            usage["count"] >= config.MAX_UNCOPIED_PER_GRANT
            or (usage["size"] or 0) + size > config.MAX_UNCOPIED_BYTES_PER_GRANT
            or (resource is None and resources.count() >= config.MAX_OBJECTS)
        ):
            return {"status": 503}
    if intents.filter(retain_until__gt=now).count() >= config.MAX_RECEIPTS_PER_GRANT:
        return {"status": 503}
    intents.filter(retain_until__lte=now).delete()

    etag = ""
    if kind == "delete":
        resource_id = resource.pk
        version = resource.version + 1
        if resource.native_uid is None:
            Resource.objects.filter(pk=resource.pk).delete()
        else:
            Resource.objects.filter(pk=resource.pk).update(cancelled=True, version=version)
        status = 204
    else:
        if resource is None:
            resource = Resource(grant=grant, href=href, version=1, copied_version=0)
        else:
            resource = Resource.objects.get(pk=resource.pk)
            resource.version += 1
        resource_id = resource.pk
        version = resource.version
        resource.uid = event_uid
        resource.ics = ics
        resource.booking_start, resource.booking_end = interval
        resource.size, etag = booking_etag(resource.pk, resource.version, ics)
        resource.etag = etag
        resource.save()
        status = 201 if kind == "create" else 204
    # A finished receipt: an exact retry replays this result and an older retry gets 412.
    Intent.objects.create(
        grant=grant,
        kind=kind,
        generation=grant.generation,
        source_token=token or "",
        href_digest=digest(href),
        fingerprint=fingerprint,
        status=status,
        resource_id=resource_id,
        result_etag=etag,
        result_revision=str(version),
        expires_at=now,
        finished_at=now,
        retain_until=now + config.REPLAY_WINDOW,
    )
    return {"status": status, "etag": etag} if etag else {"status": status}


def _stage(grant_id, collection, href, method, object_uid, ics, if_match, if_none_match, deadline):
    if not config.enabled_origin():
        return {"status": 404}
    deadline = min(deadline, timezone.now() + config.WAIT) if deadline else timezone.now() + config.WAIT
    representation = KINDS.get("events" if collection in ("full", "bookings") else collection.partition("-")[0])
    if not representation or not representation.valid_name(href):
        return {"status": 404}
    if collection == "bookings" and href.lower().startswith("busy-"):
        return {"status": 403}
    if method == "PUT":
        if ics is None:
            return {"status": 400}
        if len(ics.encode("utf-8")) > representation.max_bytes:
            return {"status": 413}
        if not object_uid or object_uid != representation.uid(href, ics, booking=collection == "bookings"):
            return {"status": 422}
        if len(object_uid) > 1024 or "\x00" in object_uid:
            return {"status": 422}
        if collection == "bookings" and object_uid.lower().startswith("busy-"):
            return {"status": 403}
    elif method == "DELETE":
        if object_uid is not None or ics is not None:
            return {"status": 400}
    else:
        return {"status": 405}
    if if_none_match not in (None, "*") or (if_match is not None and if_none_match is not None):
        return {"status": 400}

    href_digest = digest(href)
    fingerprint = digest(str(grant_id), method, href, object_uid, ics, if_match, if_none_match)
    size = len(json.dumps(ics, ensure_ascii=False).encode("utf-8")) if ics is not None else 0
    with stage_transaction():
        source, grant = lock_source_and_grant(grant_id)
        if not source:
            return {"status": 404}
        if grant.access_level == "read_only":
            return {"status": 403}
        index = 0
        if grant.mode == "scheduler":
            if collection != "bookings":
                return {"status": 404}
        else:
            specs = source_specs(grant)
            indexes = {collection_name(kind, pos, len(specs)): pos for pos, (_, kind) in enumerate(specs)}
            index = indexes.get(collection)
            if index is None:
                return {"status": 404}
            sources = grant_sources(grant)
            source = sources[index][1]
            if source is None:
                return {"status": 404}
        now = timezone.now()
        if deadline <= now:
            return {"status": 503}
        resources = Resource.objects.filter(grant=grant, source_index=index)
        resource = resources.filter(href=href).defer("ics").first()
        intents = Intent.objects.filter(grant=grant)
        history = intents.filter(source_index=index, href_digest=href_digest)
        if grant.mode == "scheduler":
            purge_bookings(grant, now)
            resource = resources.filter(href=href).defer("ics").first()
            previous = replay(history, fingerprint, source, resource, now, scheduler=True)
            if previous is not None:
                return previous
            return _stage_booking(
                grant, resources, resource, intents, history, method, href, object_uid, ics, if_match, if_none_match,
                fingerprint, now,
            )
        previous = replay(history, fingerprint, source, resource, now)
        if previous is not None:
            return previous
        _, token = grant_tokens(grant)
        if not fresh(grant, token, now):
            return {"status": 503}
        existing = history.filter(status=PENDING).first()
        if existing:
            if existing.expires_at <= now or existing.generation != grant.generation or existing.source_token != token:
                finish(history.filter(pk=existing.pk), 503, now)
            else:
                return outcome(existing) if existing.fingerprint == fingerprint else {"status": 409}

        if resource:
            if if_none_match == "*":
                return {"status": 412}
            if if_match is None:
                return {"status": 428}
            if if_match != resource.etag:
                return {"status": 412}
            if method == "PUT" and object_uid != resource.uid:
                return {"status": 409}
            revision = native_revision(source, resource.native_uid)
            if revision is None or revision.deleted or revision.uid != resource.native_etag:
                grant.conflicted = True
                grant.save(update_fields=["conflicted"])
                return {"status": 409}
            kind = "replace" if method == "PUT" else "delete"
        else:
            if if_match is not None:
                return {"status": 412}
            if method == "DELETE":
                return {"status": 404}
            if resources.filter(uid=object_uid).exists():
                return {"status": 409}
            # A different new create must use a new name while a deletion
            # receipt is retained, preventing an old create from resurfacing.
            if history.filter(kind="delete", status=204, retain_until__gt=now).exists():
                return {"status": 412}
            kind = "create"

        active = Intent.objects.filter(status=PENDING, expires_at__gt=now)
        local = active.filter(grant=grant).aggregate(count=Count("pk"), size=Sum("size"))
        if (
            active.count() >= config.MAX_PENDING
            or active.filter(grant__owner_id=grant.owner_id).count() >= config.MAX_PENDING_PER_OWNER
            or local["count"] >= config.MAX_PENDING_PER_GRANT
            or (local["size"] or 0) + size > config.MAX_PENDING_BYTES_PER_GRANT
            or intents.filter(retain_until__gt=now).count() >= config.MAX_RECEIPTS_PER_GRANT
        ):
            return {"status": 503}
        # Only prune our own grant under its lock. Foreign keys and per-grant
        # caps keep dormant rows bounded, and owner polling prunes them too.
        intents.filter(retain_until__lte=now).delete()
        if deadline <= timezone.now():
            return {"status": 503}
        intent = Intent.objects.create(
            grant=grant,
            source_index=index,
            kind=kind,
            generation=grant.generation,
            source_token=token,
            href=href,
            href_digest=href_digest,
            fingerprint=fingerprint,
            uid=object_uid or "",
            ics=ics,
            size=size,
            resource_id=resource.pk if resource else None,
            native_uid=resource.native_uid if resource else None,
            native_etag=resource.native_etag if resource else None,
            expires_at=deadline,
            retain_until=deadline + config.FAILED_WINDOW,
        )
        return outcome(intent)


@clean_database
def stage(grantId, collection, href, method, uid, ics, ifMatch, ifNoneMatch, *, deadline: datetime | None = None):
    try:
        return _stage(grant_uuid(grantId), collection, href, method, uid, ics, ifMatch, ifNoneMatch, deadline)
    except ShareError as error:
        return {"status": error.status}
    except DatabaseError:
        return {"status": 503}


def _scoped_intent(grant_id, intent_id):
    grant = Grant.objects.filter(pk=grant_id).only("owner_id", "source_id").first()
    if grant is None or not live_sources(grant.owner_id).filter(pk=grant.source_id).exists():
        return None
    return Intent.objects.filter(pk=intent_id, grant=grant).defer("ics", "uid", "href").first()


@clean_database
def result(grantId, intentId, expire=False):
    if not config.enabled_origin():
        return {"status": 404}
    try:
        grant_id, intent_id = grant_uuid(grantId), grant_uuid(intentId)
        intent = _scoped_intent(grant_id, intent_id)
        now = timezone.now()
        if intent is None or intent.retain_until <= now:
            return {"status": 404}
        if not expire or intent.status != PENDING or intent.expires_at > now:
            return outcome(intent)
        try:
            if finish(Intent.objects.filter(pk=intent_id, grant_id=grant_id, expires_at__lte=now), 503, now):
                return {"status": 503}
        except DatabaseError:
            # A commit may have been finishing when this CAS hit its lock
            # limit. Reconcile from a fresh read before returning any status.
            pass
        reconciled = _scoped_intent(grant_id, intent_id)
        return outcome(reconciled) if reconciled else {"status": 404}
    except ShareError as error:
        return {"status": error.status}
    except DatabaseError:
        return {"status": 503}
