import uuid

import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):
    initial = True

    dependencies = [
        ("django_etebase", "0041_signup_pass"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name="Grant",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("mode", models.CharField(choices=[("full", "Full detail"), ("scheduler", "Scheduling")], max_length=9)),
                ("username", models.CharField(max_length=43, unique=True)),
                ("salt", models.BinaryField(max_length=32)),
                ("verifier", models.BinaryField(max_length=32)),
                ("label", models.CharField(max_length=100)),
                ("zone", models.CharField(max_length=100)),
                ("fallback_id", models.UUIDField(default=uuid.uuid4, editable=False)),
                ("generation", models.PositiveBigIntegerField(default=0)),
                ("published_token", models.CharField(blank=True, max_length=43)),
                ("published_at", models.DateTimeField(null=True)),
                ("valid_until", models.DateTimeField(null=True)),
                ("coverage_start", models.DateTimeField(null=True)),
                ("coverage_end", models.DateTimeField(null=True)),
                ("busy", models.JSONField(default=list)),
                ("conflicted", models.BooleanField(default=False)),
                ("owner", models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, to=settings.AUTH_USER_MODEL)),
                (
                    "source",
                    models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, to="django_etebase.collection"),
                ),
            ],
        ),
        migrations.CreateModel(
            name="Resource",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("href", models.CharField(max_length=128)),
                ("uid", models.CharField(max_length=1024)),
                ("native_uid", models.CharField(max_length=43)),
                ("native_etag", models.CharField(max_length=43)),
                ("ics", models.TextField()),
                ("size", models.PositiveIntegerField()),
                ("etag", models.CharField(max_length=64)),
                ("booking_start", models.DateTimeField(null=True)),
                ("booking_end", models.DateTimeField(null=True)),
                ("grant", models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, to="outbound_caldav.grant")),
            ],
            options={
                "constraints": [
                    models.UniqueConstraint(fields=("grant", "href"), name="outbound_resource_href"),
                    models.UniqueConstraint(fields=("grant", "uid"), name="outbound_resource_uid"),
                    models.UniqueConstraint(fields=("grant", "native_uid"), name="outbound_resource_native"),
                ],
            },
        ),
        migrations.CreateModel(
            name="Intent",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("kind", models.CharField(max_length=7)),
                ("generation", models.PositiveBigIntegerField()),
                ("source_token", models.CharField(max_length=43)),
                ("href", models.CharField(blank=True, max_length=128)),
                ("href_digest", models.CharField(max_length=64)),
                ("fingerprint", models.CharField(max_length=64)),
                ("uid", models.CharField(blank=True, max_length=1024)),
                ("ics", models.TextField(null=True)),
                ("size", models.PositiveIntegerField(default=0)),
                ("resource_id", models.UUIDField(null=True)),
                ("native_uid", models.CharField(max_length=43, null=True)),
                ("native_etag", models.CharField(max_length=43, null=True)),
                ("expires_at", models.DateTimeField()),
                ("status", models.PositiveSmallIntegerField(default=102)),
                ("retain_until", models.DateTimeField()),
                ("result_etag", models.CharField(blank=True, max_length=64)),
                ("result_revision", models.CharField(blank=True, max_length=43)),
                ("commit_fingerprint", models.CharField(blank=True, max_length=64)),
                ("finished_at", models.DateTimeField(null=True)),
                ("grant", models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, to="outbound_caldav.grant")),
            ],
            options={
                "indexes": [
                    models.Index(fields=["grant", "href_digest", "finished_at"], name="outbound_intent_href"),
                    models.Index(fields=["status", "expires_at"], name="outbound_intent_pending"),
                    models.Index(fields=["retain_until"], name="outbound_intent_retention"),
                ],
                "constraints": [
                    models.UniqueConstraint(
                        condition=models.Q(("status", 102)), fields=("grant", "href_digest"),
                        name="outbound_one_pending_href",
                    )
                ],
            },
        ),
    ]
