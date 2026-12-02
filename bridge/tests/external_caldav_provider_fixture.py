"""A synthetic CalDAV origin serving the shared external-calendar wire fixtures."""

import hashlib
import http.client
import io
from http import HTTPStatus
from pathlib import Path
from xml.etree import ElementTree as ET

from tests.test_macos_dav_discovery import _basic_auth

FIXTURES = Path(__file__).resolve().parents[2] / "tests/fixtures/external-caldav"
ORIGIN = "https://calendar.example.invalid"
COLLECTION = "/dav/work/"
URL = ORIGIN + COLLECTION
DAV_USER = "fixture"
DAV_PASSWORD = "fixture-password"
EDITABLE = COLLECTION + "one.ics"
RECURRING = COLLECTION + "two.ics"
SCHEDULED = COLLECTION + "three.ics"
DAV = "{DAV:}"
CAL = "{urn:ietf:params:xml:ns:caldav}"


class SyntheticCalendar:
    """One VEVENT calendar with strong validators and Depth:1 inventory."""

    def __init__(self):
        self.bodies = {
            EDITABLE: (FIXTURES / "editable-event.ics").read_bytes(),
            RECURRING: (FIXTURES / "recurring-event.ics").read_bytes(),
            SCHEDULED: (FIXTURES / "scheduling-event.ics").read_bytes(),
        }
        self.requests = []

    def install(self, monkeypatch):
        def connect(connection):
            assert connection.host == "calendar.example.invalid"
            connection.sock = _CalendarSocket(self)

        monkeypatch.setattr(http.client.HTTPSConnection, "connect", connect)

    def etag(self, path):
        return '"' + hashlib.sha256(self.bodies[path]).hexdigest() + '"'

    @property
    def mutations(self):
        return [(method, path) for method, path in self.requests
                if method not in {"PROPFIND", "GET", "HEAD", "OPTIONS", "REPORT"}]

    def _properties(self, path, requested):
        response = ET.Element(DAV + "response")
        ET.SubElement(response, DAV + "href").text = path
        propstat = ET.SubElement(response, DAV + "propstat")
        props = ET.SubElement(propstat, DAV + "prop")
        kind = ET.SubElement(props, DAV + "resourcetype")
        privileges = ET.SubElement(props, DAV + "current-user-privilege-set")
        names = ["read", "write-content"]
        if path == COLLECTION:
            names.extend(["bind", "unbind"])
            ET.SubElement(kind, DAV + "collection")
            ET.SubElement(kind, CAL + "calendar")
            principal = ET.SubElement(props, DAV + "current-user-principal")
            ET.SubElement(principal, DAV + "href").text = "/principals/fixture/"
            components = ET.SubElement(props, CAL + "supported-calendar-component-set")
            ET.SubElement(components, CAL + "comp", name="VEVENT")
            ET.SubElement(props, DAV + "supported-report-set")
        else:
            ET.SubElement(props, DAV + "getetag").text = self.etag(path)
            ET.SubElement(props, DAV + "getcontenttype").text = "text/calendar"
        for name in names:
            ET.SubElement(ET.SubElement(privileges, DAV + "privilege"), DAV + name)
        for prop in list(props):
            if prop.tag not in requested:
                props.remove(prop)
        ET.SubElement(propstat, DAV + "status").text = "HTTP/1.1 200 OK"
        missing = requested - {prop.tag for prop in props}
        if missing:
            absent = ET.SubElement(response, DAV + "propstat")
            absent_props = ET.SubElement(absent, DAV + "prop")
            for tag in sorted(missing):
                ET.SubElement(absent_props, tag)
            ET.SubElement(absent, DAV + "status").text = "HTTP/1.1 404 Not Found"
        return response

    def exchange(self, method, path, headers, body):
        """Raw HTTP request in, (status, response headers, body bytes) out."""
        self.requests.append((method, path))
        headers = {k.lower(): v for k, v in headers.items()}
        if headers.get("authorization") != _basic_auth(DAV_USER, DAV_PASSWORD):
            return 401, {}, b""
        if path != COLLECTION and path not in self.bodies:
            return HTTPStatus.NOT_FOUND, {}, b""
        if method == "PROPFIND":
            requested = {prop.tag for prop in ET.fromstring(body).findall(f"{DAV}prop/*")}
            paths = [path]
            if path == COLLECTION and headers.get("depth") == "1":
                paths.extend(self.bodies)
            root = ET.Element(DAV + "multistatus")
            root.extend(self._properties(member, requested) for member in paths)
            return 207, {"Content-Type": "application/xml"}, ET.tostring(root)
        if path in self.bodies:
            if method == "GET":
                return 200, {"Content-Type": "text/calendar", "ETag": self.etag(path)}, self.bodies[path]
            if method == "PUT":
                if headers.get("if-match") != self.etag(path):
                    return 412, {}, b""
                self.bodies[path] = bytes(body)
                return 204, {"ETag": self.etag(path)}, b""
        return 405, {}, b""


class _CalendarSocket:
    """Keep http.client's request writer and response reader on the test path."""

    def __init__(self, calendar):
        self.calendar = calendar
        self.sent = io.BytesIO()

    def sendall(self, data):
        self.sent.write(data)

    def makefile(self, mode):
        assert mode == "rb"
        self.sent.seek(0)
        method, path, _version = self.sent.readline().decode("ascii").split()
        headers = http.client.parse_headers(self.sent)
        status, response_headers, body = self.calendar.exchange(method, path, headers, self.sent.read())
        response = f"HTTP/1.1 {status} {HTTPStatus(status).phrase}\r\n"
        for key, value in response_headers.items():
            response += f"{key}: {value}\r\n"
        return io.BytesIO(response.encode("ascii") + f"Content-Length: {len(body)}\r\n\r\n".encode() + body)

    def close(self):
        self.sent.close()
