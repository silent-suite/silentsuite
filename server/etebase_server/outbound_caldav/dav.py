"""Private, grant-scoped CalDAV transport for published calendars."""

import asyncio
import base64
import binascii
import hashlib
import re
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import cached_property
from threading import BoundedSemaphore
from urllib.parse import urlsplit
from uuid import UUID
from xml.etree import ElementTree as ET

from django.conf import settings
from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import Response

from etebase_server.fastapi.request_limits import bounded_request, json_invalid_length, json_too_large

from . import dav_store
from .dav_ical import (
    MAX_ICAL_BYTES,
    UnsupportedTimeFilter,
    expand_booking,
    ical_utc,
    matches_time,
    overlaps,
    serve_full_calendar,
    validate_calendar,
)
from .dav_xml import (
    C,
    D,
    MAX_XML_BYTES,
    REPORTS,
    DavError,
    Properties,
    Report,
    error_response,
    missing_response,
    multistatus,
    parse_report,
    propfind_properties,
    property_value,
    resource_response,
)

router = APIRouter()
BASE = "/outbound-caldav/"
WELL_KNOWN = "/.well-known/caldav"
DAV_HEADERS = {"Cache-Control": "private, no-store", "Vary": "Authorization", "DAV": "1, calendar-access"}
CHALLENGE = {"WWW-Authenticate": 'Basic realm="SilentSuite CalDAV"'}
RETRY = {"Retry-After": "5"}
DISCOVERY_METHODS = ("OPTIONS", "PROPFIND")
COLLECTION_METHODS = (*DISCOVERY_METHODS, "REPORT")
OBJECT_METHODS = (*COLLECTION_METHODS, "GET", "HEAD")
WRITE_METHODS = ("PUT", "DELETE")
ROUTED_METHODS = [
    *OBJECT_METHODS, *WRITE_METHODS, "POST", "PATCH", "PROPPATCH", "MKCOL", "MKCALENDAR",
    "MOVE", "COPY", "ACL", "LOCK", "UNLOCK", "TRACE",
]
DISPLAY = {"full": "Shared calendar", "busy": "Busy", "bookings": "Bookings"}
WAIT_SECONDS = 10
POLL_SECONDS = 0.2
BODY_TIMEOUT_SECONDS = 5
WAITERS = BoundedSemaphore(8)

_RESOURCE_NAME = re.compile(r"[A-Za-z0-9._~-]{1,124}\.ics")
_ETAG = re.compile(r'"([!#-~]+)"')
_BASIC_PART = re.compile(r"[!-~]{1,128}")
FIRST_UTC = datetime(1, 1, 1, tzinfo=UTC)
LAST_UTC = datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC)


@dataclass(frozen=True)
class Resource:
    href: str
    ics: str
    etag: str
    interval: tuple[datetime, datetime] | None = None
    native_source: bool = False

    @cached_property
    def served_ics(self) -> str:
        return serve_full_calendar(self.ics) if self.native_source else self.ics


@dataclass(frozen=True)
class Scope:
    grant_id: str | UUID
    snapshot: dict

    @property
    def principal(self):
        return f"{BASE}principals/{self.grant_id}/"

    @property
    def home(self):
        return f"{BASE}calendars/{self.grant_id}/"

    @property
    def collections(self):
        return ("full",) if self.snapshot["mode"] == "full" else ("busy", "bookings")


@dataclass(frozen=True)
class Target:
    href: str
    kind: str
    collection: str | None = None
    name: str | None = None

    @property
    def is_object(self):
        return self.name is not None

    @property
    def methods(self):
        if self.is_object:
            return OBJECT_METHODS if self.collection == "busy" else (*OBJECT_METHODS, *WRITE_METHODS)
        return COLLECTION_METHODS if self.collection else DISCOVERY_METHODS


def valid_resource_name(href: str) -> bool:
    return _RESOURCE_NAME.fullmatch(href) is not None


def _header(request: Request, name: str) -> str | None:
    values = request.headers.getlist(name)
    if len(values) > 1:
        raise DavError(400)
    return values[0] if values else None


def _basic_auth(request: Request) -> tuple[str, str] | None:
    values = request.headers.getlist("authorization")
    if len(values) != 1 or len(values[0]) > 400:
        return None
    scheme, _, encoded = values[0].partition(" ")
    if scheme.lower() != "basic":
        return None
    try:
        credentials = base64.b64decode(encoded, validate=True).decode("ascii")
    except (ValueError, binascii.Error):
        return None
    username, _, password = credentials.partition(":")
    if _BASIC_PART.fullmatch(username) and _BASIC_PART.fullmatch(password):
        return username, password
    return None


def _target(scope: Scope, path: str) -> Target:
    if path == BASE:
        return Target(path, "base")
    if path == scope.principal:
        return Target(path, "principal")
    if path == scope.home:
        return Target(path, "home")
    for collection in scope.collections:
        prefix = f"{scope.home}{collection}/"
        if path == prefix:
            return Target(path, "calendar", collection)
        if path.startswith(prefix):
            name = path[len(prefix):]
            if valid_resource_name(name):
                return Target(path, "resource", collection, name)
    raise DavError(404)


async def _body(request: Request, limit: int) -> bytes:
    try:
        bounded = bounded_request(request, limit, json_too_large, json_invalid_length)
        async with asyncio.timeout(BODY_TIMEOUT_SECONDS):
            return await bounded.body()
    except HTTPException as error:
        raise DavError(error.status_code) from None
    except TimeoutError:
        raise DavError(408) from None
    except ClientDisconnect:
        raise DavError(400) from None


def _etag(value: str) -> str:
    return f'"{value}"'


def _write_conditions(request: Request) -> tuple[str | None, str | None]:
    if _header(request, "if") is not None:
        raise DavError(412)
    raw_match = _header(request, "if-match")
    raw_none = _header(request, "if-none-match")
    match = _ETAG.fullmatch(raw_match.strip()) if raw_match is not None and len(raw_match) <= 256 else None
    if raw_match is not None and match is None:
        raise DavError(412)
    if raw_none is not None and raw_none.strip() != "*":
        raise DavError(412)
    if raw_match is not None and raw_none is not None:
        raise DavError(412)
    return match[1] if match else None, "*" if raw_none is not None else None


def _http_write_result(result: dict) -> Response:
    status = result["status"]
    if status in (201, 204):
        headers = {"ETag": _etag(result["etag"])} if result.get("etag") else {}
        return Response(status_code=status, headers=headers)
    if status in (400, 403, 404, 405, 409, 412, 413, 415, 422, 428, 507):
        return Response(status_code=status)
    return Response(status_code=503, headers=RETRY)


async def _write(request: Request, scope: Scope, target: Target) -> Response:
    if target.collection == "busy":
        raise DavError(403, D + "need-privileges")
    if target.collection == "bookings" and target.name.lower().startswith("busy-"):
        raise DavError(403, C + "valid-calendar-object-resource")
    if_match, if_none = _write_conditions(request)
    uid = None
    ics = None
    if request.method == "PUT":
        media_type = _header(request, "content-type")
        if not media_type or media_type.split(";", 1)[0].strip().lower() != "text/calendar":
            raise DavError(415, C + "supported-calendar-data")
        try:
            ics = (await _body(request, MAX_ICAL_BYTES)).decode("utf-8")
        except UnicodeError:
            raise DavError(403, C + "valid-calendar-data") from None
        uid = await run_in_threadpool(validate_calendar, ics, booking=target.collection == "bookings")
        if uid is None:
            raise DavError(403, C + "valid-calendar-object-resource")
    if not WAITERS.acquire(blocking=False):
        return Response(status_code=503, headers=RETRY)
    try:
        wall_deadline = datetime.now(UTC) + timedelta(seconds=WAIT_SECONDS)
        deadline = time.monotonic() + WAIT_SECONDS
        result = await run_in_threadpool(
            dav_store.stage,
            scope.grant_id,
            target.collection,
            target.name,
            request.method,
            uid,
            ics,
            if_match,
            if_none,
            deadline=wall_deadline,
        )
        if result["status"] != 102:
            return _http_write_result(result)
        intent_id = result["intentId"]
        while (remaining := deadline - time.monotonic()) > 0:
            await asyncio.sleep(min(POLL_SECONDS, remaining))
            if time.monotonic() >= deadline:
                break
            result = await run_in_threadpool(dav_store.result, scope.grant_id, intent_id)
            if result["status"] != 102:
                return _http_write_result(result)
        # Reconcile with the durable receipt even if the request's local clock ran out.
        result = await run_in_threadpool(dav_store.result, scope.grant_id, intent_id, expire=True)
        return _http_write_result(result)
    finally:
        WAITERS.release()


def _busy_resource(identifier: str, first: datetime, last: datetime) -> Resource:
    uid = f"busy-{identifier}"
    ics = "\r\n".join((
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SilentSuite//Busy//EN",
        "BEGIN:VEVENT", f"UID:{uid}", "DTSTAMP:20000101T000000Z",
        f"DTSTART:{ical_utc(first)}", f"DTEND:{ical_utc(last)}", "SUMMARY:Busy",
        "END:VEVENT", "END:VCALENDAR", "",
    ))
    return Resource(f"{uid}.ics", ics, hashlib.sha256(ics.encode("ascii")).hexdigest(), (first, last))


def _busy_state(snapshot: dict) -> tuple[list[Resource], bool]:
    fallback = snapshot["fallbackId"]
    if snapshot["fresh"]:
        coverage_start = datetime.fromisoformat(snapshot["coverageStart"])
        coverage_end = datetime.fromisoformat(snapshot["coverageEnd"])
        resources = [
            _busy_resource(row["id"], datetime.fromisoformat(row["start"]), datetime.fromisoformat(row["end"]))
            for row in snapshot["busy"]
        ]
        if FIRST_UTC < coverage_start:
            resources.append(_busy_resource(f"{fallback}-before", FIRST_UTC, coverage_start))
        if coverage_end < LAST_UTC:
            resources.append(_busy_resource(f"{fallback}-after", coverage_end, LAST_UTC))
        return resources, True
    return [_busy_resource(fallback, FIRST_UTC, LAST_UTC)], False


def _members(scope: Scope, target: Target) -> tuple[dict[str, Resource], bool]:
    if target.collection == "busy":
        rows, fresh = _busy_state(scope.snapshot)
        return {row.href: row for row in rows}, fresh
    return {
        row["href"]: Resource(row["href"], row["ics"], row["etag"], native_source=target.collection == "full")
        for row in scope.snapshot["resources"]
    }, True


def _element_with_href(tag: str, href: str) -> ET.Element:
    element = ET.Element(tag)
    ET.SubElement(element, D + "href").text = href
    return element


def _properties(
    scope: Scope, target: Target, body: Resource | None = None, *, calendar_data: bool = False
):
    resource_type = ET.Element(D + "resourcetype")
    if not target.is_object:
        ET.SubElement(resource_type, D + "collection")
    if target.kind == "principal":
        ET.SubElement(resource_type, D + "principal")
    if target.kind == "calendar":
        ET.SubElement(resource_type, C + "calendar")
    privileges = ET.Element(D + "current-user-privilege-set")
    names = [D + "read"]
    if target.kind == "calendar" and target.collection != "busy":
        names.extend((D + "bind", D + "unbind"))
    if target.is_object and target.collection != "busy":
        names.append(D + "write-content")
    for name in names:
        ET.SubElement(ET.SubElement(privileges, D + "privilege"), name)
    values = {
        D + "resourcetype": resource_type,
        D + "current-user-principal": _element_with_href(D + "current-user-principal", scope.principal),
        D + "owner": _element_with_href(D + "owner", scope.principal),
        D + "current-user-privilege-set": privileges,
        D + "displayname": property_value(D + "displayname", DISPLAY.get(target.collection, "SilentSuite CalDAV")),
    }
    if target.kind == "principal":
        values[D + "principal-URL"] = _element_with_href(D + "principal-URL", scope.principal)
        values[C + "calendar-home-set"] = _element_with_href(C + "calendar-home-set", scope.home)
    if target.collection:
        report_set = ET.Element(D + "supported-report-set")
        for name in REPORTS:
            supported = ET.SubElement(report_set, D + "supported-report")
            ET.SubElement(ET.SubElement(supported, D + "report"), name)
        values[report_set.tag] = report_set
    if target.kind == "calendar":
        components = ET.Element(C + "supported-calendar-component-set")
        ET.SubElement(components, C + "comp", {"name": "VEVENT"})
        values[components.tag] = components
        data = ET.Element(C + "supported-calendar-data")
        ET.SubElement(data, C + "calendar-data", {"content-type": "text/calendar", "version": "2.0"})
        values[data.tag] = data
    if body is not None:
        values[D + "getetag"] = property_value(D + "getetag", _etag(body.etag))
        values[D + "getcontenttype"] = property_value(D + "getcontenttype", "text/calendar; charset=utf-8")
        values[D + "getcontentlength"] = property_value(D + "getcontentlength", str(len(body.served_ics.encode("utf-8"))))
        if calendar_data:
            values[C + "calendar-data"] = property_value(C + "calendar-data", body.served_ics)
    return values


def _object_target(target: Target, name: str) -> Target:
    return Target(target.href + name, "resource", target.collection, name)


def _row(scope: Scope, target: Target, props: Properties, resource: Resource | None = None, *, report=False):
    calendar_data = report and props.names is not None and C + "calendar-data" in props.names
    return resource_response(target.href, props, _properties(scope, target, resource, calendar_data=calendar_data))


def _propfind(
    scope: Scope, target: Target, members: dict[str, Resource], depth: str, properties: Properties
) -> Response:
    body = members.get(target.name)
    if target.is_object and body is None:
        raise DavError(404)

    def rows():
        yield _row(scope, target, properties, body)
        if depth == "1":
            if target.kind == "home":
                for collection in scope.collections:
                    calendar = Target(f"{scope.home}{collection}/", "calendar", collection)
                    yield _row(scope, calendar, properties)
            elif target.kind == "calendar":
                for resource in members.values():
                    yield _row(scope, _object_target(target, resource.href), properties, resource)

    return multistatus(rows())


def _canonical_href(value: str) -> str:
    if not value.isascii() or any(ch.isspace() for ch in value) or any(ch in value for ch in "%?#\\"):
        raise DavError(400)
    try:
        parts = urlsplit(value)
        if parts.scheme or parts.netloc:
            origin = urlsplit(settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN)
            if parts.scheme != "https" or parts.netloc.lower() != origin.netloc.lower():
                raise DavError(400)
        path = parts.path
        if not path.startswith(BASE) or not re.fullmatch(r"/[A-Za-z0-9/._~-]+", path):
            raise DavError(400)
        if any(segment in ("", ".", "..") for segment in path[1:].split("/")):
            raise DavError(400)
        return path
    except ValueError:
        raise DavError(400) from None


def _expanded_resource(resource: Resource, target: Target, snapshot: dict, props: Properties) -> Resource:
    if props.expand is None:
        return resource
    if target.collection == "busy" and overlaps(*resource.interval, *props.expand):
        return resource
    if target.collection == "bookings":
        ics = expand_booking(resource.ics, snapshot["zone"])
        if ics is not None and matches_time(ics, snapshot["zone"], *props.expand, [1]):
            return Resource(resource.href, ics, resource.etag)
    raise DavError(403, C + "supported-calendar-data")


def _multiget_rows(scope: Scope, target: Target, report: Report, members: dict[str, Resource], fresh: bool):
    paths = dict.fromkeys(_canonical_href(href) for href in report.hrefs)
    if target.is_object and list(paths) != [target.href]:
        raise DavError(400)
    if target.collection == "busy" and not fresh:
        # A query may have observed a fresh generation before this multiget.
        # Avoid a successful empty read that would imply its interval is free.
        prefix = target.href if not target.is_object else target.href.rsplit("/", 1)[0] + "/"
        fallback = next(iter(members))
        if any(path.startswith(prefix) and path.removeprefix(prefix) != fallback for path in paths):
            raise DavError(503)
    for path in paths:
        if target.is_object:
            resource = members.get(target.name)
            object_target = target
        else:
            name = path.removeprefix(target.href)
            resource = members.get(name) if path.startswith(target.href) and valid_resource_name(name) else None
            object_target = _object_target(target, name)
        if resource is None:
            yield missing_response(path)
        else:
            resource = _expanded_resource(resource, target, scope.snapshot, report.properties)
            yield _row(scope, object_target, report.properties, resource, report=True)


def _matches(resource: Resource, scope: Scope, start, end, budget) -> bool:
    if start is None and end is None:
        return True
    if resource.interval is not None:
        return overlaps(*resource.interval, start, end)
    try:
        return matches_time(
            resource.ics, scope.snapshot["zone"], start, end, budget, native_source=resource.native_source
        )
    except UnsupportedTimeFilter:
        raise DavError(403, C + "supported-filter") from None


def _query_rows(scope: Scope, target: Target, report: Report, members: dict[str, Resource], depth: str):
    budget = [10_000]
    if target.is_object:
        resource = members.get(target.name)
        if resource is None:
            raise DavError(404)
        resources = (resource,)
    else:
        resources = members.values() if depth == "1" else ()
    for resource in resources:
        if not _matches(resource, scope, *report.time_range, budget):
            continue
        object_target = target if target.is_object else _object_target(target, resource.href)
        resource = _expanded_resource(resource, target, scope.snapshot, report.properties)
        yield _row(scope, object_target, report.properties, resource, report=True)


def _report(
    scope: Scope, target: Target, members: dict[str, Resource], fresh: bool, depth: str, report: Report
) -> Response:
    if report.kind == REPORTS[1]:
        return multistatus(_multiget_rows(scope, target, report, members, fresh))
    return multistatus(_query_rows(scope, target, report, members, depth))


def _read_object(request: Request, resource: Resource) -> Response:
    etag = _etag(resource.etag)
    headers = {"ETag": etag}
    match = _header(request, "if-match")
    if match is not None and not (match.strip() == "*" or any(token.strip() == etag for token in match.split(","))):
        return Response(status_code=412)
    none_match = _header(request, "if-none-match")
    if none_match and (
        none_match.strip() == "*" or any(token.strip().removeprefix("W/") == etag for token in none_match.split(","))
    ):
        return Response(status_code=304, headers=headers)
    data = resource.served_ics.encode("utf-8")
    headers["Content-Length"] = str(len(data))
    return Response(data if request.method == "GET" else b"", headers=headers, media_type="text/calendar; charset=utf-8")


async def _dispatch(request: Request) -> Response:
    path = request.scope["path"]
    raw_path = request.scope.get("raw_path")
    if request.url.scheme != "https":
        raise DavError(404)
    if request.scope["query_string"] or (raw_path is not None and raw_path != path.encode("utf-8")):
        raise DavError(404)
    if path == WELL_KNOWN:
        if request.method in ("GET", "HEAD", "OPTIONS", "PROPFIND"):
            return Response(status_code=307, headers={"Location": BASE})
        return Response(status_code=405, headers={"Allow": "GET, HEAD, OPTIONS, PROPFIND"})

    credentials = _basic_auth(request)
    grant_id = await run_in_threadpool(dav_store.authenticate, *credentials) if credentials else None
    if grant_id is None:
        return Response(status_code=401, headers=CHALLENGE)
    # Finish any client-controlled body read before checking freshness and
    # taking a copy. A slow XML upload must not extend an old read decision.
    method = request.method
    properties = None
    report = None
    xml_error = None
    depth = "0"
    if method in ("PROPFIND", "REPORT"):
        try:
            depth = _header(request, "depth") or ("0" if method == "REPORT" else "infinity")
            if depth not in ("0", "1"):
                raise DavError(403, D + "propfind-finite-depth")
            body = await _body(request, MAX_XML_BYTES)
            if method == "PROPFIND":
                properties = await run_in_threadpool(propfind_properties, body)
            else:
                report = await run_in_threadpool(parse_report, body)
        except DavError as error:
            xml_error = error
    snapshot = await run_in_threadpool(dav_store.snapshot, grant_id)
    if snapshot is None:
        raise DavError(404)
    scope = Scope(grant_id, snapshot)
    target = _target(scope, BASE if path == BASE.rstrip("/") else path)
    stale_full = target.collection == "full" and not snapshot["fresh"]
    if method in WRITE_METHODS and target.is_object:
        try:
            return await _write(request, scope, target)
        except DavError:
            if not stale_full:
                raise
            return Response(status_code=503, headers=RETRY)
    if stale_full:
        return Response(status_code=503, headers=RETRY)
    if method not in target.methods:
        return Response(status_code=405, headers={"Allow": ", ".join(target.methods)})
    if xml_error is not None:
        raise xml_error
    members, fresh = _members(scope, target) if target.collection else ({}, True)
    if method == "OPTIONS":
        if target.is_object and target.name not in members:
            raise DavError(404)
        return Response(status_code=200, headers={"Allow": ", ".join(target.methods)})
    if properties is not None:
        return await run_in_threadpool(_propfind, scope, target, members, depth, properties)
    if report is not None:
        return await run_in_threadpool(_report, scope, target, members, fresh, depth, report)
    resource = members.get(target.name)
    if resource is None:
        raise DavError(404)
    return _read_object(request, resource)


@router.api_route(WELL_KNOWN, methods=ROUTED_METHODS, include_in_schema=False)
@router.api_route(BASE.rstrip("/"), methods=ROUTED_METHODS, include_in_schema=False)
@router.api_route(BASE + "{path_info:path}", methods=ROUTED_METHODS, include_in_schema=False)
async def dav(request: Request) -> Response:
    try:
        response = await _dispatch(request)
    except DavError as error:
        response = error_response(error)
    for header, value in DAV_HEADERS.items():
        response.headers[header] = value
    if response.status_code == 503:
        response.headers.update(RETRY)
    if request.method == "HEAD":
        response.body = b""
    return response
