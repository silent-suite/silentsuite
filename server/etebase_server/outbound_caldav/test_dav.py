"""Recipient HTTP fixtures with the persistence adapter replaced at its boundary."""

import hashlib
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from threading import Event, Lock
from xml.etree import ElementTree as ET

import pytest
from fastapi import FastAPI

from . import dav, rate_limit
from .dav_ical import MAX_ICAL_BYTES, booking_interval, serve_full_calendar, validate_calendar
from .dav_xml import C, D

FULL_ID = "bf18609f-7a13-4c54-880b-d108acefecc1"
SCHEDULER_ID = "069ae69a-8081-447c-9e03-b28f22cac5aa"
BUSY_ID = "af6334da-d30f-47e3-bf06-cdd72a994c73"
FALLBACK_ID = "5cff1350-fad3-4922-80f3-6cd8293a2674"
BASE = "/outbound-caldav/"
HOME = BASE + "calendars/"
FULL = f"{HOME}{FULL_ID}/full/"
BUSY = f"{HOME}{SCHEDULER_ID}/busy/"
BOOKINGS = f"{HOME}{SCHEDULER_ID}/bookings/"
ORIGIN = "https://dav.example.test"
CREDENTIALS = {"full": ("full_fixture", "fixture"), "scheduler": ("scheduler_fixture", "fixture")}
NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"'


def ical(uid="fixture-event", dtstart="20261208T100000Z", extra="SUMMARY:Réunion <&> fixture"):
    return "\r\n".join((
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
        "BEGIN:VEVENT", f"UID:{uid}", "DTSTAMP:20261101T120000Z",
        f"DTSTART:{dtstart}", "DURATION:PT1H", extra, "END:VEVENT", "END:VCALENDAR", "",
    ))


def stored(href, ics):
    return {"href": href, "uid": "fixture-event", "ics": ics, "etag": hashlib.sha256(ics.encode()).hexdigest()}


class Store:
    def __init__(self):
        shared = {"fresh": True, "zone": "UTC", "fallbackId": FALLBACK_ID}
        self.snapshots = {
            FULL_ID: {
                **shared,
                "mode": "full",
                "resources": [stored("detail.ics", ical())],
                "busy": [],
            },
            SCHEDULER_ID: {
                **shared,
                "mode": "scheduler",
                "coverageStart": "2026-12-01T00:00:00Z",
                "coverageEnd": "2027-06-01T00:00:00Z",
                "resources": [stored("booking.ics", ical("scheduler-booking"))],
                "busy": [{"id": BUSY_ID, "start": "2026-12-08T10:00:00Z", "end": "2026-12-08T11:00:00Z"}],
            },
        }
        self.calls = []
        self.pending = {}
        self.events = []
        self.lock = Lock()
        self.staged = Event()
        self.release = Event()
        self.auto_commit = True
        self.fail_stage = False
        self.receipts = {}

    def authenticate(self, username, password):
        return {
            CREDENTIALS["full"]: FULL_ID,
            CREDENTIALS["scheduler"]: SCHEDULER_ID,
        }.get((username, password))

    def snapshot(self, grant_id):
        return self.snapshots.get(grant_id)

    def resources(self, grant_id, collection):
        snapshot = self.snapshots[grant_id]
        if "resourcesBySource" in snapshot:
            index = int(collection.rsplit("-", 1)[1]) - 1
            return snapshot["resourcesBySource"].setdefault(index, [])
        return snapshot["resources"]

    def stage(self, grant_id, collection, href, method, uid, ics, if_match, if_none, *, deadline):
        assert deadline > datetime.now(UTC)
        args = (grant_id, collection, href, method, uid, ics, if_match, if_none)
        with self.lock:
            self.calls.append(args)
            if args in self.receipts:
                return self.receipts[args]
            if self.fail_stage or not self.snapshots[grant_id]["fresh"]:
                return {"status": 503}
            resources = self.resources(grant_id, collection)
            current = next((resource for resource in resources if resource["href"] == href), None)
            if current is not None and if_match is None:
                return {"status": 412 if if_none else 428}
            if if_match is not None and (current is None or if_match != current["etag"]):
                return {"status": 412}
            if method == "DELETE" and current is None:
                return {"status": 404}
            intent_id = str(len(self.calls))
            self.pending[intent_id] = (args, deadline)
            if len(self.pending) == 8:
                self.staged.set()
            return {"status": 102, "intentId": intent_id}

    def result(self, grant_id, intent_id, expire=False):
        with self.lock:
            self.events.append((intent_id, expire))
            args, deadline = self.pending[intent_id]
            assert args[0] == grant_id
            if expire and not self.release.is_set():
                assert datetime.now(UTC) >= deadline
                self.pending.pop(intent_id)
                return {"status": 503}
            if not self.auto_commit and not self.release.is_set():
                return {"status": 102}
            self.pending.pop(intent_id)
            _, collection, href, method, uid, ics, if_match, _ = args
            resources = self.resources(grant_id, collection)
            resources[:] = [resource for resource in resources if resource["href"] != href]
            outcome = {"status": 204}
            if method == "PUT":
                resource = {**stored(href, ics), "uid": uid}
                resources.append(resource)
                outcome = {"status": 204 if if_match else 201, "etag": resource["etag"]}
            self.receipts[args] = outcome
            return outcome


@pytest.fixture
def wire(monkeypatch, settings):
    # The pinned TLS fixture runs without TestClient dependencies.
    from fastapi.testclient import TestClient

    store = Store()
    settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = ORIGIN
    monkeypatch.setattr(dav, "dav_store", store)
    monkeypatch.setattr(dav, "POLL_SECONDS", 0.005)
    monkeypatch.setattr(rate_limit, "local_buckets", rate_limit.LocalBuckets())
    monkeypatch.setattr(rate_limit.redisw, "redis_uri", None)
    app = FastAPI()
    app.include_router(dav.router)

    @app.get("/native-read")
    def native_read():
        return {"ok": True}

    return TestClient(app, base_url=ORIGIN), store


@pytest.fixture
def mixed_wire(wire):
    client, store = wire
    store.snapshots[FULL_ID].update(kinds=["events", "tasks", "contacts", "notes"], resourcesBySource={})
    return client, store


def request(client, method, path, *, account="scheduler", depth=None, body=None, headers=None):
    outgoing = dict(headers or {})
    if depth is not None:
        outgoing["Depth"] = depth
    return client.request(method, path, auth=CREDENTIALS[account], headers=outgoing, content=body)


def propfind(client, path, props, *, depth="0", account="scheduler"):
    return request(
        client, "PROPFIND", path, account=account, depth=depth,
        body=f"<d:propfind {NS}><d:prop>{props}</d:prop></d:propfind>",
    )


def calendar_query(
    client, path, *, start="20261208T095900Z", end="20261208T110100Z",
    time_range=True, account="scheduler", tsdav=False, expand_pass=None,
):
    attrs = (f' start="{start}"' if start else "") + (f' end="{end}"' if end else "")
    timerange = f"<c:time-range{attrs}/>" if time_range else ""
    if tsdav:
        vevent = '<c:comp-filter name="VEVENT"/>' + timerange
    else:
        vevent = f'<c:comp-filter name="VEVENT">{timerange}</c:comp-filter>'
    props = "<d:getetag/><c:calendar-data/>"
    if expand_pass == "etag":
        props = f"<d:getetag><c:expand{attrs}/></d:getetag>"
    if expand_pass == "data":
        props = f"<d:getetag/><c:calendar-data><c:expand{attrs}/></c:calendar-data>"
    return request(
        client, "REPORT", path, account=account, depth="1",
        body=f'<c:calendar-query {NS}><d:prop>{props}</d:prop>'
        f'<c:filter><c:comp-filter name="VCALENDAR">{vevent}</c:comp-filter></c:filter></c:calendar-query>',
    )


def multiget(client, path, *hrefs, account="scheduler"):
    href_elements = "".join(f"<d:href>{href}</d:href>" for href in hrefs)
    return request(
        client, "REPORT", path, account=account, depth="1",
        body=f"<c:calendar-multiget {NS}><d:prop><d:getetag/><c:calendar-data/></d:prop>"
        f"{href_elements}</c:calendar-multiget>",
    )


def rows(response):
    assert response.status_code == 207
    return {element.findtext(D + "href"): element for element in ET.fromstring(response.content)}


def property_values(row):
    return {
        prop.tag: prop
        for result in row.findall(D + "propstat")
        if result.findtext(D + "status") == "HTTP/1.1 200 OK"
        for prop in result.find(D + "prop")
    }


def write(client, method, path, *, body=None, headers=None, account="full"):
    outgoing = dict(headers or {})
    if method == "PUT":
        outgoing["Content-Type"] = "text/calendar; charset=utf-8"
    return request(client, method, path, body=body, headers=outgoing, account=account)


def test_tsdav_discovery_only_lists_authenticated_calendars(wire):
    client, store = wire
    # Explicit manual redirect, as used by the pinned client.
    redirect = client.request("PROPFIND", "/.well-known/caldav", follow_redirects=False)
    assert redirect.status_code == 307 and redirect.headers["location"] == BASE
    denied = client.request("PROPFIND", BASE, headers={"Authorization": "Token fixture", "Depth": "0"})
    assert denied.status_code == 401 and denied.headers["www-authenticate"].startswith("Basic ")
    base = property_values(rows(propfind(client, BASE, "<d:current-user-principal/>"))[BASE])
    principal = base[D + "current-user-principal"].findtext(D + "href")
    info = property_values(rows(propfind(client, principal, "<c:calendar-home-set/>"))[principal])
    home = info[C + "calendar-home-set"].findtext(D + "href")
    props = "<d:displayname/><d:resourcetype/><c:supported-calendar-component-set/><d:sync-token/>"
    discovered = rows(propfind(client, home, props, depth="1"))
    assert set(discovered) == {home, BUSY, BOOKINGS}
    assert property_values(discovered[BOOKINGS])[D + "displayname"].text == "Bookings"
    assert property_values(discovered[BUSY])[C + "supported-calendar-component-set"][0].attrib == {"name": "VEVENT"}
    assert "404 Not Found" in ET.tostring(discovered[BUSY], encoding="unicode")
    reports = rows(propfind(client, BUSY, "<d:supported-report-set/><d:current-user-privilege-set/>"))[BUSY]
    report_set = property_values(reports)[D + "supported-report-set"]
    assert {node[0][0].tag for node in report_set} == {C + "calendar-query", C + "calendar-multiget"}
    assert reports.find(f".//{D}write-content") is None
    assert request(client, "OPTIONS", BUSY).headers["dav"] == "1, calendar-access"
    for path in (FULL, FULL + "detail.ics", f"{BASE}principals/{FULL_ID}/", f"{HOME}{FULL_ID}/"):
        assert request(client, "PROPFIND", path, depth="0").status_code == 404
    assert request(client, "GET", BUSY + f"busy-{BUSY_ID}.ics", account="full").status_code == 404
    del store.snapshots[SCHEDULER_ID]
    assert request(client, "PROPFIND", BASE, depth="0").status_code == 404


def test_tsdav_busy_query_two_pass_expand_and_multiget(wire):
    client, store = wire
    href = f"{BUSY}busy-{BUSY_ID}.ics"
    first = rows(calendar_query(client, BUSY, tsdav=True, expand_pass="etag"))
    assert set(first) == {href}
    etag = property_values(first[href])[D + "getetag"].text
    second_pass = calendar_query(client, BUSY, tsdav=True, expand_pass="data")
    second = property_values(rows(second_pass)[href])
    body = second[C + "calendar-data"].text
    assert "SUMMARY:Busy\r\n" in body
    for private in ("fixture-event", "Réunion", "scheduler-booking", FULL_ID, "ORGANIZER", "TZID"):
        assert private not in second_pass.text
    assert second[D + "getetag"].text == etag
    assert set(rows(calendar_query(client, BUSY, start="20261208T110000Z", end="20261208T120000Z"))) == set()
    nested = rows(multiget(client, BUSY, ORIGIN + href, BUSY + "missing.ics", FULL + "detail.ics"))
    assert property_values(nested[href])[C + "calendar-data"].text == body
    assert nested[FULL + "detail.ics"].findtext(D + "status") == "HTTP/1.1 404 Not Found"
    assert nested[BUSY + "missing.ics"].findtext(D + "status") == "HTTP/1.1 404 Not Found"
    outside = rows(calendar_query(client, BUSY, start="20270601T000000Z", end="20270601T010000Z"))
    after = f"{BUSY}busy-{FALLBACK_ID}-after.ics"
    assert set(outside) == {after}
    assert "DTSTART:20270601T000000Z" in property_values(outside[after])[C + "calendar-data"].text

    store.snapshots[SCHEDULER_ID]["fresh"] = False
    unknown = f"{BUSY}busy-{FALLBACK_ID}.ics"
    assert set(rows(calendar_query(client, BUSY, tsdav=True, expand_pass="data"))) == {unknown}
    assert set(rows(multiget(client, BUSY, unknown))) == {unknown}
    interrupted = multiget(client, BUSY, href)
    assert interrupted.status_code == 503 and interrupted.headers["retry-after"]
    for method in ("PUT", "DELETE"):
        assert write(client, method, href, account="scheduler", body=ical()).status_code == 403
    assert store.calls == []


# Captured from tsdav 2.0.3 fetchCalendarObjects with the UID href supplied
# by Cal.diy getEventsByUID. The href is the only substituted value.
TSDAV_UID_MULTIGET = """<?xml version="1.0" encoding="utf-8"?>
<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <d:href>{href}</d:href>
  <c:filter/>
  <c:timezone/>
</c:calendar-multiget>"""


def test_tsdav_uid_lookup_before_update_and_delete(wire):
    client, store = wire
    busy_href = BUSY + "booking.ics"
    booking_href = BOOKINGS + "booking.ics"
    original = store.snapshots[SCHEDULER_ID]["resources"][0]
    changed = ical("scheduler-booking", dtstart="20261208T130000Z")

    for method, expected_ics in (("PUT", original["ics"]), ("DELETE", changed)):
        miss = request(client, "REPORT", BUSY, depth="1", body=TSDAV_UID_MULTIGET.format(href=busy_href))
        miss_row = rows(miss)[busy_href]
        assert miss_row.findtext(D + "status") == "HTTP/1.1 404 Not Found"
        assert miss_row.find(D + "propstat") is None

        hit = request(client, "REPORT", BOOKINGS, depth="1", body=TSDAV_UID_MULTIGET.format(href=booking_href))
        booking = property_values(rows(hit)[booking_href])
        assert booking[C + "calendar-data"].text == expected_ics
        etag = booking[D + "getetag"].text
        assert etag == f'"{hashlib.sha256(expected_ics.encode()).hexdigest()}"'
        commit = write(
            client, method, booking_href, account="scheduler", headers={"If-Match": etag},
            body=changed if method == "PUT" else None,
        )
        assert commit.status_code == 204
        assert store.calls[-1][6] == etag.strip('"')

    assert request(client, "GET", booking_href).status_code == 404


def test_tsdav_multiget_placeholders_preserve_scope_and_property_validation(wire, monkeypatch):
    client, store = wire
    booking_href = BOOKINGS + "booking.ics"
    private_href = FULL + "detail.ics"
    private_body = TSDAV_UID_MULTIGET.format(href=private_href)
    scoped = rows(request(client, "REPORT", BOOKINGS, depth="1", body=private_body))
    assert scoped[private_href].findtext(D + "status") == "HTTP/1.1 404 Not Found"
    assert scoped[private_href].find(D + "propstat") is None
    assert request(client, "REPORT", FULL, depth="1", body=private_body).status_code == 404

    cross_origin = TSDAV_UID_MULTIGET.format(href="https://another.example.test" + booking_href)
    assert request(client, "REPORT", BOOKINGS, depth="1", body=cross_origin).status_code == 400
    body = TSDAV_UID_MULTIGET.format(href=booking_href)
    unknown_prop = body.replace("<d:getetag/>", "<d:unknown/>")
    response = rows(request(client, "REPORT", BOOKINGS, depth="1", body=unknown_prop))[booking_href]
    assert response.find(f".//{D}unknown") is not None
    assert "HTTP/1.1 404 Not Found" in [node.text for node in response.iter(D + "status")]
    invalid_prop = body.replace("<d:getetag/>", "<d:getetag bad='1'/>")
    assert request(client, "REPORT", BOOKINGS, depth="1", body=invalid_prop).status_code == 400

    href_element = f"<d:href>{booking_href}</d:href>"
    assert request(client, "REPORT", BOOKINGS, depth="1", body=body.replace(href_element, "")).status_code == 400
    monkeypatch.setattr("etebase_server.outbound_caldav.dav_xml.MAX_MULTIGET", 1)
    repeated = body.replace(href_element, 2 * href_element)
    assert request(client, "REPORT", BOOKINGS, depth="1", body=repeated).status_code == 400

    store.snapshots[SCHEDULER_ID]["fresh"] = False
    busy_body = TSDAV_UID_MULTIGET.format(href=BUSY + "booking.ics")
    assert request(client, "REPORT", BUSY, depth="1", body=busy_body).status_code == 503


@pytest.mark.parametrize(("element", "replacement"), (
    ("<c:filter/>", "<c:filter><c:comp-filter name='VCALENDAR'/></c:filter>"),
    ("<c:timezone/>", "<c:timezone>BEGIN:VCALENDAR</c:timezone>"),
    ("<c:timezone/>", "<c:timezone bad='1'/>"),
    ("<c:timezone/>", ""),
    ("<c:filter/>", "<c:filter/><c:filter/>"),
))
def test_multiget_still_rejects_other_filters_and_timezones(wire, element, replacement):
    client, _ = wire
    body = TSDAV_UID_MULTIGET.format(href=BOOKINGS + "booking.ics").replace(element, replacement)
    response = request(client, "REPORT", BOOKINGS, depth="1", body=body)
    assert response.status_code == 403
    assert ET.fromstring(response.content)[0].tag == C + "supported-filter"


def test_raw_full_object_crud_and_exact_retry(wire):
    client, store = wire
    detail = FULL + "detail.ics"
    get = request(client, "GET", detail, account="full")
    assert get.content.decode() == ical()
    assert get.headers["cache-control"] == "private, no-store"
    assert get.headers["vary"] == "Authorization"
    etag = get.headers["etag"]
    assert request(client, "GET", detail, account="full", headers={"If-None-Match": f"W/{etag}"}).status_code == 304
    head = request(client, "HEAD", detail, account="full")
    assert head.content == b"" and head.headers["content-length"] == str(len(get.content))
    result = rows(multiget(client, FULL, detail, account="full"))
    assert property_values(result[detail])[C + "calendar-data"].text == ical()

    new = FULL + "new.ics"
    original = ical("new-event")
    assert write(client, "PUT", new, body=original, headers={"If-Match": "*"}).status_code == 412
    created = write(client, "PUT", new, body=original, headers={"If-None-Match": "*"})
    assert created.status_code == 201 and created.headers["etag"]
    assert store.calls[-1] == (FULL_ID, "full", "new.ics", "PUT", "new-event", original, None, "*")
    changed = ical("new-event", extra="SUMMARY:Changed")
    assert write(client, "PUT", new, body=changed).status_code == 428
    old_tag = created.headers["etag"]
    assert write(client, "PUT", new, body=changed, headers={"If-Match": 'W/' + old_tag}).status_code == 412
    updated = write(client, "PUT", new, body=changed, headers={"If-Match": old_tag})
    assert updated.status_code == 204 and updated.headers["etag"] != old_tag
    assert request(client, "GET", new, account="full").content.decode() == changed

    store.snapshots[FULL_ID]["fresh"] = False
    replayed = write(client, "PUT", new, body=changed, headers={"If-Match": old_tag})
    assert replayed.status_code == 204 and replayed.headers["etag"] == updated.headers["etag"]
    assert write(client, "PUT", new, body=original).status_code == 503
    store.snapshots[FULL_ID]["fresh"] = True
    assert write(client, "DELETE", new, headers={"If-Match": old_tag}).status_code == 412
    assert write(client, "DELETE", new, headers={"If-Match": updated.headers["etag"]}).status_code == 204
    assert request(client, "GET", new, account="full").status_code == 404


def test_stale_full_masks_reads_even_under_conditionals(wire):
    client, store = wire
    store.snapshots[FULL_ID]["fresh"] = False
    discovered = propfind(client, f"{HOME}{FULL_ID}/", "<d:resourcetype/>", depth="1", account="full")
    assert FULL in rows(discovered)
    for response in (
        propfind(client, FULL, "<d:resourcetype/>", account="full"),
        calendar_query(client, FULL, account="full"),
        request(client, "GET", FULL + "detail.ics", account="full", headers={"If-None-Match": "*"}),
        request(client, "HEAD", FULL + "detail.ics", account="full", headers={"If-None-Match": "*"}),
        write(client, "PUT", FULL + "detail.ics", body=ical()),
        write(client, "DELETE", FULL + "detail.ics", headers={"If-Match": '"prior"'}),
    ):
        assert response.status_code == 503 and response.headers["retry-after"]
        assert response.content == b""


def test_raw_full_resource_preserves_nested_and_folded_content(wire):
    client, _ = wire
    raw = ical("extended", extra="\r\n".join((
        "SUMMARY:Ä private <text> & a long",
        "  folded line", "DESCRIPTION:Canary", "X-EXAMPLE;X-TEXT=\"quoted:with;delimiters\":kept",
        "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Fixture alarm", "END:VALARM",
    )))
    href = FULL + "extended.ics"
    assert write(client, "PUT", href, body=raw).status_code == 201
    assert request(client, "GET", href, account="full").content.decode() == raw
    report = rows(multiget(client, FULL, href, account="full"))
    assert property_values(report[href])[C + "calendar-data"].text == raw


def test_native_web_calendar_preserves_source_and_serves_a_stable_stamp(wire):
    client, store = wire
    raw = "\r\n".join((
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SilentSuite//EN",
        "BEGIN:VEVENT", "UID:native-event", "DTSTART:20261208T100000Z", "DTEND:20261208T110000Z",
        "SUMMARY:Native event", "LAST-MODIFIED:20261101T120000Z", "END:VEVENT", "END:VCALENDAR",
    ))
    expected = raw.replace("BEGIN:VEVENT\r\n", "BEGIN:VEVENT\r\nDTSTAMP:20261101T120000Z\r\n")
    assert validate_calendar(raw, native_source=True) == "native-event"
    assert validate_calendar(raw) is None
    assert validate_calendar(expected) == "native-event"
    assert validate_calendar(expected.replace("DTSTAMP:20261101T120000Z", "DTSTAMP:invalid"), native_source=True) is None
    assert serve_full_calendar(raw) == serve_full_calendar(expected) == expected
    assert serve_full_calendar(raw.replace("\r\n", "\n")) == expected.replace("\r\n", "\n")

    object_name = "native.ics"
    href = FULL + object_name
    resource = {**stored(object_name, expected), "ics": raw, "uid": "native-event"}
    store.snapshots[FULL_ID]["resources"] = [resource]
    found = request(client, "GET", href, account="full")
    assert found.content == expected.encode()
    assert found.headers["etag"] == f'"{hashlib.sha256(found.content).hexdigest()}"'
    assert request(client, "HEAD", href, account="full").headers["content-length"] == str(len(found.content))
    results = rows(calendar_query(client, FULL, account="full"))
    assert property_values(results[href])[C + "calendar-data"].text == expected
    assert property_values(results[href])[D + "getetag"].text == found.headers["etag"]
    result = rows(multiget(client, FULL, href, account="full"))
    assert property_values(result[href])[C + "calendar-data"].text == expected
    assert store.snapshots[FULL_ID]["resources"][0]["ics"] == raw
    assert write(client, "PUT", FULL + "recipient.ics", body=raw).status_code == 403
    assert store.calls == []


def test_bookings_are_writable_and_busy_namespace_is_reserved(wire):
    client, store = wire
    for href, uid in (("busy-segment.ics", "ok"), ("booking2.ics", "BUSY-uid")):
        denied = write(client, "PUT", BOOKINGS + href, body=ical(uid), account="scheduler")
        assert denied.status_code == 403
    assert store.calls == []
    path = BOOKINGS + "booking2.ics"
    created = write(client, "PUT", path, body=ical("offered"), account="scheduler", headers={"If-None-Match": "*"})
    assert created.status_code == 201
    assert store.calls[-1][1] == "bookings"
    expanded = rows(calendar_query(client, BOOKINGS, tsdav=True, expand_pass="data"))
    assert path in expanded
    event = property_values(expanded[path])[C + "calendar-data"].text
    assert "UID:offered" in event and "DTEND:20261208T110000Z" in event
    assert "offered" not in calendar_query(client, BUSY).text


def test_final_booking_decision_answers_without_waiting(wire, monkeypatch):
    client, store = wire
    decisions = []

    def decide(*args, deadline):
        decisions.append(args)
        return {"status": 201, "etag": "synthetic-decided"}

    monkeypatch.setattr(store, "stage", decide)
    path = BOOKINGS + "decided.ics"
    created = write(client, "PUT", path, body=ical("decided"), account="scheduler", headers={"If-None-Match": "*"})
    assert (created.status_code, created.headers["etag"]) == (201, '"synthetic-decided"')
    assert len(decisions) == 1 and store.events == []
    monkeypatch.setattr(store, "stage", lambda *args, deadline: {"status": 409})
    assert write(client, "PUT", path, body=ical("decided"), account="scheduler").status_code == 409
    assert store.events == []


def test_recurrence_matching_and_unsupported_filters(wire):
    client, store = wire
    ics = ical(extra="RRULE:FREQ=DAILY;COUNT=4\r\nEXDATE:20261209T100000Z")
    moved = "\r\n".join((
        "BEGIN:VEVENT", "UID:fixture-event", "RECURRENCE-ID:20261210T100000Z", "DTSTAMP:20261101T120000Z",
        "DTSTART:20261220T100000Z", "DURATION:PT1H", "END:VEVENT", "",
    ))
    ics = ics.replace("END:VCALENDAR", moved + "END:VCALENDAR")
    href = FULL + "recurring.ics"
    store.snapshots[FULL_ID]["resources"] = [stored("recurring.ics", ics)]
    for day, expected in ((9, False), (10, False), (11, True), (20, True)):
        response = calendar_query(
            client, FULL, start=f"202612{day:02d}T103000Z", end=f"202612{day:02d}T113000Z", account="full",
        )
        assert (href in rows(response)) is expected
    unsupported = ics.replace("FREQ=DAILY;COUNT=4", "FREQ=YEARLY;BYWEEKNO=50")
    store.snapshots[FULL_ID]["resources"] = [stored("recurring.ics", unsupported)]
    rejected = calendar_query(client, FULL, start="20271211T103000Z", end=None, account="full")
    assert rejected.status_code == 403 and ET.fromstring(rejected.content)[0].tag == C + "supported-filter"
    assert rows(multiget(client, FULL, href, account="full"))


@pytest.mark.parametrize(("seed", "rule", "hit", "miss"), (
    ("20261207T100000Z", "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4", "20261216", "20261221"),
    ("20260131T100000Z", "FREQ=MONTHLY;BYMONTHDAY=-1", "20260228", "20260330"),
    ("20260113T100000Z", "FREQ=MONTHLY;BYDAY=2TU", "20260210", "20260217"),
    ("20260113T100000Z", "FREQ=YEARLY;BYMONTH=1;BYDAY=2TU", "20270112", "20270113"),
    ("20240229T100000Z", "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "20280229", "20270228"),
))
def test_ordinary_series_match_and_keep_other_events_visible(wire, seed, rule, hit, miss):
    client, store = wire
    recurring = ical("ordinary-series", dtstart=seed, extra=f"RRULE:{rule}")
    store.snapshots[FULL_ID]["resources"] = [
        stored("recurring.ics", recurring),
        stored("ordinary.ics", ical(dtstart=hit + "T100000Z")),
    ]
    match = calendar_query(client, FULL, start=hit + "T100000Z", end=hit + "T110000Z", account="full")
    assert set(rows(match)) == {FULL + "recurring.ics", FULL + "ordinary.ics"}
    outside = calendar_query(client, FULL, start=miss + "T100000Z", end=miss + "T110000Z", account="full")
    assert not rows(outside)


@pytest.mark.parametrize("all_day", [False, True])
def test_query_matches_rdate_date_and_date_time(wire, all_day):
    client, store = wire
    if all_day:
        calendar = ical(extra="RDATE;VALUE=DATE:20261219,20261220")
        calendar = calendar.replace("DTSTART:20261208T100000Z", "DTSTART;VALUE=DATE:20261208")
        calendar = calendar.replace("DURATION:PT1H", "DURATION:P1D")
    else:
        calendar = ical(extra="RDATE:20261219T100000Z,20261220T100000Z")
    store.snapshots[FULL_ID]["resources"] = [stored("recurring.ics", calendar)]
    response = calendar_query(client, FULL, start="20261220T100000Z", end="20261220T110000Z", account="full")
    assert set(rows(response)) == {FULL + "recurring.ics"}


def test_embedded_timezone_series_follow_wall_time_through_dst(wire):
    client, store = wire
    zone = "\r\n".join((
        "BEGIN:VTIMEZONE", "TZID:Fixture/Paris",
        "BEGIN:DAYLIGHT", "DTSTART:20260329T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200",
        "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
        "BEGIN:STANDARD", "DTSTART:20261025T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100",
        "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD", "END:VTIMEZONE", "",
    ))
    calendar = ical(dtstart="20260322T100000", extra="RRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=4")
    calendar = calendar.replace("BEGIN:VEVENT", zone + "BEGIN:VEVENT").replace("DTSTART:20260322", "DTSTART;TZID=Fixture/Paris:20260322")
    store.snapshots[FULL_ID]["resources"] = [stored("recurring.ics", calendar)]
    after = calendar_query(client, FULL, start="20260329T080000Z", end="20260329T090000Z", account="full")
    assert set(rows(after)) == {FULL + "recurring.ics"}
    outside = calendar_query(client, FULL, start="20260329T090000Z", end="20260329T100000Z", account="full")
    assert not rows(outside)


def test_invalid_and_oversized_inputs_stay_out_of_store(wire, monkeypatch):
    client, store = wire
    unknown_report = request(client, "REPORT", BUSY, body=f"<d:sync-collection {NS}/>", depth="1")
    assert unknown_report.status_code == 403
    assert ET.fromstring(unknown_report.content)[0].tag == D + "supported-report"
    assert propfind(client, BUSY, "<d:getetag/>", depth="infinity").status_code == 403
    assert multiget(client, BUSY, "https://another.example.test" + BUSY + "fixture.ics").status_code == 400
    assert multiget(client, BUSY, BUSY + "%2Ffixture.ics").status_code == 400
    assert request(client, "GET", BUSY + "fixture%2Eics").status_code == 404
    for body, status in (
        ('<!DOCTYPE x [<!ENTITY x "sensitive-fixture">]><d:propfind xmlns:d="DAV:">&x;</d:propfind>', 400),
        (f'<d:propfind {NS}><d:prop>{"<d:x>" * 12}{"</d:x>" * 12}</d:prop></d:propfind>', 400),
    ):
        result = request(client, "PROPFIND", BASE, depth="0", body=body)
        assert result.status_code == status and "sensitive-fixture" not in result.text
    for body in (
        ical().replace("VERSION:2.0", "VERSION:2.0\r\nMETHOD:REQUEST"),
        ical().replace("END:VCALENDAR", "BEGIN:VTODO\r\nEND:VTODO\r\nEND:VCALENDAR"),
        ical().replace("UID:fixture-event", "UID:a\r\nUID:b"),
        ical()[:-1] + "unexpected",
    ):
        assert write(client, "PUT", FULL + "invalid.ics", body=body).status_code == 403
    assert write(client, "PUT", FULL + "large.ics", body="x" * (MAX_ICAL_BYTES + 1)).status_code == 413
    assert store.calls == []
    monkeypatch.setattr(dav, "MAX_XML_BYTES", 32)
    assert propfind(client, BUSY, "<d:getetag/>").status_code == 413


def test_wait_limit_expiry_and_other_requests(wire, monkeypatch):
    client, store = wire
    store.auto_commit = False
    monkeypatch.setattr(dav, "WAIT_SECONDS", 5)

    def offer(number):
        account = "full" if number % 2 == 0 else "scheduler"
        base = FULL if account == "full" else BOOKINGS
        return write(client, "PUT", base + f"{number}.ics", body=ical(f"fixture-{number}"), account=account)

    with client, ThreadPoolExecutor(max_workers=8) as pool:
        waiting = [pool.submit(offer, number) for number in range(8)]
        try:
            assert store.staged.wait(timeout=4)
            assert all(not future.done() for future in waiting)
            assert client.get("/native-read").json() == {"ok": True}
            overflow = offer(9)
            assert overflow.status_code == 503 and "retry-after" in overflow.headers
            assert len(store.calls) == 8
        finally:
            store.release.set()
        assert all(future.result(timeout=5).status_code == 201 for future in waiting)
    store.release.clear()
    monkeypatch.setattr(dav, "WAIT_SECONDS", 0.15)
    assert offer(10).status_code == 503
    assert store.events[-1][1] is True and not store.pending
    assert request(client, "GET", FULL + "10.ics", account="full").status_code == 404


def test_bookings_wire_recognizes_embedded_scheduler_timezone():
    source = ical("local-booking").replace("DTSTART:20261208T100000Z", "DTSTART;TZID=Europe/Paris:20261208T100000")
    zone = "\r\n".join((
        "BEGIN:VTIMEZONE", "TZID:Europe/Paris",
        "BEGIN:DAYLIGHT", "DTSTART:20260329T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200",
        "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
        "BEGIN:STANDARD", "DTSTART:20261025T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100",
        "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD", "END:VTIMEZONE", "",
    ))
    source = source.replace("BEGIN:VEVENT", zone + "BEGIN:VEVENT")
    assert booking_interval(source, "UTC") == (
        datetime(2026, 12, 8, 9, tzinfo=UTC),
        datetime(2026, 12, 8, 10, tzinfo=UTC),
    )
