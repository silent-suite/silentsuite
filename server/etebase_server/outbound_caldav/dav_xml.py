"""Parse the supported DAV request shapes and render bounded multistatus responses."""

from dataclasses import dataclass
from datetime import datetime
from http import HTTPStatus
from xml.etree import ElementTree as ET

from starlette.responses import Response

from .dav_ical import parse_ical_utc
from .kinds import VCARD_VERSIONS

D = "{DAV:}"
C = "{urn:ietf:params:xml:ns:caldav}"
A = "{urn:ietf:params:xml:ns:carddav}"
MAX_XML_BYTES = 256 * 1024
MAX_MULTIGET = 2048
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
REPORTS = (C + "calendar-query", C + "calendar-multiget")
ADDRESS_REPORTS = (A + "addressbook-query", A + "addressbook-multiget")

ET.register_namespace("D", D[1:-1])
ET.register_namespace("C", C[1:-1])
ET.register_namespace("A", A[1:-1])


class DavError(Exception):
    def __init__(self, status: int, precondition: str | None = None):
        self.status = status
        self.precondition = precondition


class LimitedTree(ET.TreeBuilder):
    def __init__(self):
        super().__init__()
        self.depth = 0
        self.nodes = 0

    def start(self, tag, attrs):
        self.depth += 1
        self.nodes += 1
        if self.depth > 8 or self.nodes > MAX_MULTIGET + 100 or len(tag) > 256 or len(attrs) > 8:
            raise DavError(400)
        return super().start(tag, attrs)

    def end(self, tag):
        self.depth -= 1
        return super().end(tag)

    def doctype(self, name, pubid, system):
        raise DavError(400)


def parse_xml(body: bytes) -> ET.Element:
    try:
        # Keep the byte and syntax limits independent of any declared encoding.
        return ET.fromstring(body.decode("utf-8"), parser=ET.XMLParser(target=LimitedTree()))
    except (UnicodeError, ET.ParseError):
        raise DavError(400) from None


def _simple(element: ET.Element) -> bool:
    return not (element.attrib or (element.text or "").strip() or (element.tail or "").strip())


@dataclass(frozen=True)
class Properties:
    # None requests all ordinary live properties, excluding calendar-data.
    names: tuple[str, ...] | None = None
    names_only: bool = False
    expand: tuple[datetime | None, datetime | None] | None = None
    address_version: str | None = None


def _select_props(element: ET.Element, *, report: str | None = None) -> Properties:
    if not _simple(element):
        raise DavError(400)
    if element.tag in (D + "allprop", D + "propname") and len(element) == 0:
        return Properties(names_only=element.tag == D + "propname")
    if element.tag != D + "prop" or len(element) > 64:
        raise DavError(400)
    expand = None
    address_version = None
    names = []
    for prop in element:
        if prop.tag == A + "address-data" and report in ADDRESS_REPORTS:
            address_version = prop.get("version")
            if (
                len(prop)
                or prop.attrib.keys() - {"version", "content-type"}
                or (address_version is not None and address_version not in VCARD_VERSIONS)
                or prop.get("content-type", "text/vcard") != "text/vcard"
            ):
                raise DavError(403, A + "supported-address-data")
        elif prop.tag == C + "calendar-data" and report in REPORTS:
            if (
                prop.attrib.keys() - {"version", "content-type"}
                or prop.get("version", "2.0") != "2.0"
                or prop.get("content-type", "text/calendar") != "text/calendar"
            ):
                raise DavError(403, C + "supported-calendar-data")
            if len(prop):
                if expand is not None or len(prop) != 1 or prop[0].tag != C + "expand":
                    raise DavError(403, C + "supported-calendar-data")
                expand = _time_range(prop[0], require_both=True)
        elif (
            prop.tag == D + "getetag" and report in REPORTS and not prop.attrib
            and len(prop) == 1 and prop[0].tag == C + "expand"
        ):
            # tsdav 2.0.3 attaches expand to getetag on the first query.
            _time_range(prop[0], require_both=True)
        elif len(prop) or prop.attrib:
            raise DavError(400)
        if (prop.text or "").strip() or (prop.tail or "").strip() or prop.tag in names:
            raise DavError(400)
        names.append(prop.tag)
    return Properties(tuple(names), expand=expand, address_version=address_version)


def propfind_properties(body: bytes) -> Properties:
    if not body:
        return Properties()
    root = parse_xml(body)
    if root.tag != D + "propfind" or not _simple(root) or len(root) != 1:
        raise DavError(400)
    return _select_props(root[0])


def _time_range(
    element: ET.Element, *, require_both: bool = False
) -> tuple[datetime | None, datetime | None]:
    if (
        len(element)
        or element.attrib.keys() - {"start", "end"}
        or (element.text or "").strip()
        or (element.tail or "").strip()
    ):
        raise DavError(403, C + "valid-filter")
    try:
        start = parse_ical_utc(element.attrib["start"]) if "start" in element.attrib else None
        end = parse_ical_utc(element.attrib["end"]) if "end" in element.attrib else None
    except ValueError:
        raise DavError(403, C + "valid-filter") from None
    if (start is None and end is None) or (require_both and (start is None or end is None)):
        raise DavError(403, C + "valid-filter")
    if start is not None and end is not None and end <= start:
        raise DavError(403, C + "valid-filter")
    return start, end


def _query_filter(element: ET.Element) -> tuple[str | None, tuple[datetime | None, datetime | None]]:
    if not _simple(element) or len(element) != 1:
        raise DavError(403, C + "valid-filter")
    root = element[0]
    if (
        root.tag != C + "comp-filter"
        or root.attrib != {"name": "VCALENDAR"}
        or (root.text or "").strip()
        or (root.tail or "").strip()
    ):
        raise DavError(403, C + "supported-filter")
    if not len(root):
        return None, (None, None)
    event = root[0]
    component = event.get("name")
    if (
        event.tag != C + "comp-filter"
        or component not in ("VEVENT", "VTODO")
        or len(event.attrib) != 1
        or (event.text or "").strip()
        or (event.tail or "").strip()
    ):
        raise DavError(403, C + "supported-filter")
    if len(root) == 1 and not len(event):
        return component, (None, None)
    if component == "VTODO":
        raise DavError(403, C + "supported-filter")
    if len(root) == len(event) == 1 and event[0].tag == C + "time-range":
        return component, _time_range(event[0])
    # tsdav 2.0.3 asks for VEVENT but places the range next to its filter.
    if len(root) == 2 and not len(event) and root[1].tag == C + "time-range":
        return component, _time_range(root[1])
    raise DavError(403, C + "supported-filter")


@dataclass(frozen=True)
class Report:
    kind: str
    properties: Properties
    hrefs: tuple[str, ...] = ()
    time_range: tuple[datetime | None, datetime | None] = (None, None)
    component: str | None = None
    address_uid: tuple[str, str] | None = None


def _address_filter(element):
    if (
        element.attrib.keys() - {"test"}
        or element.get("test", "anyof") not in ("anyof", "allof")
        or (element.text or "").strip()
        or (element.tail or "").strip()
    ):
        raise DavError(403, A + "supported-filter")
    if not len(element):
        return None
    prop = element[0]
    if (
        len(element) != 1 or prop.tag != A + "prop-filter" or prop.attrib != {"name": "UID"}
        or len(prop) != 1 or (prop.text or "").strip() or (prop.tail or "").strip()
    ):
        raise DavError(403, A + "supported-filter")
    match = prop[0]
    if (
        match.tag != A + "text-match" or len(match) or not match.text or len(match.text) > 1024
        or match.attrib.keys() - {"match-type", "collation", "negate-condition"}
        or match.get("match-type") != "equals" or match.get("negate-condition", "no") != "no"
        or (match.tail or "").strip()
    ):
        raise DavError(403, A + "supported-filter")
    collation = match.get("collation", "i;unicode-casemap")
    if collation not in ("i;octet", "i;ascii-casemap", "i;unicode-casemap"):
        raise DavError(403, A + "supported-collation")
    return match.text, collation


def parse_report(body: bytes) -> Report:
    root = parse_xml(body)
    if root.tag not in (*REPORTS, *ADDRESS_REPORTS):
        raise DavError(403, D + "supported-report")
    if not _simple(root):
        raise DavError(400)
    props = None
    hrefs = []
    query_filter = None
    address_filter_seen = False
    address_uid = None
    children = list(root)
    if root.tag == REPORTS[1]:
        # tsdav 2.0.3 serializes both unset multiget arguments as empty
        # elements after the hrefs. A real filter or timezone is unsupported.
        placeholders = children[-2:]
        if [node.tag for node in placeholders] == [C + "filter", C + "timezone"] and all(
            not len(node) and _simple(node) for node in placeholders
        ):
            children = children[:-2]
    for child in children:
        if child.tag in (D + "allprop", D + "propname", D + "prop") and props is None:
            props = _select_props(child, report=root.tag)
        elif root.tag in (REPORTS[1], ADDRESS_REPORTS[1]) and child.tag == D + "href":
            if child.attrib or len(child) or not child.text or len(child.text) > 1024 or (child.tail or "").strip():
                raise DavError(400)
            hrefs.append(child.text)
        elif root.tag == REPORTS[0] and child.tag == C + "filter" and query_filter is None:
            query_filter = _query_filter(child)
        elif root.tag == ADDRESS_REPORTS[0] and child.tag == A + "filter" and not address_filter_seen:
            address_filter_seen = True
            address_uid = _address_filter(child)
        else:
            namespace = A if root.tag in ADDRESS_REPORTS else C
            raise DavError(403, namespace + "supported-filter")
    if props is None:
        # RFC 4791 permits a query without a property selection.
        props = Properties(())
    if root.tag == REPORTS[0]:
        if query_filter is None:
            raise DavError(403, C + "valid-filter")
        component, time_range = query_filter
        return Report(root.tag, props, time_range=time_range, component=component)
    if root.tag == ADDRESS_REPORTS[0]:
        if not address_filter_seen:
            raise DavError(403, A + "supported-filter")
        return Report(root.tag, props, address_uid=address_uid)
    if not hrefs or len(hrefs) > MAX_MULTIGET:
        raise DavError(400)
    return Report(root.tag, props, tuple(hrefs))


def property_value(tag: str, text: str | None = None, **attrs: str) -> ET.Element:
    element = ET.Element(tag, attrs)
    element.text = text
    return element


def _status(parent: ET.Element, code: int):
    ET.SubElement(parent, D + "status").text = f"HTTP/1.1 {code} {HTTPStatus(code).phrase}"


def resource_response(
    href: str, properties: Properties, values: dict[str, ET.Element]
) -> ET.Element:
    result = ET.Element(D + "response")
    ET.SubElement(result, D + "href").text = href
    available = []
    missing = []
    for name in (values if properties.names is None else properties.names):
        if name in values:
            available.append(ET.Element(name) if properties.names_only else values[name])
        else:
            missing.append(ET.Element(name))
    for code, elements in ((200, available), (404, missing)):
        if elements or (code == 200 and not missing):
            propstat = ET.SubElement(result, D + "propstat")
            ET.SubElement(propstat, D + "prop").extend(elements)
            _status(propstat, code)
    return result


def missing_response(href: str) -> ET.Element:
    result = ET.Element(D + "response")
    ET.SubElement(result, D + "href").text = href
    _status(result, 404)
    return result


def multistatus(rows) -> Response:
    parts = [b'<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">']
    size = len(parts[0])
    for row in rows:
        # XML parsers normalize literal CR, including CRLF in calendar-data.
        fragment = ET.tostring(row, encoding="utf-8").replace(b"\r", b"&#13;")
        size += len(fragment)
        if size > MAX_RESPONSE_BYTES:
            raise DavError(507, C + "number-of-matches-within-limits")
        parts.append(fragment)
    parts.append(b"</D:multistatus>")
    return Response(b"".join(parts), 207, media_type="application/xml; charset=utf-8")


def error_response(error: DavError) -> Response:
    if error.precondition is None:
        return Response(status_code=error.status)
    root = ET.Element(D + "error")
    ET.SubElement(root, error.precondition)
    return Response(ET.tostring(root, encoding="utf-8"), error.status, media_type="application/xml; charset=utf-8")
