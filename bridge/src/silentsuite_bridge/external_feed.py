"""Read-only provider for one iCalendar feed, such as an Indico category export.

A feed is a single ``text/calendar`` document fetched with ``GET``. Many feeds
authenticate with a token in the query string, so the full URL is a secret: it
is kept in the native credential store like a CalDAV app password and never
reaches logs, the profile or the encrypted replica. Only a redacted form is
shown.

The provider presents the feed through the same interface as CalDAVProvider,
so ExternalSync mirrors it unchanged. Each event UID becomes one synthetic
resource holding that UID's VEVENTs and the VTIMEZONEs they reference. Feed
exporters such as Indico regenerate DTSTAMP on every request, so DTSTAMP is
pinned to a stable value. Otherwise every refresh would rewrite every event.
"""

from __future__ import annotations

import hashlib
import http.client
import re
from urllib.parse import urlsplit, urlunsplit

from . import __version__
from . import external_ical as ical
from .external_caldav_wire import _calendar_envelope
from .external_provider import CalendarInfo, Inventory, ProviderError, Resource, WriteNotAppliedError
from .tls import https_context

READ_ONLY = {"read": True, "create": False, "update": False, "delete": False}
PRODID = b"-//SilentSuite//Bridge iCal feed//EN"
_FEED_BYTES = 8 << 20
_EVENT_BYTES = 1 << 20
_MAX_EVENTS = 8192
_TIMEOUT = 30
_HREF = re.compile(r"[0-9a-f]{64}\.ics")
_UTC_STAMP = re.compile(r"[0-9]{8}T[0-9]{6}Z")
_EPOCH_STAMP = "19700101T000000Z"
_AUTHORITY = re.compile(r"(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]+)?")


def normalize_url(value):
    """Return the HTTPS feed URL, accepting webcal:// and webcals:// links."""
    if (not isinstance(value, str) or not value or len(value) > 4096 or not value.isascii()
            or re.search(r"[\x00-\x20\x7f\\]", value)):
        raise ProviderError("invalid")
    try:
        parts = urlsplit(value)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise ProviderError("invalid") from None
    scheme = parts.scheme.lower()
    if scheme in ("webcal", "webcals"):
        scheme = "https"
    if (scheme != "https" or not host or "@" in parts.netloc or not _AUTHORITY.fullmatch(parts.netloc)
            or port == 0 or parts.fragment or not parts.path.startswith("/")):
        raise ProviderError("invalid")
    return urlunsplit(("https", parts.netloc, parts.path, parts.query, ""))


def redact_url(url):
    """Drop the query string, which commonly carries the feed's access token."""
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "", "")) + ("?…" if parts.query else "")


def _principal(url):
    # Binds the connection to the exact feed, including its query, without storing it.
    return "urn:silentsuite:ical-feed:" + hashlib.sha256(url.encode()).hexdigest()


def _href(uid):
    return hashlib.sha256(uid.encode("utf-8")).hexdigest() + ".ics"


def _crlf(block):
    return re.sub(rb"\r?\n", b"\r\n", block if block.endswith(b"\n") else block + b"\n")


class _Component:
    __slots__ = ("name", "start", "end", "uid", "tzid", "recurrence", "stamps", "modified", "tzids")

    def __init__(self, name, start):
        self.name = name
        self.start = start
        self.end = start
        self.uid = self.tzid = self.recurrence = self.modified = None
        self.stamps = []
        self.tzids = set()


def split_feed(body):
    """Split a feed into {href: (uid, resource bytes)}, one resource per event UID."""
    try:
        lines = [ical._read_line(*span) for span in ical._logical_lines(body) if span[3].strip()]
    except (UnicodeError, ValueError):
        raise ProviderError("unsupported") from None
    if not lines or lines[0].name != "BEGIN" or lines[0].value.upper() != "VCALENDAR":
        raise ProviderError("unsupported")
    stack = []
    current = None
    events = {}
    timezones = {}
    for line in lines:
        if line.name == "BEGIN":
            if not stack and line.value.upper() != "VCALENDAR":
                raise ProviderError("unsupported")
            stack.append(line.value.upper())
            if len(stack) == 2:
                current = _Component(stack[1], line.start)
            continue
        if line.name == "END":
            if not stack or stack[-1] != line.value.upper():
                raise ProviderError("unsupported")
            if len(stack) == 2 and current:
                current.end = line.end
                # A VEVENT without exactly one UID cannot be mapped to a resource.
                if current.name == "VEVENT" and current.uid:
                    events.setdefault(current.uid, []).append(current)
                elif current.name == "VTIMEZONE" and current.tzid:
                    timezones.setdefault(current.tzid, current)
                current = None
            stack.pop()
            continue
        if current is None:
            continue
        if "TZID" in line.params:
            current.tzids.update(line.params["TZID"])
        if len(stack) != 2:
            continue
        if line.name == "UID" and current.name == "VEVENT":
            current.uid = ical._text(line.value) if current.uid is None else ""
        elif line.name == "TZID" and current.name == "VTIMEZONE":
            current.tzid = line.value
        elif line.name == "RECURRENCE-ID":
            current.recurrence = line.value
        elif line.name == "DTSTAMP":
            current.stamps.append(line)
        elif line.name == "LAST-MODIFIED":
            current.modified = line.value
    if stack:  # A truncated feed must never read as removed events.
        raise ProviderError("incomplete")
    if len(events) > _MAX_EVENTS:
        raise ProviderError("incomplete")
    resources = {}
    for uid, components in events.items():
        components.sort(key=lambda c: (c.recurrence is not None, c.recurrence or ""))
        zones = sorted(set().union(*(c.tzids for c in components)) & timezones.keys())
        parts = [b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:" + PRODID + b"\r\n"]
        parts += [_crlf(body[timezones[tzid].start:timezones[tzid].end]) for tzid in zones]
        parts += [_pinned(body, c) for c in components]
        parts.append(b"END:VCALENDAR\r\n")
        resource = b"".join(parts)
        try:
            # Skip what the replica cannot hold rather than failing the whole feed.
            _calendar_envelope(resource)
        except (UnicodeError, ValueError):
            continue
        if len(resource) > _EVENT_BYTES:
            continue
        resources[_href(uid)] = (uid, resource)
    return resources


def _pinned(body, component):
    """Copy a VEVENT with DTSTAMP set from LAST-MODIFIED, or a fixed value."""
    modified = component.modified if component.modified and _UTC_STAMP.fullmatch(component.modified) else None
    stamp = f"DTSTAMP:{modified or _EPOCH_STAMP}\r\n".encode()
    out = []
    cursor = component.start
    for line in component.stamps:
        out += [body[cursor:line.start], stamp]
        cursor = line.end
    out.append(body[cursor:component.end])
    return _crlf(b"".join(out))


def _decode_token(token):
    if not isinstance(token, str) or not token.startswith("feed1:"):
        return None
    hrefs = token[6:].split(",") if len(token) > 6 else []
    return frozenset(hrefs) if all(_HREF.fullmatch(h) for h in hrefs) else None


class ICalFeedProvider:
    """One GET per instance. The host creates a fresh provider for every cycle."""

    def __init__(self, feed_url, *, expected_principal=None):
        self._url = normalize_url(feed_url)
        parts = urlsplit(self._url)
        self._host, self._port = parts.hostname, parts.port
        self._target = parts.path + (f"?{parts.query}" if parts.query else "")
        self._principal = expected_principal
        self._resources = None

    def _fetch(self):
        conn = http.client.HTTPSConnection(self._host, self._port, timeout=_TIMEOUT, context=https_context())
        try:
            # No redirects: an expired Indico token answers with a redirect to its login page.
            conn.request("GET", self._target, headers={
                "Accept": "text/calendar", "Accept-Encoding": "identity",
                "User-Agent": f"silentsuite-bridge/{__version__}",
            })
            response = conn.getresponse()
            status = response.status
            if status in (401, 407):
                raise ProviderError("unauthorized")
            if status == 403 or 300 <= status < 400:
                raise ProviderError("denied")
            if status in (404, 410):
                raise ProviderError("missing")
            if status == 429:
                retry = response.getheader("Retry-After", "")
                raise ProviderError("rate_limited", int(retry) if retry.isdigit() else None)
            if status != 200:
                raise ProviderError("unavailable")
            if response.headers.get_content_type() not in ("text/calendar", "application/octet-stream"):
                raise ProviderError("unsupported")
            body = response.read(_FEED_BYTES + 1)
            if len(body) > _FEED_BYTES:
                raise ProviderError("incomplete")
            return body
        except (OSError, http.client.HTTPException):
            raise ProviderError("unavailable") from None
        finally:
            conn.close()

    def _feed(self):
        if self._resources is None:
            self._resources = split_feed(self._fetch())
        return self._resources

    def discover(self):
        principal = _principal(self._url)
        if self._principal is not None and self._principal != principal:
            raise ProviderError("denied")
        self._feed()
        self._principal = principal
        return CalendarInfo(redact_url(self._url), principal, dict(READ_ONLY), False)

    def inventory(self, token: str | None = None) -> Inventory:
        """Report feed removals as deletions against the previous cursor.

        A feed drops past events in batches. A full listing would let the engine
        hold every batch of missing members, so only the first listing is full.
        """
        members = {href: '"' + hashlib.sha256(raw).hexdigest() + '"' for href, (_, raw) in self._feed().items()}
        previous = _decode_token(token)
        cursor = "feed1:" + ",".join(sorted(members))
        if previous is None:
            return Inventory(True, members, frozenset(), cursor)
        return Inventory(False, members, previous - members.keys(), cursor)

    def read(self, href) -> Resource:
        entry = self._feed().get(href)
        if entry is None:
            raise ProviderError("missing")
        raw = entry[1]
        return Resource(href, raw, '"' + hashlib.sha256(raw).hexdigest() + '"', dict(READ_ONLY))

    def confirm_absent(self, href) -> bool:
        return href not in self._feed()

    def new_href(self):
        raise ProviderError("denied")

    def create(self, href, body, *, authorize):
        raise WriteNotAppliedError("denied")

    def update(self, href, body, etag, *, authorize):
        raise WriteNotAppliedError("denied")

    def delete(self, href, etag, *, authorize):
        raise WriteNotAppliedError("denied")
