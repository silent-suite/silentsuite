"""Lossless full-detail projections for External sharing."""

import math
import re
import secrets
import unicodedata
from datetime import datetime, timedelta, timezone
from uuid import uuid4

ITEM_LIMITS = {"events": 128 * 1024, "tasks": 128 * 1024, "contacts": 256 * 1024, "notes": 512 * 1024}
EXTENSIONS = {"events": ".ics", "tasks": ".ics", "contacts": ".vcf", "notes": ".md"}
_COMPONENTS = {"events": "VEVENT", "tasks": "VTODO"}
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)")
_LINE = re.compile(
    r'([a-z0-9-]+)'
    r'((?:;[a-z0-9-]+=(?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)*):(.*)',
    re.IGNORECASE | re.ASCII,
)
_PARAMETER = re.compile(r';([a-z0-9-]+)=((?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)', re.I | re.ASCII)
_PARAMETER_VALUE = re.compile(r'"[^"]+"|[^",]+')
_CALENDAR_PROPERTIES = {
    "VERSION", "METHOD", "UID", "DTSTART", "DTEND", "DURATION", "STATUS", "TRANSP", "RRULE",
    "RDATE", "EXDATE", "RECURRENCE-ID", "EXRULE", "TZID", "TZOFFSETFROM", "TZOFFSETTO",
}
_ESCAPE = re.compile(r"\\([nN\\,;])")
_UID_VALUE = re.compile(r"(?:[^\\]|\\[nN\\,;])+")
_JS_WHITESPACE = (
    "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
    "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_MIN_ISO_MS = -62_167_219_200_000
_MAX_ISO_MS = 253_402_300_799_999
_YAML_ESCAPES = {'"': r'\"', "\\": r"\\", "\n": r"\n", "\r": r"\r", "\t": r"\t"}
_YAML_ESCAPE_PATTERN = re.compile(r'\\(?:"|\\|[nrt]|u[0-9A-Fa-f]{4})')


class ProjectionError(ValueError):
    def __init__(self, reason="invalid_item"):
        super().__init__(reason)
        self.reason = reason


def capped_bytes(kind, content):
    try:
        raw = content.encode("utf-8") if isinstance(content, str) else content
    except UnicodeError:
        raise ProjectionError() from None
    if len(raw) > ITEM_LIMITS[kind]:
        raise ProjectionError("item_too_large")
    return raw


def _unfold(content):
    physical = re.split(r"\r?\n", content)
    if physical[-1] == "":
        physical.pop()
    if not physical or len(physical) > 4096 or _CONTROL.search(content):
        raise ProjectionError()
    logical = []
    for line in physical:
        if not line:
            raise ProjectionError()
        if line.startswith((" ", "\t")):
            if not logical:
                raise ProjectionError()
            logical[-1].append(line[1:])
        else:
            logical.append([line])
    return ("".join(parts) for parts in logical)


def _uid(value):
    if not value or not value.strip(_JS_WHITESPACE) or len(value.encode("utf-8")) > 1024:
        raise ProjectionError()
    if not _UID_VALUE.fullmatch(value):
        raise ProjectionError()
    return _ESCAPE.sub(lambda match: "\n" if match[1] in "nN" else match[1], value)


def _card_uid(content):
    if _CONTROL.search(content) or "\ufffe" in content or "\uffff" in content:
        raise ProjectionError()
    text = re.sub(r"\r?\n[ \t]", "", content)
    lines = re.split(r"\r?\n", re.sub(r"\r?\n\Z", "", text))
    if lines[0].upper() != "BEGIN:VCARD" or lines[-1].upper() != "END:VCARD":
        raise ProjectionError()
    fields = {}
    for line in lines[1:-1]:
        match = _LINE.fullmatch(re.sub(r"^[A-Za-z0-9-]+\.", "", line))
        if not match:
            raise ProjectionError()
        name, _, value = match.groups()
        name = name.upper()
        if name in ("BEGIN", "END") or (name in ("VERSION", "UID") and name in fields):
            raise ProjectionError()
        fields[name] = value
    if fields.get("VERSION") not in {"3.0", "4.0"} or "FN" not in fields:
        raise ProjectionError()
    return _uid(fields.get("UID"))


def resource_uid(kind, content):
    """Check the envelope and each UID without reserializing the resource."""
    if kind == "contacts":
        return _card_uid(content)
    main = _COMPONENTS[kind]
    root = "VCALENDAR"
    children = {
        root: {main, "VTIMEZONE"},
        main: {"VALARM"},
        "VTIMEZONE": {"STANDARD", "DAYLIGHT"},
    }
    stack = []
    saw_root = False
    version = None
    uids = set()
    recurrence_ids = set()
    for line in _unfold(content):
        match = _LINE.fullmatch(line)
        if not match:
            raise ProjectionError()
        name, params, value = match.groups()
        name = name.upper()
        if name == "BEGIN":
            component = value.upper()
            allowed = children.get(stack[-1][0], ()) if stack else (() if saw_root else (root,))
            if params or component not in allowed:
                raise ProjectionError()
            saw_root = True
            stack.append((component, {}))
        elif name == "END":
            if params or not stack or stack[-1][0] != value.upper():
                raise ProjectionError()
            component, fields = stack.pop()
            if component == main:
                uid = _uid(fields.get("UID"))
                recurrence = fields.get("RECURRENCE-ID")
                if recurrence in recurrence_ids:
                    raise ProjectionError()
                recurrence_ids.add(recurrence)
                uids.add(uid)
        else:
            if not stack:
                raise ProjectionError()
            component, fields = stack[-1]
            if params and name in _CALENDAR_PROPERTIES and component != "VALARM":
                seen = set()
                for param in _PARAMETER.finditer(params):
                    key, raw = param[1].upper(), param[2]
                    if key in seen or not _PARAMETER_VALUE.fullmatch(raw):
                        raise ProjectionError()
                    seen.add(key)
            if component == root and name == "METHOD":
                raise ProjectionError()
            if component == root and name == "VERSION":
                if params or version is not None:
                    raise ProjectionError()
                version = value
            if component == main and name in ("UID", "RECURRENCE-ID"):
                if name in fields or (name == "UID" and params):
                    raise ProjectionError()
                fields[name] = value
    if stack or version != "2.0" or len(uids) != 1:
        raise ProjectionError()
    return uids.pop()


def _yaml_quote(value):
    out = []
    for char in value:
        code = ord(char)
        if char in _YAML_ESCAPES:
            out.append(_YAML_ESCAPES[char])
        elif 0xD800 <= code <= 0xDFFF:
            out.append(r"\ufffd")
        elif code < 0x20 or 0x7F <= code <= 0x9F or code in (0x2028, 0x2029, 0xFEFF, 0xFFFE, 0xFFFF):
            out.append(f"\\u{code:04x}")
        else:
            out.append(char)
    return '"' + "".join(out) + '"'


def _date_text(mtime):
    if type(mtime) not in (int, float) or not _MIN_ISO_MS <= mtime <= _MAX_ISO_MS:
        return None
    millis = math.trunc(mtime)
    # JavaScript ISO dates also have year zero, which Python datetime omits.
    year_zero = millis < -62_135_596_800_000
    if year_zero:
        date = datetime(2000, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=millis - _MIN_ISO_MS)
    else:
        date = _EPOCH + timedelta(milliseconds=millis)
    iso = date.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return "0000" + iso[4:] if year_zero else iso


def note_title(meta):
    name = meta.get("name")
    return name if isinstance(name, str) and name.strip(_JS_WHITESPACE) else None


def project(kind, raw, meta):
    """Return the exact recipient text and the resource UID used for uniqueness checks."""
    raw = capped_bytes(kind, raw)
    try:
        body = raw.decode("utf-8")
    except UnicodeError:
        raise ProjectionError() from None
    if kind == "tasks" and re.match(r"^BEGIN:VTODO\r?\n", body, re.IGNORECASE | re.ASCII):
        # Older native tasks have no VCALENDAR envelope. Keep their inner bytes.
        inner = re.sub(r"\r?\n\Z", "", body)
        body = f"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//EN\r\n{inner}\r\nEND:VCALENDAR\r\n"
        capped_bytes(kind, body)
    if kind != "notes":
        return body, resource_uid(kind, body)
    lines = ["---"]
    if (title := note_title(meta)) is not None:
        lines.append("title: " + _yaml_quote(title))
    if (modified := _date_text(meta.get("mtime"))) is not None:
        lines.append("modified: " + modified)
    body = "\n".join([*lines, "---", ""]) + body
    capped_bytes(kind, body)
    if "\0" in body:
        raise ProjectionError()
    return body, None


def new_href(kind, meta):
    if kind != "notes":
        return str(uuid4()) + EXTENSIONS[kind]
    decomposed = unicodedata.normalize("NFKD", note_title(meta) or "")
    text = "".join(char for char in decomposed if not unicodedata.category(char).startswith("M"))
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:118].rstrip("-") or "note"
    return f"{slug}-{secrets.token_hex(3)}.md"


def note_is_skipped(meta):
    return meta.get("type") not in (None, "")


def _read_yaml_title(value):
    value = value.strip()
    if value.startswith('"'):
        if not re.fullmatch(r'"(?:[^"\\]|\\(?:"|\\|[nrt]|u[0-9A-Fa-f]{4}))*"', value):
            raise ProjectionError()
        reverse = {escaped: char for char, escaped in _YAML_ESCAPES.items()}
        text = _YAML_ESCAPE_PATTERN.sub(
            lambda match: chr(int(match[0][2:], 16)) if match[0].startswith(r"\u") else reverse[match[0]],
            value[1:-1],
        )
        # Escapes are UTF-16 code units as in JavaScript: join surrogate pairs into one
        # character and turn a lone surrogate into U+FFFD, which UTF-8 cannot carry.
        return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
    if value.startswith("'"):
        if not re.fullmatch(r"'(?:[^']|'')*'", value):
            raise ProjectionError()
        return value[1:-1].replace("''", "'")
    if (
        not value or value.startswith(("[", "{", "|", ">", "!", "&", "*", "%", "`", "#"))
        or re.search(r"[ \t]#|:(?:[ \t]|\Z)", value)
    ):
        raise ProjectionError()
    if value.lower() in {"null", "true", "false", "~", ".inf", "+.inf", "-.inf", ".nan"} or re.fullmatch(
        r"[+-]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)", value,
    ):
        raise ProjectionError()
    return value


def read_note(content):
    """Read a recipient note: an opening header as the export writes it, then the Markdown body.

    The header is accepted only when each non-blank line in it is a ``title`` or ``modified``
    field, at most once each; ``modified`` is replaced by the save time. Any other header line
    (another field, a ``#`` line, anything unparseable) is refused, so the write is rejected
    rather than saved without that text.
    """
    if "\0" in content:
        raise ProjectionError()
    if not re.match(r"^---\r?\n", content):
        return None, content
    first = content.index("\n") + 1
    end = re.search(r"^---(?:\r?\n|\Z)", content[first:], re.MULTILINE)
    if not end:
        return None, content
    title = None
    modified = False
    for line in re.split(r"\r?\n", content[first:first + end.start()]):
        if not line.strip(_JS_WHITESPACE):
            continue
        field = re.fullmatch(r"([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)", line)
        if field and field[1] == "modified" and not modified:
            modified = True
            continue
        if not field or field[1] != "title" or title is not None:
            raise ProjectionError()
        title = _read_yaml_title(field[2])
    return title, content[first + end.end():]
