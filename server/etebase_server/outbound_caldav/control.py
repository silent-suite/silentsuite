import hmac
import logging
import secrets
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

from django.db import transaction
from django.db.models import Count, Sum
from django.utils import timezone

from etebase_server.django import models as native
from etebase_server.fastapi.routers.collection import CollectionItemOut, item_create, report_items_changed
from etebase_server.myauth.models import get_typed_user_model

from . import config
from .kinds import resource_kind
from .models import Grant, Intent, Resource
from .schema import BusyPublication, FullPublication, utc_instant, utc_string
from .service import (
    COMMITTED,
    PENDING,
    ShareError,
    bytes_and_etag,
    check_guard,
    composite_token,
    copy_work_id,
    current_token,
    digest,
    finish,
    fresh,
    grant_json,
    grant_sources,
    grant_tokens,
    intent_json,
    invalid,
    issue_secret,
    live_sources,
    lock_source_and_grant,
    merge_busy,
    missing,
    native_revision,
    password_verifier,
    purge_bookings,
    require_kinds,
    needs_kinds,
    source_specs,
    stale,
    supersede_work,
    uncopied,
)

User = get_typed_user_model()
CAPACITY = "capacity"
logger = logging.getLogger(__name__)


def sources(owner_id):
    values = list(live_sources(owner_id).order_by("uid").values_list("uid", flat=True)[: config.MAX_OBJECTS + 1])
    if len(values) > config.MAX_OBJECTS:
        raise ShareError(409, CAPACITY)
    return {"sourceUids": values}


def create(owner_id, request, *, kinds=False):
    password = issue_secret()
    salt = secrets.token_bytes(32)
    origin = config.enabled_origin()
    if origin is None:
        raise missing()
    extras = sorted(request.busySourceUids or [])
    if request.sources is not None:
        if not kinds or request.mode != "full" or request.sourceUid is not None or request.busySourceUids is not None:
            raise invalid()
        selected = [(entry.uid, entry.kind) for entry in request.sources]
    elif request.sourceUid is not None:
        selected = [(request.sourceUid, "events"), *((source_uid, "events") for source_uid in extras)]
    else:
        raise invalid()
    if request.accessLevel != "read_write" and (not kinds or request.mode == "scheduler"):
        raise invalid()
    source_uid, source_kind = selected[0]
    source_uids = [value for value, _ in selected]
    if extras and (
        request.mode != "scheduler"
        or len(extras) + 1 > config.MAX_SCHEDULER_SOURCES
    ) or len(set(source_uids)) != len(source_uids):
        raise invalid()
    with native.stoken_write_transaction():
        if not User.objects.select_for_update().filter(pk=owner_id, is_active=True).exists():
            raise missing()
        rows = {
            row.uid: row
            for row in live_sources(owner_id)
            .select_for_update(of=("self",))
            .filter(uid__in=source_uids)
            .order_by("pk")
        }
        if len(rows) != len(selected):
            raise missing()
        source = rows[source_uid]
        tokens = [(value, current_token(rows[value])) for value in source_uids]
        if not composite_token(tokens):
            raise missing()
        if Grant.objects.filter(owner_id=owner_id).count() >= config.MAX_GRANTS:
            raise ShareError(409, CAPACITY)
        grant = Grant.objects.create(
            owner_id=owner_id,
            source=source,
            busy_source_uids=extras,
            source_kind=source_kind,
            extra_sources=[{"uid": value, "kind": kind} for value, kind in selected[1:]] if not extras else [],
            access_level=request.accessLevel,
            mode=request.mode,
            label=request.label,
            zone=request.zone,
            username=issue_secret(),
            salt=salt,
            verifier=password_verifier(salt, password),
        )
        return {
            "grant": grant_json(grant, tokens, timezone.now(), kinds=kinds),
            "username": grant.username,
            "password": password,
            "davUrl": origin + config.DAV_BASE,
        }


def list_grants(owner_id, *, kinds=False):
    results = []
    grants = Grant.objects.filter(owner_id=owner_id).select_related("source").defer("busy").order_by("id")
    for grant in grants[: config.MAX_GRANTS]:
        if kinds or not needs_kinds(grant):
            results.append(grant_json(grant, grant_tokens(grant)[0], timezone.now(), kinds=kinds))
    return {"grants": results}


def stale_covering(grant, *, include_self=False):
    """Make the owner's fresh scheduler shares covering this grant's destination stale.

    Used when a copied booking's held row stops covering time that the owner's
    calendar still holds. Those shares serve all-busy until an owner app
    republishes from the calendar. Caller holds the stoken lock.
    """
    destination = grant.source.uid
    for other in covering_grants(grant, destination)[0 if include_self else 1 :]:
        if other.published_token:
            other.published_token = ""
            other.published_stokens = {}
            other.generation += 1
            supersede_work(other, timezone.now())
            other.save(update_fields=["published_token", "published_stokens", "generation"])


def revoke(owner_id, grant_id, *, kinds=False):
    # The stoken lock orders this after any copy commit that carries shares forward.
    with native.stoken_write_transaction():
        _, grant = lock_source_and_grant(grant_id, owner_id=owner_id)
        require_kinds(grant, kinds)
        if (
            grant.mode == "scheduler"
            and Resource.objects.filter(
                grant=grant, native_uid__isnull=False, booking_end__gt=timezone.now()
            ).exists()
        ):
            # Its copied bookings stay in the calendar but their held rows go with
            # the grant, so covering shares must not keep serving that time free.
            stale_covering(grant)
        grant.delete()


def pending(grant, token, now):
    return Intent.objects.filter(
        grant=grant,
        status=PENDING,
        expires_at__gt=now,
        generation=grant.generation,
        source_token=token,
    )


def state(owner_id, grant_id, *, kinds=False):
    with transaction.atomic():
        grant = Grant.objects.select_for_update().filter(pk=grant_id, owner_id=owner_id).first()
        if grant is None:
            raise missing()
        require_kinds(grant, kinds)
        now = timezone.now()
        purge_bookings(grant, now)
        tokens, token = grant_tokens(grant)
        full = []
        if grant.mode == "full":
            specs = source_specs(grant)
            for index, href, native_uid, native_etag in Resource.objects.filter(grant=grant).order_by(
                "source_index", "href"
            ).values_list("source_index", "href", "native_uid", "native_etag"):
                binding = {"href": href, "nativeUid": native_uid, "nativeEtag": native_etag}
                if kinds:
                    binding["sourceUid"], binding["sourceKind"] = specs[index]
                full.append(binding)
        work = []
        if grant.mode == "scheduler":
            # Copy work is derived from booking state and stays until copied,
            # whether or not the share is currently fresh.
            work = copy_work(grant)
        elif fresh(grant, token, now):
            specs = source_specs(grant)
            work = [
                intent_json(intent, specs[intent.source_index] if kinds else None)
                for intent in pending(grant, token, now).order_by("expires_at", "pk")
            ]
        retired = Intent.objects.filter(grant=grant, retain_until__lte=now)
        if retired.exists():
            retired.delete()
        expired = Intent.objects.filter(grant=grant, status=PENDING, expires_at__lte=now)
        if expired.exists():
            finish(expired, 503, now)
        return {
            "grant": grant_json(grant, tokens, now, kinds=kinds),
            "full": full,
            "busy": grant.busy if grant.mode == "scheduler" else [],
            "work": work,
        }


def copy_work(grant):
    work = []
    for resource in uncopied(grant).order_by("booking_start", "pk")[: config.MAX_PENDING_PER_GRANT]:
        kind = "delete" if resource.cancelled else "replace" if resource.native_uid else "create"
        work.append({
            "id": copy_work_id(resource),
            "kind": kind,
            "href": resource.href,
            "ics": None if kind == "delete" else resource.ics,
            "nativeUid": resource.native_uid,
            "nativeEtag": resource.native_etag,
            "version": resource.version,
        })
    return work


def find_copy(grant, work_id):
    for resource in uncopied(grant).select_for_update():
        if copy_work_id(resource) == str(work_id):
            return resource
    return None


def prepare_full(request, specs):
    if len(request.full) + len(request.skipped) > config.MAX_OBJECTS:
        raise ShareError(413, "share_too_large")
    destinations = {source_uid: index for index, (source_uid, _) in enumerate(specs)}
    entries = [{} for _ in specs]
    skipped = [{} for _ in specs]
    uids = set()
    hrefs = set()
    size = 0
    for incoming in request.full:
        legacy = incoming.sourceUid is None and len(specs) == 1 and specs[0][1] == "events"
        index = 0 if legacy else destinations.get(incoming.sourceUid)
        if index is None or (incoming.ics is not None) != legacy:
            raise invalid()
        kind = resource_kind(specs[index][1])
        body = incoming.ics if legacy else incoming.content
        if len(body.encode("utf-8")) > kind.max_bytes:
            raise ShareError(413, "item_too_large")
        if not kind.valid_name(incoming.href):
            raise ShareError(400, "invalid_item")
        uid = kind.uid(incoming.href, body, native_source=True)
        if (
            not uid
            or len(uid) > 1024
            or "\x00" in uid
            or (index, uid) in uids
            or (index, incoming.href) in hrefs
            or incoming.nativeUid in entries[index]
        ):
            raise ShareError(400, "invalid_item")
        served = kind.served(body)
        served_size = len(served.encode("utf-8"))
        size += served_size
        if served_size > kind.max_bytes:
            raise ShareError(413, "item_too_large")
        if size > config.MAX_BODY:
            raise ShareError(413, "share_too_large")
        uids.add((index, uid))
        hrefs.add((index, incoming.href))
        entries[index][incoming.nativeUid] = (incoming, uid, body, served)
    for binding in request.skipped:
        index = destinations.get(binding.sourceUid)
        if (
            index is None
            or specs[index][1] != "notes"
            or binding.nativeUid in entries[index]
            or binding.nativeUid in skipped[index]
        ):
            raise invalid()
        skipped[index][binding.nativeUid] = binding.nativeEtag
    return entries, skipped


def prepare_busy(request):
    start, end = utc_instant(request.coverageStart), utc_instant(request.coverageEnd)
    now = timezone.now()
    # Calendar day -1 to +365 in the share's zone, with slack for zone offsets.
    current = now - timedelta(days=3) <= start <= now and now + timedelta(days=363) <= end <= now + timedelta(days=367)
    # The previous 30/180-day window, still accepted from older owner apps for one release.
    legacy = (
        now - timedelta(days=32) <= start <= now - timedelta(days=28)
        and now + timedelta(days=178) <= end <= now + timedelta(days=182)
        and end - start <= timedelta(days=212)
    )
    if not current and not legacy:
        raise invalid()
    busy = []
    seen = set()
    previous_end = None
    for interval in request.busy:
        lo, hi = utc_instant(interval.start), utc_instant(interval.end)
        if (
            interval.id in seen
            or not start <= lo < hi <= end
            or (previous_end is not None and lo <= previous_end)
        ):
            raise invalid()
        seen.add(interval.id)
        previous_end = hi
        busy.append({"id": interval.id, "start": utc_string(lo), "end": utc_string(hi)})
    return start, end, busy


def replace_full(source, grant, index, entries, skipped, now):
    revisions = native.CollectionItemRevision.objects.filter(
        item__collection=source, current=True, deleted=False
    ).exclude(item_id=source.main_item_id)
    current = dict(revisions.values_list("item__uid", "uid")[: config.MAX_OBJECTS + 1])
    if len(current) > config.MAX_OBJECTS:
        raise ShareError(409, CAPACITY)
    if current != ({native_uid: row[0].nativeEtag for native_uid, row in entries.items()} | skipped):
        raise stale()

    resources = Resource.objects.filter(grant=grant, source_index=index)
    existing = {resource.native_uid: resource for resource in resources.defer("ics")}
    old_hrefs = {resource.href: native_uid for native_uid, resource in existing.items()}
    protected = set(
        Intent.objects.filter(grant=grant, source_index=index, status__in=COMMITTED, retain_until__gt=now)
        .values_list("href_digest", flat=True)
    )
    replacements = []
    for native_uid, (incoming, uid, body, served) in entries.items():
        previous = existing.get(native_uid)
        if previous:
            if incoming.href != previous.href:
                raise stale()
            resource_id = previous.pk
        else:
            if incoming.href in old_hrefs or digest(incoming.href) in protected:
                raise stale()
            resource_id = uuid4()
        size, etag = bytes_and_etag(resource_id, incoming.nativeEtag, served)
        replacements.append(
            Resource(
                id=resource_id,
                grant=grant,
                source_index=index,
                uid=uid,
                href=incoming.href,
                native_uid=native_uid,
                native_etag=incoming.nativeEtag,
                ics=body,
                size=size,
                etag=etag,
            )
        )
    resources.delete()
    Resource.objects.bulk_create(replacements, batch_size=100)


def publish(owner_id, grant_id, request, *, kinds=False):
    candidate = Grant.objects.filter(pk=grant_id, owner_id=owner_id).select_related("source").first()
    if candidate is None:
        raise missing()
    require_kinds(candidate, kinds)
    if candidate.mode == "full" and isinstance(request, FullPublication):
        if not kinds and (request.skipped or any(entry.sourceUid is not None for entry in request.full)):
            raise invalid()
        try:
            entries, skipped = prepare_full(request, source_specs(candidate))
        except ShareError as error:
            if error.code in ("invalid_item", "item_too_large", "share_too_large"):
                unavailable(owner_id, grant_id, request, kinds=kinds, reason=error.code)
                if not kinds:
                    raise ShareError(error.status, CAPACITY if error.status == 413 else "invalid_request") from None
            raise
    elif candidate.mode == "scheduler" and isinstance(request, BusyPublication):
        prepared = prepare_busy(request)
    else:
        raise invalid()
    with native.stoken_write_transaction():
        _, grant = lock_source_and_grant(grant_id, owner_id=owner_id)
        sources = grant_sources(grant)
        tokens = [(source_uid, current_token(source)) for source_uid, source in sources]
        token = composite_token(tokens)
        check_guard(grant, token, request)
        now = timezone.now()
        if pending(grant, token, now).exists():
            raise ShareError(409, "work_pending")
        if grant.mode == "full":
            for index, (_, source) in enumerate(sources):
                replace_full(source, grant, index, entries[index], skipped[index], now)
        else:
            grant.coverage_start, grant.coverage_end, grant.busy = prepared
        supersede_work(grant, now)
        grant.generation += 1
        grant.published_token = token
        grant.published_stokens = dict(tokens) if grant.mode == "scheduler" else {}
        grant.published_at = now
        grant.valid_until = now + config.LEASE
        grant.conflicted = False
        grant.publish_failure = ""
        grant.save(update_fields=[
            "coverage_start", "coverage_end", "busy", "generation", "published_token", "published_stokens",
            "published_at", "valid_until", "conflicted", "publish_failure",
        ])
        return {"grant": grant_json(grant, tokens, now, kinds=kinds)}


def unavailable(owner_id, grant_id, request, *, kinds=False, reason=None):
    with native.stoken_write_transaction():
        _, grant = lock_source_and_grant(grant_id, owner_id=owner_id)
        require_kinds(grant, kinds)
        if reason is None:
            reason = getattr(request, "reason", None)
            if reason is not None and (not kinds or grant.mode != "full"):
                raise invalid()
        tokens, token = grant_tokens(grant)
        check_guard(grant, token, request)
        now = timezone.now()
        if pending(grant, token, now).exists():
            raise ShareError(409, "work_pending")
        if grant.mode == "scheduler" and grant.published_token:
            # Scheduler freshness has no lease; clearing the token is what makes it stale.
            grant.published_token = ""
            grant.published_stokens = {}
            grant.generation += 1
            supersede_work(grant, now)
            grant.save(update_fields=["published_token", "published_stokens", "generation"])
        elif grant.mode == "full" and grant.valid_until is not None:
            grant.valid_until = None
            grant.generation += 1
            supersede_work(grant, now)
            grant.save(update_fields=["valid_until", "generation"])
        if reason is not None and grant.publish_failure != reason:
            grant.publish_failure = reason
            grant.save(update_fields=["publish_failure"])
        return {"grant": grant_json(grant, tokens, now, kinds=kinds)}


def check_work_source(grant, intent, request, kinds):
    source_uid, _ = source_specs(grant)[intent.source_index]
    if request.sourceUid is None and not needs_kinds(grant):
        return
    if not kinds or request.sourceUid != source_uid:
        raise invalid()


def reject(owner_id, grant_id, intent_id, request, *, kinds=False):
    with native.stoken_write_transaction():
        _, grant = lock_source_and_grant(grant_id, owner_id=owner_id)
        require_kinds(grant, kinds)
        if grant.mode == "scheduler":
            if request.sourceUid is not None:
                raise invalid()
            return reject_copy(grant, intent_id, request)
        query = Intent.objects.filter(pk=intent_id, grant=grant)
        intent = query.only("source_index").first()
        if intent is None:
            raise missing()
        check_work_source(grant, intent, request, kinds)
        now = timezone.now()
        if grant.generation != request.generation:
            raise stale()
        status = {"conflict": 409, "unsupported": 422, "unavailable": 503}[request.reason]
        if not finish(query.filter(generation=request.generation, expires_at__gt=now), status, now):
            raise stale()
        grant.conflicted = True
        grant.save(update_fields=["conflicted"])
    return {"rejected": True}


def reject_copy(grant, work_id, request):
    if grant.generation != request.generation:
        raise stale()
    resource = find_copy(grant, work_id)
    if resource is None:
        raise stale()
    if request.reason == "conflict":
        # The owner edited or deleted the copy, or its iCal UID clashes: stop copying.
        resource.detached = True
        resource.save(update_fields=["detached"])
        grant.conflicted = True
        grant.save(update_fields=["conflicted"])
        if resource.native_uid:
            # The held row now carries the refused new time, while the calendar
            # keeps the copied time: republish every covering share from it.
            stale_covering(grant, include_self=True)
    return {"rejected": True}


def check_commit_target(source, intent, resource, item):
    if item.uid == source.uid or item.content.deleted != (intent.kind == "delete"):
        raise invalid()
    if intent.kind == "create":
        if resource is not None or item.etag is not None:
            raise stale()
        if native.CollectionItem.objects.filter(collection=source, uid=item.uid).exists():
            raise stale()
        return
    if item.uid != intent.native_uid or item.etag != intent.native_etag:
        raise invalid()
    if resource is None or resource.pk != intent.resource_id or resource.native_etag != intent.native_etag:
        raise stale()
    expected = native_revision(source, item.uid)
    if expected is None or expected.deleted or expected.uid != item.etag:
        raise stale()
    if item.content.uid == expected.uid or item.version != expected.item.version:
        raise invalid()
    if item.encryptionKey != expected.item.encryptionKey:
        raise invalid()


def check_replacement(resources, resource, intent):
    size = len(intent.ics.encode("utf-8"))
    others = resources.exclude(pk=resource.pk) if resource else resources
    if others.filter(source_index=intent.source_index, uid=intent.uid).exists():
        raise stale()
    usage = others.aggregate(count=Count("pk"), size=Sum("size"))
    if usage["count"] >= config.MAX_OBJECTS or (usage["size"] or 0) + size > config.MAX_BODY:
        raise ShareError(409, CAPACITY)


def commit(owner_id, grant_id, intent_id, request, *, kinds=False):
    item = request.item.decoded()
    # Keep commit receipts made by older publishers replayable.
    fingerprint = digest(request.model_dump(exclude={"sourceUid"} if request.sourceUid is None else None))
    notification = None
    with native.stoken_write_transaction():
        source, grant = lock_source_and_grant(grant_id, owner_id=owner_id)
        require_kinds(grant, kinds)
        if grant.mode == "scheduler":
            if request.sourceUid is not None:
                raise invalid()
            return commit_copy(source, grant, intent_id, request, item, fingerprint)
        if grant.access_level == "read_only":
            raise ShareError(403, "forbidden")
        query = Intent.objects.select_for_update().filter(pk=intent_id, grant=grant)
        intent = query.first()
        if intent is None:
            raise missing()
        check_work_source(grant, intent, request, kinds)
        sources = grant_sources(grant)
        _, source = sources[intent.source_index]
        if source is None:
            raise missing()
        now = timezone.now()
        if intent.status in COMMITTED and intent.retain_until > now:
            if hmac.compare_digest(intent.commit_fingerprint, fingerprint):
                return {"committed": True}, None
            raise stale()
        token = composite_token([(source_uid, current_token(row)) for source_uid, row in sources])
        check_guard(grant, token, request)
        if (
            intent.status != PENDING
            or intent.expires_at <= now
            or intent.generation != request.generation
            or intent.source_token != token
            or not fresh(grant, token, now)
        ):
            raise stale()
        resources = Resource.objects.select_for_update().filter(grant=grant)
        resource = resources.filter(source_index=intent.source_index, href=intent.href).first()
        check_commit_target(source, intent, resource, item)
        if intent.kind != "delete":
            check_replacement(resources, resource, intent)

        item_create(item, source, validate_etag=True)
        changed = native_revision(source, item.uid)
        if changed is None or changed.uid != item.content.uid:
            raise stale()
        etag = ""
        if intent.kind == "delete":
            resource_id = resource.pk
            resource.delete()
            status = 204
        else:
            if resource is None:
                resource = Resource(id=uuid4(), grant=grant, source_index=intent.source_index, href=intent.href)
            resource_id = resource.pk
            resource.uid = intent.uid
            resource.native_uid = item.uid
            resource.native_etag = changed.uid
            resource.ics = intent.ics
            resource.size, etag = bytes_and_etag(resource_id, changed.uid, intent.ics)
            resource.etag = etag
            resource.save()
            status = 201 if intent.kind == "create" else 204

        now = timezone.now()
        if grant.valid_until <= now or not finish(
            query.filter(expires_at__gt=now),
            status,
            now,
            native_uid=item.uid,
            result_revision=changed.uid,
            result_etag=etag,
            resource_id=resource_id,
            commit_fingerprint=fingerprint,
        ):
            raise stale()
        supersede_work(grant, now)
        grant.generation += 1
        grant.valid_until = None
        grant.conflicted = False
        grant.save(update_fields=["generation", "valid_until", "conflicted"])
        # The Redis formatter validates outgoing item models. A write
        # model carries the request's base etag and has a different type.
        outgoing = CollectionItemOut.model_validate(item.model_dump(exclude={"etag"}))
        notification = (source.uid, changed.stoken.uid, [outgoing])
    return {"committed": True}, notification


async def notify(notification):
    try:
        await report_items_changed(*notification)
    except Exception:
        # The committed cursor is discoverable by native polling. Never
        # report the encrypted payload or turn a committed write into an error.
        logger.warning("outbound CalDAV native notification failed")


def covering_grants(grant, destination_uid):
    """The owner's scheduler grants whose calendars include the destination, locked in key order."""
    others = (
        Grant.objects.select_for_update()
        .filter(owner_id=grant.owner_id, mode="scheduler")
        .exclude(pk=grant.pk)
        .order_by("pk")
    )
    return [grant] + [
        other for other in others if destination_uid == other.source.uid or destination_uid in other.busy_source_uids
    ]


def commit_copy(source, grant, work_id, request, item, fingerprint):
    """Copy a server-held booking into the encrypted destination. Caller holds the stoken lock."""
    if source is None:
        raise missing()
    now = timezone.now()
    receipt = Intent.objects.filter(pk=work_id, grant=grant, status__in=COMMITTED, retain_until__gt=now).first()
    if receipt is not None:
        if hmac.compare_digest(receipt.commit_fingerprint, fingerprint):
            return {"committed": True}, None
        raise stale()
    tokens, token = grant_tokens(grant)
    check_guard(grant, token, request)
    resource = find_copy(grant, work_id)
    if resource is None:
        raise stale()
    kind = "delete" if resource.cancelled else "replace" if resource.native_uid else "create"
    target = SimpleNamespace(
        kind=kind, native_uid=resource.native_uid, native_etag=resource.native_etag, resource_id=resource.pk
    )
    check_commit_target(source, target, None if kind == "create" else resource, item)
    covering = [(other, fresh(other, grant_tokens(other)[1], now)) for other in covering_grants(grant, source.uid)]

    item_create(item, source, validate_etag=True)
    changed = native_revision(source, item.uid)
    if changed is None or changed.uid != item.content.uid:
        raise stale()
    resource_id = resource.pk
    if kind == "delete":
        resource.delete()
        status = 204
    else:
        resource.native_uid = item.uid
        resource.native_etag = changed.uid
        resource.copied_version = resource.version
        resource.save(update_fields=["native_uid", "native_etag", "copied_version"])
        status = 201 if kind == "create" else 204
    now = timezone.now()
    Intent.objects.create(
        id=work_id,
        grant=grant,
        kind=kind,
        generation=grant.generation,
        source_token=token,
        href_digest="",
        fingerprint="",
        status=status,
        resource_id=resource_id,
        native_uid=item.uid,
        result_revision=changed.uid,
        commit_fingerprint=fingerprint,
        expires_at=now,
        finished_at=now,
        retain_until=now + config.REPLAY_WINDOW,
    )
    # Carry every covering publication forward: the copied booking is in each
    # one's served busy time through its held row, so a recipient reschedule or
    # cancellation still moves Busy at once. Whatever removes a copied row while
    # the calendar keeps the event (revoke, a refused copy) makes these shares
    # stale instead (stale_covering). Stale shares stay stale.
    for other, was_fresh in covering:
        if was_fresh:
            other_tokens, other.published_token = grant_tokens(other)
            other.published_stokens = dict(other_tokens)
            other.save(update_fields=["published_token", "published_stokens"])
    grant.generation += 1
    grant.save(update_fields=["generation"])
    outgoing = CollectionItemOut.model_validate(item.model_dump(exclude={"etag"}))
    return {"committed": True}, (source.uid, changed.stoken.uid, [outgoing])


def busy_add(owner_id, grant_id, request, *, kinds=False):
    added = sorted((utc_instant(span.start), utc_instant(span.end)) for span in request.intervals)
    if any(start >= end for start, end in added):
        raise invalid()
    claimed = {(change.sourceUid, change.nativeUid) for change in request.changed}
    with native.stoken_write_transaction():
        _, grant = lock_source_and_grant(grant_id, owner_id=owner_id)
        require_kinds(grant, kinds)
        if grant.mode != "scheduler":
            raise invalid()
        sources = grant_sources(grant)
        tokens = [(source_uid, current_token(source)) for source_uid, source in sources]
        token = composite_token(tokens)
        check_guard(grant, token, request)
        published = grant.published_stokens
        if not grant.published_token or set(published) != {source_uid for source_uid, _ in sources}:
            raise stale()
        if any(source_uid not in published for source_uid, _ in claimed):
            raise invalid()
        for source_uid, source in sources:
            since = native.Stoken.objects.filter(uid=published[source_uid]).values_list("id", flat=True).first()
            if since is None:
                raise stale()
            # Only item changes count; the calendar's own root item and its
            # membership never carry events.
            changed = (
                native.CollectionItemRevision.objects.filter(item__collection=source, current=True, stoken_id__gt=since)
                .exclude(item_id=source.main_item_id)
                .values_list("item__uid", flat=True)
            )
            if any((source_uid, item_uid) not in claimed for item_uid in changed[: config.MAX_BUSY_ADD_CHANGED + 1]):
                raise stale()
        # Time outside the coverage window is already served as busy, so clipping
        # loses nothing. Owner apps send the true intervals of the events they wrote.
        added = [
            (max(start, grant.coverage_start), min(end, grant.coverage_end))
            for start, end in added
            if start < grant.coverage_end and end > grant.coverage_start
        ]
        now = timezone.now()
        # Add-only: a wrong or partial request can over-report busy time, never free it.
        busy = merge_busy(grant, grant.busy, added, now)
        if len(busy) > config.MAX_BUSY_INTERVALS:
            raise ShareError(409, CAPACITY)
        grant.busy = busy
        grant.published_token = token
        grant.published_stokens = dict(tokens)
        grant.generation += 1
        grant.save(update_fields=["busy", "published_token", "published_stokens", "generation"])
        return {"grant": grant_json(grant, tokens, now, kinds=kinds)}
