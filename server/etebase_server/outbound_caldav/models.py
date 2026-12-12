import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q


class Grant(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    source = models.ForeignKey("django_etebase.Collection", on_delete=models.CASCADE)
    mode = models.CharField(max_length=9, choices=[("full", "Full detail"), ("scheduler", "Scheduling")])
    username = models.CharField(max_length=43, unique=True)
    salt = models.BinaryField(max_length=32)
    verifier = models.BinaryField(max_length=32)
    label = models.CharField(max_length=100)
    zone = models.CharField(max_length=100)
    fallback_id = models.UUIDField(default=uuid.uuid4, editable=False)
    generation = models.PositiveBigIntegerField(default=0)
    published_token = models.CharField(max_length=43, blank=True)
    published_at = models.DateTimeField(null=True)
    valid_until = models.DateTimeField(null=True)
    coverage_start = models.DateTimeField(null=True)
    coverage_end = models.DateTimeField(null=True)
    busy = models.JSONField(default=list)
    conflicted = models.BooleanField(default=False)
    # Scheduler only: extra busy calendars by uid, sorted, never the destination.
    # Uids rather than foreign keys, so a removed calendar makes the share stale
    # instead of silently shrinking the busy time it covers.
    busy_source_uids = models.JSONField(default=list)
    source_kind = models.CharField(max_length=8, default="events")
    # Full detail only. Keep the chosen order and retain missing source UIDs so
    # a deleted collection invalidates the publication instead of shrinking it.
    extra_sources = models.JSONField(default=list)
    access_level = models.CharField(max_length=10, default="read_write")
    publish_failure = models.CharField(max_length=20, blank=True)
    # {calendar uid: stoken uid} at the last publication, busy-add or copy.
    published_stokens = models.JSONField(default=dict)


class Resource(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    grant = models.ForeignKey(Grant, on_delete=models.CASCADE)
    source_index = models.PositiveSmallIntegerField(default=0)
    href = models.CharField(max_length=128)
    uid = models.CharField(max_length=1024)
    # Null for a scheduler booking that no owner app has copied yet.
    native_uid = models.CharField(max_length=43, null=True)
    native_etag = models.CharField(max_length=43, null=True)
    ics = models.TextField()
    size = models.PositiveIntegerField()
    etag = models.CharField(max_length=64)
    booking_start = models.DateTimeField(null=True)
    booking_end = models.DateTimeField(null=True)
    # Scheduler bookings: version bumps on every recipient write; copied_version
    # is the last version an owner app wrote into the encrypted calendar.
    version = models.PositiveIntegerField(default=1)
    copied_version = models.PositiveIntegerField(default=0)
    cancelled = models.BooleanField(default=False)
    detached = models.BooleanField(default=False)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=("grant", "source_index", "href"), name="outbound_resource_href"),
            models.UniqueConstraint(fields=("grant", "source_index", "uid"), name="outbound_resource_uid"),
            models.UniqueConstraint(fields=("grant", "source_index", "native_uid"), name="outbound_resource_native"),
        ]


class Intent(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    grant = models.ForeignKey(Grant, on_delete=models.CASCADE)
    source_index = models.PositiveSmallIntegerField(default=0)
    kind = models.CharField(max_length=7)
    generation = models.PositiveBigIntegerField()
    source_token = models.CharField(max_length=43)
    href = models.CharField(max_length=128, blank=True)
    href_digest = models.CharField(max_length=64)
    fingerprint = models.CharField(max_length=64)
    uid = models.CharField(max_length=1024, blank=True)
    ics = models.TextField(null=True)
    size = models.PositiveIntegerField(default=0)
    resource_id = models.UUIDField(null=True)
    native_uid = models.CharField(max_length=43, null=True)
    native_etag = models.CharField(max_length=43, null=True)
    expires_at = models.DateTimeField()
    status = models.PositiveSmallIntegerField(default=102)
    retain_until = models.DateTimeField()
    result_etag = models.CharField(max_length=64, blank=True)
    result_revision = models.CharField(max_length=43, blank=True)
    commit_fingerprint = models.CharField(max_length=64, blank=True)
    finished_at = models.DateTimeField(null=True)

    class Meta:
        indexes = [
            models.Index(fields=["grant", "source_index", "href_digest", "finished_at"], name="outbound_intent_href"),
            models.Index(fields=["status", "expires_at"], name="outbound_intent_pending"),
            models.Index(fields=["retain_until"], name="outbound_intent_retention"),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=("grant", "source_index", "href_digest"), condition=Q(status=102), name="outbound_one_pending_href"
            )
        ]
