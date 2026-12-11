import re
from datetime import timedelta
from urllib.parse import urlsplit

from django.conf import settings

DAV_BASE = "/outbound-caldav/"
MAX_BODY = 2 * 1024 * 1024
MAX_OBJECT = 128 * 1024
ITEM_BYTES = {"events": MAX_OBJECT, "tasks": MAX_OBJECT, "contacts": 256 * 1024, "notes": 512 * 1024}
MAX_OBJECTS = 2_000
MAX_GRANTS = 16
MAX_FULL_SOURCES = 8
MAX_PENDING = 32
MAX_PENDING_PER_GRANT = 8
MAX_PENDING_PER_OWNER = 16
MAX_PENDING_BYTES_PER_GRANT = 768 * 1024
MAX_RECEIPTS_PER_GRANT = 512
MAX_SCHEDULER_SOURCES = 8
MAX_BUSY_INTERVALS = 5_000
MAX_BUSY_ADD_CHANGED = 32
MAX_BUSY_ADD_INTERVALS = 2_000
# Bookings accepted with no owner app online stay readable until an owner app
# copies them into the encrypted calendar. These caps bound that storage.
MAX_UNCOPIED_PER_GRANT = 64
MAX_UNCOPIED_BYTES_PER_GRANT = 768 * 1024
LEASE = timedelta(seconds=90)
WAIT = timedelta(seconds=10)
REPLAY_WINDOW = timedelta(hours=48)
FAILED_WINDOW = timedelta(minutes=1)
ORIGIN = re.compile(r"https://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?/?", re.ASCII)


def enabled_origin() -> str | None:
    if not settings.ETEBASE_OUTBOUND_CALDAV_ENABLED or not settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS:
        return None
    origin = settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN
    if not isinstance(origin, str) or not ORIGIN.fullmatch(origin):
        return None
    try:
        port = urlsplit(origin).port
    except ValueError:
        return None
    if port == 0:
        return None
    return origin.rstrip("/")
