from django.db import migrations, models
from django.db.models import Q


def refuse_to_drop_grants(apps, schema_editor):
    Grant = apps.get_model("outbound_caldav", "Grant")
    # Earlier servers cannot preserve these grants' scope or write privileges.
    if Grant.objects.exclude(source_kind="events", access_level="read_write", extra_sources=[]).exists():
        raise RuntimeError("outbound DAV has grants requiring collection kinds or read-only access; roll forward instead")


class Migration(migrations.Migration):
    dependencies = [("outbound_caldav", "0002_scheduler_offline")]

    operations = [
        migrations.AddField("grant", "source_kind", models.CharField(default="events", max_length=8)),
        migrations.AddField("grant", "extra_sources", models.JSONField(default=list)),
        migrations.AddField("grant", "access_level", models.CharField(default="read_write", max_length=10)),
        migrations.AddField("grant", "publish_failure", models.CharField(blank=True, max_length=20)),
        migrations.AddField("resource", "source_index", models.PositiveSmallIntegerField(default=0)),
        migrations.AddField("intent", "source_index", models.PositiveSmallIntegerField(default=0)),
        migrations.RemoveConstraint("resource", "outbound_resource_href"),
        migrations.RemoveConstraint("resource", "outbound_resource_uid"),
        migrations.RemoveConstraint("resource", "outbound_resource_native"),
        migrations.RemoveConstraint("intent", "outbound_one_pending_href"),
        migrations.RemoveIndex("intent", "outbound_intent_href"),
        migrations.AddConstraint(
            "resource", models.UniqueConstraint(fields=("grant", "source_index", "href"), name="outbound_resource_href")
        ),
        migrations.AddConstraint(
            "resource", models.UniqueConstraint(fields=("grant", "source_index", "uid"), name="outbound_resource_uid")
        ),
        migrations.AddConstraint(
            "resource",
            models.UniqueConstraint(fields=("grant", "source_index", "native_uid"), name="outbound_resource_native"),
        ),
        migrations.AddConstraint(
            "intent",
            models.UniqueConstraint(
                fields=("grant", "source_index", "href_digest"), condition=Q(status=102), name="outbound_one_pending_href"
            ),
        ),
        migrations.AddIndex(
            "intent", models.Index(fields=["grant", "source_index", "href_digest", "finished_at"], name="outbound_intent_href")
        ),
        migrations.RunPython(migrations.RunPython.noop, refuse_to_drop_grants),
    ]
