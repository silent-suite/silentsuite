"""Representations used by publishers and DAV clients."""

import re
from dataclasses import dataclass

from .config import ITEM_BYTES
from .dav_ical import _content_line, _text_value, serve_full_calendar, validate_calendar

_SAFE_NAME = re.compile(r"[A-Za-z0-9._~-]+")
_CARD_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffe\uffff]")
VCARD_VERSIONS = ("3.0", "4.0")


def card_identity(body):
    body = body.replace("\r\n", "\n")
    if _CARD_CONTROL.search(body) or "\r" in body:
        return None
    lines = re.sub(r"\n[ \t]", "", body).removesuffix("\n").split("\n")
    if len(lines) < 4 or lines[0].upper() != "BEGIN:VCARD" or lines[-1].upper() != "END:VCARD":
        return None
    properties = {}
    try:
        for line in lines[1:-1]:
            # A vCard group prefix, such as item1.EMAIL, is optional.
            line = re.sub(r"^[A-Za-z0-9-]+\.", "", line)
            name, value = _content_line(line)
            if name in ("BEGIN", "END"):
                return None
            if name in ("VERSION", "UID", "FN"):
                properties.setdefault(name, []).append(value)
        versions = properties.get("VERSION", [])
        if len(versions) != 1 or versions[0].value not in VCARD_VERSIONS or not properties.get("FN"):
            return None
        values = properties.get("UID", [])
        if len(values) != 1 or not values[0].value.strip() or len(values[0].value.encode("utf-8")) > 1024:
            return None
        return versions[0].value, _text_value(values[0])
    except ValueError:
        return None


@dataclass(frozen=True)
class ResourceKind:
    name: str
    suffix: str
    media_type: str
    display_name: str
    home: str
    component: str | None = None

    @property
    def max_bytes(self):
        return ITEM_BYTES[self.name]

    def valid_name(self, href):
        stem, suffix = href[:-len(self.suffix)], href[-len(self.suffix):]
        return len(href) <= 128 and suffix == self.suffix and _SAFE_NAME.fullmatch(stem) is not None

    def uid(self, href, body, *, native_source=False, booking=False):
        if "\x00" in body:
            return None
        if self.component:
            return validate_calendar(body, booking=booking, native_source=native_source, component_type=self.component)
        if self.name == "contacts":
            identity = card_identity(body)
            return identity[1] if identity else None
        # Markdown carries no object UID. The bound filename is its DAV identity.
        return href

    def served(self, body):
        return serve_full_calendar(body, component_type=self.component) if self.component else body


KINDS = {
    "events": ResourceKind("events", ".ics", "text/calendar", "Shared calendar", "calendars", "VEVENT"),
    "tasks": ResourceKind("tasks", ".ics", "text/calendar", "Shared tasks", "calendars", "VTODO"),
    "contacts": ResourceKind("contacts", ".vcf", "text/vcard", "Shared contacts", "addressbooks"),
    "notes": ResourceKind("notes", ".md", "text/markdown", "Shared notes", "notes"),
}


def resource_kind(kind):
    return KINDS[kind]


def collection_name(kind, index, count):
    return "full" if kind == "events" and count == 1 else f"{kind}-{index + 1}"
