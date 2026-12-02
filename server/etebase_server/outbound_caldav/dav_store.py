"""Database adapter for the DAV routes. A result never contains native data."""

import hmac
import json
from datetime import datetime

from django.db import DatabaseError, transaction
from django.db.models import Count, Sum
from django.utils import timezone

from . import config
from .models import Grant, Intent, Resource
from .schema import utc_string
from .service import (
    COMMITTED,
    PENDING,
    ShareError,
    booking_allowed,
    clean_database,
    current_token,
    digest,
    finish,
    fresh,
    live_sources,
    lock_source_and_grant,
    native_revision,
    password_verifier,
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
    with transaction.atomic():
        grant = Grant.objects.select_for_update().filter(pk=grant_uuid(grantId)).first()
        if grant is None:
            return None
        source = live_sources(grant.owner_id).filter(pk=grant.source_id).first()
        if source is None:
            return None
        token = current_token(source)
        is_fresh = fresh(grant, token, timezone.now())
        resources = []
        if grant.mode == "scheduler" or is_fresh:
            resources = list(Resource.objects.filter(grant=grant).order_by("href").values("href", "uid", "ics", "etag"))
        return {
            "mode": grant.mode,
            "fresh": is_fresh,
            "zone": grant.zone,
            "coverageStart": utc_string(grant.coverage_start) if grant.coverage_start else None,
            "coverageEnd": utc_string(grant.coverage_end) if grant.coverage_end else None,
            "fallbackId": str(grant.fallback_id),
            "busy": grant.busy if grant.mode == "scheduler" and is_fresh else [],
            "resources": resources,
        }


def outcome(intent):
    response = {"status": intent.status}
    if intent.status == PENDING:
        response["intentId"] = str(intent.pk)
    if intent.result_etag:
        response["etag"] = intent.result_etag
    return response


def replay(history, fingerprint, source, resource, now):
    matches = history.filter(status__in=COMMITTED, retain_until__gt=now)
    receipt = matches.filter(fingerprint=fingerprint).order_by("-finished_at", "-pk").first()
    if receipt is None:
        return None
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


def _stage(grant_id, collection, href, method, event_uid, ics, if_match, if_none_match, deadline):
    from .dav import valid_resource_name
    from .dav_ical import booking_interval, validate_calendar

    if not config.enabled_origin():
        return {"status": 404}
    deadline = min(deadline, timezone.now() + config.WAIT) if deadline else timezone.now() + config.WAIT
    if collection not in ("full", "bookings") or not valid_resource_name(href):
        return {"status": 404}
    if collection == "bookings" and href.lower().startswith("busy-"):
        return {"status": 403}
    if method == "PUT":
        if not ics or len(ics.encode("utf-8")) > config.MAX_OBJECT:
            return {"status": 413 if ics else 400}
        if not event_uid or "\x00" in ics or event_uid != validate_calendar(ics, booking=collection == "bookings"):
            return {"status": 422}
        if len(event_uid) > 1024 or "\x00" in event_uid:
            return {"status": 422}
        if collection == "bookings" and event_uid.lower().startswith("busy-"):
            return {"status": 403}
    elif method == "DELETE":
        if event_uid is not None or ics is not None:
            return {"status": 400}
    else:
        return {"status": 405}
    if if_none_match not in (None, "*") or (if_match is not None and if_none_match is not None):
        return {"status": 400}

    href_digest = digest(href)
    fingerprint = digest(str(grant_id), method, href, event_uid, ics, if_match, if_none_match)
    size = len(json.dumps(ics, ensure_ascii=False).encode("utf-8")) if ics else 0
    with stage_transaction():
        source, grant = lock_source_and_grant(grant_id)
        if not source or collection != ("full" if grant.mode == "full" else "bookings"):
            return {"status": 404}
        now = timezone.now()
        if deadline <= now:
            return {"status": 503}
        resources = Resource.objects.filter(grant=grant)
        resource = resources.filter(href=href).defer("ics").first()
        intents = Intent.objects.filter(grant=grant)
        history = intents.filter(href_digest=href_digest)
        previous = replay(history, fingerprint, source, resource, now)
        if previous is not None:
            return previous
        token = current_token(source)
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
            if method == "PUT" and event_uid != resource.uid:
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
            if resources.filter(uid=event_uid).exists():
                return {"status": 409}
            # A different new create must use a new name while a deletion
            # receipt is retained, preventing an old create from resurfacing.
            if history.filter(kind="delete", status=204, retain_until__gt=now).exists():
                return {"status": 412}
            kind = "create"
        if collection == "bookings" and method == "PUT":
            interval = booking_interval(ics, grant.zone)
            if interval is None:
                return {"status": 422}
            if not booking_allowed(grant, interval, resource):
                return {"status": 409}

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
            kind=kind,
            generation=grant.generation,
            source_token=token,
            href=href,
            href_digest=href_digest,
            fingerprint=fingerprint,
            uid=event_uid or "",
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
