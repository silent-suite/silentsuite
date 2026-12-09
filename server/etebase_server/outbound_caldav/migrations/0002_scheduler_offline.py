from django.db import migrations, models
from django.db.models import F, Q


def mark_existing_resources_copied(apps, schema_editor):
    # Every row written before this migration is backed by a native item.
    apps.get_model("outbound_caldav", "Resource").objects.update(version=1, copied_version=1)


def refuse_to_drop_bookings(apps, schema_editor):
    Grant = apps.get_model("outbound_caldav", "Grant")
    Resource = apps.get_model("outbound_caldav", "Resource")
    # The previous schema cannot hold a booking that is not in the native
    # calendar yet. Refuse rather than silently drop an accepted booking.
    if Resource.objects.filter(Q(native_uid__isnull=True) | ~Q(version=F("copied_version"))).exists():
        raise RuntimeError("outbound CalDAV has bookings that are not copied yet; roll forward instead")
    # The previous code would serve only the destination calendar's busy time.
    multi = [pk for pk, extras in Grant.objects.values_list("pk", "busy_source_uids") if extras]
    if multi:
        Grant.objects.filter(pk__in=multi).delete()
        if schema_editor.connection.vendor == "postgresql":
            # Run the deferred foreign-key checks of that delete now: PostgreSQL
            # refuses the following ALTER TABLE while trigger events are pending.
            schema_editor.execute("SET CONSTRAINTS ALL IMMEDIATE")


class Migration(migrations.Migration):
    dependencies = [("outbound_caldav", "0001_initial")]

    operations = [
        migrations.AddField(model_name="grant", name="busy_source_uids", field=models.JSONField(default=list)),
        migrations.AddField(model_name="grant", name="published_stokens", field=models.JSONField(default=dict)),
        migrations.AddField(model_name="resource", name="version", field=models.PositiveIntegerField(default=1)),
        migrations.AddField(
            model_name="resource", name="copied_version", field=models.PositiveIntegerField(default=0)
        ),
        migrations.AddField(model_name="resource", name="cancelled", field=models.BooleanField(default=False)),
        migrations.AddField(model_name="resource", name="detached", field=models.BooleanField(default=False)),
        migrations.AlterField(
            model_name="resource", name="native_uid", field=models.CharField(max_length=43, null=True)
        ),
        migrations.AlterField(
            model_name="resource", name="native_etag", field=models.CharField(max_length=43, null=True)
        ),
        migrations.RunPython(mark_existing_resources_copied, refuse_to_drop_bookings),
    ]
