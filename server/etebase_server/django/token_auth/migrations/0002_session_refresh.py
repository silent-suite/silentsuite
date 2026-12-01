from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("token_auth", "0001_initial"),
    ]

    operations = [
        migrations.AddField(
            model_name="authtoken",
            name="refresh_digest",
            field=models.CharField(blank=True, max_length=64, null=True, unique=True),
        ),
        migrations.AddField(
            model_name="authtoken",
            name="generation",
            field=models.PositiveIntegerField(default=0, db_default=0),
        ),
    ]
