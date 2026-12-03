# The CI container has only a disposable SQLite database and media directory.
from etebase_server.settings import *  # noqa: F403

DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": "/tmp/dav-interop.sqlite3",
        "TEST": {"NAME": "/tmp/test-dav-interop.sqlite3"},
    }
}
