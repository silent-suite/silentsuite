"""Authenticated CalDAV for one explicitly selected HTTPS calendar collection."""

from __future__ import annotations

import base64
import http.client
import re
import socket
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from io import BytesIO
from threading import Timer
from urllib.parse import quote, unquote_to_bytes, urlsplit
from xml.etree import ElementTree as ET

from defusedxml import ElementTree as SafeXML
from defusedxml.common import DefusedXmlException

from .external_caldav_wire import _calendar_envelope
from .external_ical import is_editable_resource
from .tls import https_context

_D = "{DAV:}"
_C = "{urn:ietf:params:xml:ns:caldav}"
_XML_BYTES = 4 << 20
_EVENT_BYTES = 1 << 20
_PAGE_ROWS = 8192
_MAX_PAGES = 32
_MAX_ROWS = 32768
_TIMEOUT = 20
_STATUS = re.compile(r"HTTP/1\.[01] ([1-5][0-9]{2})(?: [^\r\n]*)?", re.ASCII)
_ETAG = re.compile(r'"[!#-~]*"', re.ASCII)
_AUTHORITY = re.compile(r"(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]+)?")
_COLLECTION_PROPS = (
    _D + "resourcetype", _D + "current-user-principal", _D + "current-user-privilege-set",
    _D + "supported-report-set", _C + "supported-calendar-component-set",
)
_MEMBER_PROPS = (_D + "resourcetype", _D + "current-user-privilege-set", _D + "getetag")


class ProviderError(Exception):
    """Fixed diagnostic only. Never include a URL, response text, or token."""

    def __init__(self, code: str, retry_after: int | None = None):
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after


class WriteNotAppliedError(ProviderError):
    """This invocation has direct evidence that the mutation could not have taken effect."""


@dataclass(frozen=True, repr=False)
class CalendarInfo:
    url: str
    principal: str
    capabilities: dict[str, bool]
    supports_sync: bool


@dataclass(frozen=True, repr=False)
class Resource:
    href: str
    body: bytes
    etag: str | None
    capabilities: dict[str, bool]


@dataclass(frozen=True, repr=False)
class Inventory:
    full: bool
    members: dict[str, str | None]
    deleted: frozenset[str]
    token: str | None
    # A full listing that is the whole source: every member it omits is gone.
    # A CalDAV view can shrink with permissions, so CalDAV listings are not.
    authoritative: bool = False


def _url(value):
    if (not isinstance(value, str) or not value or len(value) > 4096 or not value.isascii()
            or re.search(r"[\x00-\x20\x7f\\?#]", value) or value.startswith("//")):
        raise ProviderError("invalid")
    try:
        parts = urlsplit(value)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise ProviderError("invalid") from None
    if parts.scheme or parts.netloc:
        if parts.scheme != "https" or not host or not _AUTHORITY.fullmatch(parts.netloc) or port == 0:
            raise ProviderError("invalid")
        authority = f"[{host}]" if ":" in host else host
        if port not in (None, 443):
            authority += f":{port}"
        origin = "https://" + authority
    else:
        origin = None
    # Decode once, refuse alternate path separators, dot segments, parameters,
    # and double encoding. Keep reserved segment characters exactly as supplied.
    path = parts.path or ("/" if origin else "")
    if "//" in path or re.search(r"%(?![0-9A-Fa-f]{2})", path):
        raise ProviderError("invalid")
    canonical = []
    for segment in path.split("/"):
        raw = unquote_to_bytes(segment)
        if raw in (b".", b"..") or re.search(rb"[\x00-\x1f\x7f/\\%?#;]", raw):
            raise ProviderError("invalid")
        # Percent-encoded reserved characters have distinct URI semantics.
        if re.search(r"%(?:21|24|26|27|28|29|2a|2b|2c|3a|3d|40)", segment, re.I):
            raise ProviderError("invalid")
        canonical.append(quote(raw, safe="!$&'()*+,:=@-._~"))
    return origin, "/".join(canonical)


def parse_collection_url(value):
    origin, path = _url(value)
    if not origin:
        raise ProviderError("invalid")
    return origin, path


def _xml(data):
    depth = count = 0
    try:
        parser = SafeXML.iterparse(BytesIO(data), events=("start", "end"), forbid_dtd=True)
        for event, _ in parser:
            if event == "start":
                depth += 1
                count += 1
                if depth > 24 or count > 90000:
                    raise ProviderError("incomplete")
            else:
                depth -= 1
        return parser.root
    except (ET.ParseError, DefusedXmlException, ValueError, LookupError):
        raise ProviderError("incomplete") from None


def _text(node, tag):
    children = node.findall(tag)
    if len(children) != 1 or len(children[0]) or not children[0].text:
        raise ProviderError("incomplete")
    return children[0].text


def _status(node):
    status = _STATUS.fullmatch(_text(node, _D + "status"))
    if not status:
        raise ProviderError("incomplete")
    return int(status[1])


def _props(row):
    props = {}
    seen = set()
    parts = row.findall(_D + "propstat")
    if row.find(_D + "status") is not None or row.find(_D + "error") is not None or not parts:
        raise ProviderError("incomplete")
    for item in parts:
        status = _status(item)
        elements = item.findall(_D + "prop")
        if len(elements) != 1 or status not in (200, 404):
            raise ProviderError("denied" if status in (401, 403) else "incomplete")
        for prop in elements[0]:
            if prop.tag in seen:
                raise ProviderError("incomplete")
            seen.add(prop.tag)
            if status == 200:
                props[prop.tag] = prop
    return props


def _rights(props):
    result = set()
    acl = props.get(_D + "current-user-privilege-set")
    if acl is not None:
        for privilege in acl.findall(_D + "privilege"):
            if len(privilege) != 1:
                raise ProviderError("incomplete")
            result.add(privilege[0].tag)
    aggregate = _D + "all" in result
    write = aggregate or _D + "write" in result
    return {
        "read": aggregate or _D + "read" in result,
        "create": write or _D + "bind" in result,
        "update": write or _D + "write-content" in result,
        "delete": write or _D + "unbind" in result,
    }


def _strong(value):
    return value if isinstance(value, str) and len(value) <= 1024 and _ETAG.fullmatch(value) else None


def _token(value):
    if not isinstance(value, str) or not re.fullmatch(r"[!-~]{1,2048}", value):
        raise ProviderError("incomplete")
    return value


def _retry_after(value):
    if value and re.fullmatch(r"[0-9]{1,10}", value):
        return int(value)
    try:
        return max(0, int(parsedate_to_datetime(value).timestamp() - time.time()) + 1)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _end_exchange(sock):
    # A socket timeout alone resets on each byte, including during header parsing.
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


class CalDAVProvider:
    def __init__(self, collection_url, username, password, *, expected_principal=None):
        self._origin, path = parse_collection_url(collection_url)
        if not username or ":" in username or not password:
            raise ProviderError("invalid")
        self._path = path.rstrip("/") + "/"
        self._principal = expected_principal
        self._auth = "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode("ascii")

    def _path_for(self, href, *, principal=False):
        origin, path = _url(href)
        if origin is not None and origin != self._origin:
            raise ProviderError("invalid")
        if not path.startswith("/"):
            path = self._path + path
        if not principal and path.rstrip("/") != self._path.rstrip("/"):
            if not path.startswith(self._path) or "/" in path[len(self._path):]:
                raise ProviderError("invalid")
        return path

    def _member(self, href):
        path = self._path_for(href)
        if path.rstrip("/") == self._path.rstrip("/"):
            raise ProviderError("invalid")
        return path

    def new_href(self):
        return self._path + str(uuid.uuid4()) + ".ics"

    def _request(self, method, path, *, headers=None, body=None, authorize=None):
        # Paths are validated before credentials reach http.client. It has no
        # redirects, proxy discovery, authentication retries or cookie jar.
        if self._path_for(path) != path:
            raise ProviderError("invalid")
        host = urlsplit(self._origin)
        conn = http.client.HTTPSConnection(host.hostname, host.port, timeout=_TIMEOUT, context=https_context())
        conn.set_debuglevel(0)
        limit = _EVENT_BYTES if method == "GET" else _XML_BYTES
        write = method in ("PUT", "DELETE")
        trouble = "uncertain" if write else "unavailable"
        deadline = time.monotonic() + _TIMEOUT
        timer = None
        try:
            conn.connect()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ProviderError("unavailable")
            timer = Timer(remaining, _end_exchange, args=(conn.sock,))
            timer.daemon = True
            timer.start()
            if write and (not callable(authorize) or authorize() is not True):
                raise ProviderError("denied")
            if time.monotonic() >= deadline:
                if write:
                    # The callback may have journaled the request. No HTTP request has started.
                    raise WriteNotAppliedError("unavailable")
                raise ProviderError("unavailable")
            conn.request(method, path, body=body, headers={
                "Authorization": self._auth, "Accept-Encoding": "identity", **(headers or {}),
            })
            with conn.getresponse() as response:
                status = response.status
                if 300 <= status < 400:
                    raise ProviderError("invalid")
                if status in (401, 403) and not (method == "REPORT" and status == 403):
                    if write and status == 401:
                        raise WriteNotAppliedError("unauthorized")
                    raise ProviderError("unauthorized" if status == 401 else "denied")
                if status in (404, 410):
                    raise ProviderError("missing")
                if status in (409, 412, 423):
                    raise ProviderError("precondition")
                if status == 429 or (status == 503 and response.getheader("Retry-After")):
                    raise ProviderError("rate_limited", _retry_after(response.getheader("Retry-After")))
                expected = {"GET": (200,), "REPORT": (207, 403), "PROPFIND": (207,),
                            "PUT": (200, 201, 204), "DELETE": (200, 204)}
                if status not in expected[method]:
                    raise ProviderError(trouble)
                lengths = response.headers.get_all("Content-Length", [])
                transfer = response.getheader("Transfer-Encoding")
                if (response.getheader("Content-Encoding", "identity").lower() != "identity"
                        or response.getheader("Content-Range") is not None
                        or len(response.headers.get_all("Content-Type", [])) > 1
                        or (transfer and (transfer.lower() != "chunked" or lengths))
                        or (lengths and (len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0])
                                        or int(lengths[0]) > limit))):
                    raise ProviderError("uncertain" if write else "incomplete")
                data = bytearray()
                while len(data) <= limit:
                    if time.monotonic() >= deadline:
                        raise ProviderError(trouble)
                    chunk = response.read1(min(65536, limit + 1 - len(data)))
                    if not chunk:
                        break
                    data.extend(chunk)
                if len(data) > limit or (lengths and len(data) != int(lengths[0])):
                    raise ProviderError("uncertain" if write else "incomplete")
                if time.monotonic() >= deadline:
                    raise ProviderError(trouble)
                if status == 403:
                    # An ordinary ACL refusal is never an invalid-token reset.
                    error = _xml(bytes(data)) if data else None
                    if (error is not None and error.tag == _D + "error"
                            and error.find(_D + "valid-sync-token") is not None):
                        raise ProviderError("invalid_token")
                    raise ProviderError("denied")
                return response.headers, bytes(data)
        except (http.client.HTTPException, OSError, UnicodeError, ValueError):
            raise ProviderError(trouble) from None
        finally:
            if timer is not None:
                timer.cancel()
            conn.close()

    def _multistatus(self, method, path, request, depth):
        headers, body = self._request(method, path, headers={"Depth": str(depth), "Content-Type": "application/xml"},
                                      body=ET.tostring(request, encoding="utf-8"))
        if headers.get_content_type() not in ("application/xml", "text/xml"):
            raise ProviderError("incomplete")
        root = _xml(body)
        allowed = {_D + "response", _D + "responsedescription"}
        if method == "REPORT":
            allowed.add(_D + "sync-token")
        if (root.tag != _D + "multistatus" or any(child.tag not in allowed for child in root)
                or headers.get("Link") is not None):
            raise ProviderError("incomplete")
        if len(root.findall(_D + "response")) > _PAGE_ROWS:
            raise ProviderError("incomplete")
        return root

    def _propfind(self, path, names, depth=0):
        request = ET.Element(_D + "propfind")
        prop = ET.SubElement(request, _D + "prop")
        for name in names:
            ET.SubElement(prop, name)
        return self._multistatus("PROPFIND", path, request, depth).findall(_D + "response")

    def _one(self, path, names):
        rows = self._propfind(path, names)
        if len(rows) != 1:
            raise ProviderError("incomplete")
        href = self._path_for(_text(rows[0], _D + "href"))
        if href != path and not (path == self._path and href.rstrip("/") == path.rstrip("/")):
            raise ProviderError("incomplete")
        if rows[0].find(_D + "status") is not None:
            status = _status(rows[0])
            raise ProviderError({403: "denied", 404: "missing", 410: "missing"}.get(status, "incomplete"))
        return _props(rows[0])

    def discover(self):
        props = self._one(self._path, _COLLECTION_PROPS)
        kind = props.get(_D + "resourcetype")
        components = props.get(_C + "supported-calendar-component-set")
        if (kind is None or kind.find(_C + "calendar") is None or kind.find(_D + "collection") is None
                or (components is not None and components.find(f"{_C}comp[@name='VEVENT']") is None)):
            raise ProviderError("unsupported")
        rights = _rights(props)
        owner = props.get(_D + "current-user-principal")
        if not rights["read"] or owner is None or len(owner) != 1:
            raise ProviderError("denied")
        principal = self._origin + self._path_for(_text(owner, _D + "href"), principal=True)
        if self._principal is not None and self._principal != principal:
            raise ProviderError("denied")
        self._principal = principal
        reports = props.get(_D + "supported-report-set")
        sync = reports is not None and reports.find(f"{_D}supported-report/{_D}report/{_D}sync-collection") is not None
        return CalendarInfo(self._origin + self._path, principal, rights, sync)

    def inventory(self, token: str | None = None) -> Inventory:
        if self.discover().supports_sync:
            try:
                return self._sync(token)
            except ProviderError as error:
                if error.code != "invalid_token" or token is None:
                    raise
            self.discover()
            return self._sync(None)
        rows = self._propfind(self._path, (_D + "resourcetype", _D + "getetag"), depth=1)
        members = {}
        seen_self = False
        for row in rows:
            path = self._path_for(_text(row, _D + "href"))
            props = _props(row)
            kind = props.get(_D + "resourcetype")
            if kind is None:
                raise ProviderError("incomplete")
            if path.rstrip("/") == self._path.rstrip("/"):
                if seen_self or kind.find(_C + "calendar") is None or kind.find(_D + "collection") is None:
                    raise ProviderError("incomplete")
                seen_self = True
                continue
            if len(kind) or path in members:
                raise ProviderError("incomplete")
            etag = props.get(_D + "getetag")
            members[path] = _strong(etag.text if etag is not None else None)
        if not seen_self:
            raise ProviderError("incomplete")
        return Inventory(True, members, frozenset(), None)

    def _sync(self, token):
        full = token is None
        members = {}
        deleted = set()
        visited = {token} if token is not None else set()
        for _ in range(_MAX_PAGES):
            request = ET.Element(_D + "sync-collection")
            ET.SubElement(request, _D + "sync-token").text = _token(token) if token is not None else None
            ET.SubElement(request, _D + "sync-level").text = "1"
            prop = ET.SubElement(request, _D + "prop")
            ET.SubElement(prop, _D + "getetag")
            root = self._multistatus("REPORT", self._path, request, 0)
            next_token = _token(_text(root, _D + "sync-token"))
            more = False
            seen = set()
            for row in root.findall(_D + "response"):
                path = self._path_for(_text(row, _D + "href"))
                if path in seen:
                    raise ProviderError("incomplete")
                seen.add(path)
                if path.rstrip("/") == self._path.rstrip("/"):
                    if (more or _status(row) != 507
                            or row.find(f"{_D}error/{_D}number-of-matches-within-limits") is None):
                        raise ProviderError("incomplete")
                    more = True
                elif row.find(_D + "status") is not None:
                    if row.find(_D + "propstat") is not None or _status(row) != 404:
                        raise ProviderError("incomplete")
                    members.pop(path, None)
                    deleted.add(path)
                else:
                    etag = _props(row).get(_D + "getetag")
                    members[path] = _strong(etag.text if etag is not None else None)
                    deleted.discard(path)
            if len(members) + len(deleted) > _MAX_ROWS:
                raise ProviderError("incomplete")
            if next_token in visited and (next_token != token or seen):
                raise ProviderError("incomplete")
            if not more:
                return Inventory(full, members, frozenset(deleted), next_token)
            visited.add(next_token)
            token = next_token
        raise ProviderError("incomplete")

    def read(self, href) -> Resource:
        path = self._member(href)
        collection = self.discover()
        props = self._one(path, _MEMBER_PROPS)
        kind = props.get(_D + "resourcetype")
        if kind is None or len(kind):
            raise ProviderError("unsupported")
        rights = _rights(props)
        if not rights["read"]:
            raise ProviderError("denied")
        headers, body = self._request("GET", path, headers={"Accept": "text/calendar"})
        if headers.get_content_type() != "text/calendar":
            raise ProviderError("unsupported")
        try:
            _calendar_envelope(body)
        except (UnicodeError, ValueError):
            raise ProviderError("unsupported") from None
        etag = _strong(headers.get("ETag")) if len(headers.get_all("ETag", [])) == 1 else None
        property_etag = props.get(_D + "getetag")
        acl_etag = _strong(property_etag.text if property_etag is not None else None)
        if acl_etag and etag and acl_etag != etag:
            raise ProviderError("precondition")
        editable = bool(acl_etag and etag) and rights["update"] and is_editable_resource(body)
        caps = dict(collection.capabilities)
        caps["update"] &= editable
        caps["delete"] &= editable
        return Resource(path, body, etag, caps)

    def confirm_absent(self, href) -> bool:
        path = self._member(href)
        if path in self.inventory().members:
            return False
        try:
            self._request("GET", path, headers={"Accept": "text/calendar"})
        except ProviderError as error:
            if error.code != "missing":
                raise
            self.discover()
            return True
        return False

    def create(self, href, body: bytes, *, authorize: Callable[[], bool]):
        path = self._member(href)
        self._check_proposal(body)
        if not self.discover().capabilities["create"]:
            raise ProviderError("denied")
        self._mutate("PUT", path, {"If-None-Match": "*"}, body, authorize)

    def update(self, href, body: bytes, etag: str, *, authorize: Callable[[], bool]):
        self._check_proposal(body)
        current = self._writable(href, etag, "update")
        self._mutate("PUT", current.href, {"If-Match": etag}, body, authorize)

    def delete(self, href, etag: str, *, authorize: Callable[[], bool]):
        current = self._writable(href, etag, "delete")
        self._mutate("DELETE", current.href, {"If-Match": etag}, None, authorize)

    @staticmethod
    def _check_proposal(body):
        if not isinstance(body, bytes) or len(body) > _EVENT_BYTES or not is_editable_resource(body):
            raise ProviderError("unsupported")

    def _writable(self, href, etag, action):
        if not _strong(etag):
            raise ProviderError("precondition")
        current = self.read(href)
        if current.etag != etag:
            raise ProviderError("precondition")
        if not current.capabilities[action]:
            raise ProviderError("denied")
        return current

    def _mutate(self, method, path, headers, body, authorize):
        if body is not None:
            headers["Content-Type"] = "text/calendar; charset=utf-8"
        self._request(method, path, headers=headers, body=body, authorize=authorize)
