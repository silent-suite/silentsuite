"""Keep the owner's scheduling shares current after the Bridge's own calendar writes.

A scheduling share serves the busy time an owner app last published. Any later
write to one of its calendars makes the server show every slot as busy until an
owner app reports the new state. Bridge cannot run the web app's full busy
projection, so after it uploads events it reports their busy intervals through
the server's add-only busy-add route. The server accepts that only when the
items claimed here are the only changes since the last publication.

Every refusal or failure leaves the share showing all slots busy, which is the
safe direction, and nothing here may fail or delay a sync. Recurring events are
never reported: the share stays all-busy until a full publisher runs.
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import logging
import re
import struct
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlsplit

import msgpack
import pytz
import vobject
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from etebase import FetchOptions

from . import sharing_approvals
from .privacy_logging import log_bounded_failure
from .tls import https_context

logger = logging.getLogger("silentsuite-bridge.scheduler")

CALENDAR_TYPE = "etebase.vevent"
API = "/api/v1/outbound-caldav"
# Server limits of one busy-add request.
MAX_CHANGED = 32
MAX_INTERVALS = 2_000
_TIMEOUT = 8
_MAX_RESPONSE = 4 * 1024 * 1024
_OPAQUE = re.compile(r"[A-Za-z0-9_-]{1,128}")
_TOKEN = re.compile(r"[A-Za-z0-9]{40}")
# Fixed error codes of the External sharing owner API that callers act on.
_ERROR_CODES = (
    "capacity", "invalid_request", "item_too_large", "share_too_large", "invalid_item", "source_unavailable",
)
_RECURRENCE = ("rrule", "rdate", "exdate", "exrule", "recurrence-id")
# Offsets in force this close to a wall time are all tried (see _instants).
_PROBE = timedelta(hours=3)


class _Skip(Exception):
    """This report cannot be made safely; the share stays all-busy."""


class _Refused(Exception):
    def __init__(self, status, code=None):
        super().__init__("request refused")
        self.status = status
        self.code = code


# --- The SDK session's API endpoint and token --------------------------------
#
# The Etebase SDK sends its auth token on every request but has no accessor for
# it. ``Account.save(None)`` stores the session with a fixed all-zero storage
# key, so reading it back is a format decode rather than a secret operation:
# XChaCha20-Poly1305 under a BLAKE2b subkey, as in the SDK's StorageCryptoManager.


def _rotl(value, count):
    return ((value << count) & 0xFFFFFFFF) | (value >> (32 - count))


def _quarter(state, a, b, c, d):
    state[a] = (state[a] + state[b]) & 0xFFFFFFFF
    state[d] = _rotl(state[d] ^ state[a], 16)
    state[c] = (state[c] + state[d]) & 0xFFFFFFFF
    state[b] = _rotl(state[b] ^ state[c], 12)
    state[a] = (state[a] + state[b]) & 0xFFFFFFFF
    state[d] = _rotl(state[d] ^ state[a], 8)
    state[c] = (state[c] + state[d]) & 0xFFFFFFFF
    state[b] = _rotl(state[b] ^ state[c], 7)


def hchacha20(key, nonce):
    """HChaCha20 subkey (draft-irtf-cfrg-xchacha section 2.2)."""
    state = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574, *struct.unpack("<8I", key), *struct.unpack("<4I", nonce)]
    for _ in range(10):
        _quarter(state, 0, 4, 8, 12)
        _quarter(state, 1, 5, 9, 13)
        _quarter(state, 2, 6, 10, 14)
        _quarter(state, 3, 7, 11, 15)
        _quarter(state, 0, 5, 10, 15)
        _quarter(state, 1, 6, 11, 12)
        _quarter(state, 2, 7, 8, 13)
        _quarter(state, 3, 4, 9, 14)
    return struct.pack("<8I", *state[0:4], *state[12:16])


def xchacha_open(key, sealed, associated):
    """Open nonce(24) || ciphertext || tag sealed with XChaCha20-Poly1305."""
    nonce = sealed[:24]
    return ChaCha20Poly1305(hchacha20(key, nonce[:16])).decrypt(bytes(4) + nonce[16:], sealed[24:], associated)


STORAGE_KEY = hashlib.blake2b(
    b"", digest_size=32, key=bytes(32), salt=struct.pack("<Q", 1) + bytes(8), person=b"Stor    " + bytes(8)
).digest()


def session_endpoint(account):
    """(API base URL, auth token) of the account's current SDK session."""
    saved = account.save(None)
    stored = msgpack.unpackb(base64.urlsafe_b64decode(saved + "=" * (-len(saved) % 4)))
    version = stored["version"]
    data = msgpack.unpackb(xchacha_open(STORAGE_KEY, stored["encryptedData"], bytes([version])))
    base, token = data.get("serverUrl"), data.get("authToken")
    if not isinstance(base, str) or not isinstance(token, str) or not _TOKEN.fullmatch(token):
        raise _Skip()
    return base, token


# --- Owner control requests ---------------------------------------------------


def _request(endpoint, method, path, body=None):
    base, token = endpoint
    url = urlsplit(base)
    if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password or url.query:
        raise _Skip()
    # Same origin the SDK itself talks to (the local relay when client certificates are used).
    if url.scheme == "https":
        conn = http.client.HTTPSConnection(url.hostname, url.port, timeout=_TIMEOUT, context=https_context())
    else:
        conn = http.client.HTTPConnection(url.hostname, url.port, timeout=_TIMEOUT)
    headers = {"Authorization": f"Token {token}", "Accept": "application/json"}
    payload = None
    if body is not None:
        payload = body if isinstance(body, bytes) else json.dumps(body, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json"
    try:
        conn.request(method, url.path.rstrip("/") + API + path, body=payload, headers=headers)
        with conn.getresponse() as response:
            status = response.status
            data = response.read(_MAX_RESPONSE + 1)
    finally:
        conn.close()
    if status != 200:
        code = None
        if path.endswith("?kinds=1") and len(data) <= 128:
            try:
                body = json.loads(data)
                if isinstance(body, dict) and body.get("code") in _ERROR_CODES:
                    code = body["code"]
            except ValueError:
                pass
        raise _Refused(status, code)
    if len(data) > _MAX_RESPONSE:
        raise _Skip()
    return json.loads(data.decode("utf-8"))


def _scheduler_grants(endpoint, collection_uid):
    """The owner's scheduling shares that cover ``collection_uid``."""
    grants = _request(endpoint, "GET", "/grants")["grants"]
    covering = []
    for grant in grants:
        sources = grant.get("sources") or [{"uid": grant.get("sourceUid")}]
        if grant.get("mode") != "scheduler" or collection_uid not in [source.get("uid") for source in sources]:
            continue
        token, generation = grant.get("sourceToken"), grant.get("generation")
        if (
            not isinstance(grant.get("id"), str) or not _OPAQUE.fullmatch(grant["id"])
            or not isinstance(token, str) or not _OPAQUE.fullmatch(token)
            or type(generation) is not int or not isinstance(grant.get("zone"), str)
        ):
            # A calendar is gone or the answer is not understood: nothing to report.
            continue
        covering.append(grant)
    return covering


# --- Busy intervals of written events -------------------------------------------


def _tzid_with_utc(text):
    """Whether a DTSTART or DTEND has both a TZID and the UTC form ("...Z").

    RFC 5545 forbids it, and vobject would read it as UTC while the item names
    a zone. The web projection refuses it too.
    """
    for line in re.sub(r"\r?\n[ \t]", "", text).splitlines():
        name = re.split(r"[;:]", line, maxsplit=1)[0].strip().upper()
        if name in ("DTSTART", "DTEND") and ":" in line:
            params, value = line.rsplit(":", 1)
            if "TZID=" in params.upper() and value.strip().upper().endswith("Z"):
                return True
    return False


def calendar_events(content):
    """(VEVENTs, {TZID: zone of the item's own VTIMEZONE}) of one stored item.

    Refuses recurring or unreadable items.
    """
    try:
        text = content.decode("utf-8")
        if _tzid_with_utc(text):
            raise _Skip()
        calendar = vobject.readOne(text)
        zones = {}
        for component in calendar.contents.get("vtimezone", []):
            tzid = str(component.tzid.value)
            if tzid in zones:
                raise _Skip()
            # Built from this item's own definition. vobject's process-wide table keeps
            # the first definition it saw for a TZID, and other items may define the
            # same name differently (Exchange's "Customized Time Zone", outdated rules).
            zones[tzid] = component.gettzinfo()
    except Exception:  # noqa: BLE001 - any parse failure means "cannot report"
        raise _Skip() from None
    events = calendar.contents.get("vevent", [])
    if not events or any(name in event.contents for event in events for name in _RECURRENCE):
        raise _Skip()
    return events, zones


def _text(event, name):
    lines = event.contents.get(name, [])
    if len(lines) > 1:
        raise _Skip()
    return str(lines[0].value).strip().upper() if lines else ""


def _single(event, name):
    lines = event.contents.get(name, [])
    if len(lines) > 1:
        raise _Skip()
    return lines[0] if lines else None


def _instants(wall, zone):
    """UTC readings of a wall time under every offset in force within _PROBE of it.

    This covers both readings of a repeated hour and both sides of a skipped one for
    any tzinfo (dateutil zones ignore ``fold``). Near a change it may over-cover by
    the size of the change, never under-cover.
    """
    offsets = set()
    for probe in (wall - _PROBE, wall, wall + _PROBE):
        if hasattr(zone, "localize"):
            offsets.update(zone.localize(probe, is_dst=flag).utcoffset() for flag in (True, False))
        else:
            offsets.update(probe.replace(tzinfo=zone, fold=fold).utcoffset() for fold in (0, 1))
    if None in offsets:
        raise _Skip()
    return [(wall - offset).replace(tzinfo=timezone.utc) for offset in offsets]


def _wall(line, own_zones, owner_zone):
    """(naive wall time, zone) of a DATE-TIME.

    A TZID uses the item's own VTIMEZONE, else the IANA zone of that name, never
    vobject's shared table. Floating times use the share's zone.
    """
    value = line.value
    names = line.params.get("X-VOBJ-ORIGINAL-TZID") or line.params.get("TZID")
    if names:
        # vobject gives its UTC object only to a trailing "Z" (forbidden with TZID) or
        # TZID=UTC; refusing both catches every form the text pre-scan misses.
        if len(names) != 1 or value.tzinfo is vobject.icalendar.utc:
            raise _Skip()
        zone = own_zones.get(names[0])
        if zone is None:
            try:
                zone = pytz.timezone(names[0])
            except Exception:  # noqa: BLE001 - an unknown zone cannot be reported
                raise _Skip() from None
        return value.replace(tzinfo=None), zone
    if value.tzinfo is not None:
        # Without a TZID only UTC ("Z") times carry a zone.
        if value.utcoffset() != timedelta(0):
            raise _Skip()
        return value.replace(tzinfo=None), timezone.utc
    return value, owner_zone


def event_interval(event, own_zones, owner_zone):
    """The (start, end) UTC instants an event occupies, or None when it is free time.

    All-day dates are whole local days in the share's zone. The earliest possible
    start and latest possible end are used, so a report can only over-cover.
    """
    if _text(event, "status") == "CANCELLED" or _text(event, "transp") == "TRANSPARENT":
        return None
    start_line, end_line, length_line = _single(event, "dtstart"), _single(event, "dtend"), _single(event, "duration")
    if start_line is None or (end_line is not None and length_line is not None):
        raise _Skip()
    start = start_line.value
    length = length_line.value if length_line is not None else None
    if length is not None and (not isinstance(length, timedelta) or length <= timedelta(0)):
        raise _Skip()
    if isinstance(start, datetime):
        wall, zone = _wall(start_line, own_zones, owner_zone)
        starts = _instants(wall, zone)
        if end_line is not None:
            if not isinstance(end_line.value, datetime):
                raise _Skip()
            ends = _instants(*_wall(end_line, own_zones, owner_zone))
        elif length is not None:
            # Days are nominal and hours exact; covering both readings never under-reports.
            ends = [*_instants(wall + length, zone), max(starts) + length]
        else:
            raise _Skip()
    elif isinstance(start, date):
        if end_line is not None:
            end = end_line.value
            if isinstance(end, datetime) or not isinstance(end, date):
                raise _Skip()
        elif length is not None:
            if length.seconds or length.microseconds:
                raise _Skip()
            end = start + length
        else:
            end = start + timedelta(days=1)
        starts = _instants(datetime(start.year, start.month, start.day), owner_zone)
        ends = _instants(datetime(end.year, end.month, end.day), owner_zone)
    else:
        raise _Skip()
    lo = min(starts)
    hi = max(ends)
    if hi <= lo:
        raise _Skip()
    return lo, hi


def _wire(instant, *, up=False):
    if up and instant.microsecond:
        instant = instant.replace(microsecond=0) + timedelta(seconds=1)
    return (
        f"{instant.year:04d}-{instant.month:02d}-{instant.day:02d}"
        f"T{instant.hour:02d}:{instant.minute:02d}:{instant.second:02d}Z"
    )


def busy_intervals(versions, zone_name):
    """Wire intervals of every event in ``versions`` (calendar_events results) in the share's zone."""
    try:
        zone = pytz.timezone(zone_name)
    except pytz.UnknownTimeZoneError:
        raise _Skip() from None
    intervals = []
    for events, own_zones in versions:
        for event in events:
            span = event_interval(event, own_zones, zone)
            if span is not None:
                intervals.append({"start": _wire(span[0]), "end": _wire(span[1], up=True)})
    if len(intervals) > MAX_INTERVALS:
        raise _Skip()
    return intervals


# --- After an upload ------------------------------------------------------------


def _previous_revision(item_mgr, item):
    """The revision this upload replaced, or None for a new item."""
    revisions = list(item_mgr.item_revisions(item, FetchOptions().limit(2)).data)
    if not revisions or revisions[0].etag != item.etag:
        raise _Skip()
    return revisions[1] if len(revisions) > 1 else None


def _written_versions(item_mgr, items):
    """calendar_events of the new and replaced versions of every written item."""
    versions = []
    for item in items:
        if item.deleted:
            # Freed time stays busy until a full publication.
            continue
        versions.append(calendar_events(item.content))
        previous = _previous_revision(item_mgr, item)
        if previous is not None and not previous.deleted:
            if previous.missing_content:
                raise _Skip()
            versions.append(calendar_events(previous.content))
    return versions


def report_upload(account, item_mgr, collection_uid, items):
    """Add the busy time of just-uploaded calendar items to the owner's scheduling shares."""
    try:
        if not items or len(items) > MAX_CHANGED:
            return
        endpoint = session_endpoint(account)
        grants = _scheduler_grants(endpoint, collection_uid)
        if not grants:
            return
        # Report busy time only to shares whose calendars the owner approved.
        approvals = sharing_approvals.load(account)
        grants = [grant for grant in grants if sharing_approvals.allows(approvals, grant)]
        if not grants:
            logger.info("Scheduling share busy time not updated: share not confirmed")
            return
        # The share tokens read above must not include another client's later
        # revision of an item claimed here: every claimed item must still be ours.
        if list(item_mgr.fetch_updates(items, None).data):
            logger.info("Scheduling share busy time not updated: calendar changed again")
            return
        changed = [{"sourceUid": collection_uid, "nativeUid": item.uid} for item in items]
        versions = _written_versions(item_mgr, items)
    except _Skip:
        logger.info("Scheduling share busy time not updated: events not reportable")
        return
    except _Refused as refused:
        # A server without scheduling shares answers 404; that is not worth a line per push.
        logger.debug("Scheduling shares not available (HTTP %d)", refused.status)
        return
    except Exception as error:  # noqa: BLE001 - never fail or delay a sync
        log_bounded_failure(logger, logging.INFO, "Scheduling share busy time not updated", error)
        return
    for grant in grants:
        try:
            body = {
                "generation": grant["generation"],
                "sourceToken": grant["sourceToken"],
                "changed": changed,
                "intervals": busy_intervals(versions, grant["zone"]),
            }
            _request(endpoint, "POST", f"/grants/{grant['id']}/busy-add", body)
        except _Skip:
            logger.info("Scheduling share busy time not updated: events not reportable")
        except _Refused as refused:
            logger.info("Scheduling share busy time not updated (HTTP %d)", refused.status)
        except Exception as error:  # noqa: BLE001 - never fail or delay a sync
            log_bounded_failure(logger, logging.INFO, "Scheduling share busy time not updated", error)
