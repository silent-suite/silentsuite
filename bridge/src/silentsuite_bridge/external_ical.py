"""Plan and apply bounded VEVENT edits without serializing the provider resource.

Callers bound resource sizes, bind the served snapshot and provider bytes to
their acknowledged versions, and check DAV preconditions and permissions.
If presentation changes a value being edited, the caller reverses that
transformation before applying the update. A byte-identical result is a no-op.
"""

import re
from collections import Counter
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Literal

from vobject.base import backslashEscape
from vobject.icalendar import stringToTextValues

_TEXT_FIELDS = {"SUMMARY", "DESCRIPTION", "LOCATION"}
_TIME_FIELDS = {"DTSTART", "DTEND"}
_FIELDS = tuple(sorted(_TEXT_FIELDS | _TIME_FIELDS))
_RECURRENCE = {"RRULE", "RDATE", "EXRULE", "EXDATE"}
_CHILDREN = {
    "VCALENDAR": {"VEVENT", "VTIMEZONE"},
    "VEVENT": {"VALARM"},
    "VTIMEZONE": {"STANDARD", "DAYLIGHT"},
}
_NAME = r"[A-Za-z0-9-]+"
_PARAM_VALUE = r'"[^"]*"|[^";:,]*'
_PARAM = rf";({_NAME})=((?:{_PARAM_VALUE})(?:,(?:{_PARAM_VALUE}))*)"
_HEADER = re.compile(rf"({_NAME})((?:{_PARAM})*):")
_PARAMS = re.compile(_PARAM)
_PARAM_VALUES = re.compile(rf"(?:^|,)({_PARAM_VALUE})")
_CONTROL = re.compile(r"[\x00-\x08\x0a-\x1f\x7f]")
_TEXT_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]")
_ESCAPE = re.compile(r"\\.?")


class CalendarEditError(ValueError):
    """Fixed diagnostic codes keep event data out of error messages."""


@dataclass(frozen=True)
class TemporalValue:
    form: Literal["date", "utc", "floating", "tzid"]
    value: str
    tzid: str | None = None


_Value = str | TemporalValue | None


@dataclass(frozen=True)
class ComponentKey:
    uid: str
    recurrence_id: TemporalValue | None = None


@dataclass(frozen=True)
class FieldChange:
    field: str
    before: _Value
    after: _Value


@dataclass(frozen=True)
class EventUpdate:
    component_key: ComponentKey
    changes: tuple[FieldChange, ...]


@dataclass(frozen=True)
class _Line:
    name: str
    params: dict[str, tuple[str, ...]]
    value: str
    header: str
    start: int
    end: int
    ending: bytes


@dataclass
class _Component:
    name: str
    begin: _Line
    properties: dict[str, list[_Line]] = field(default_factory=dict)
    children: list["_Component"] = field(default_factory=list)
    end: _Line | None = None


def _logical_lines(body: bytes) -> Iterator[tuple[int, int, bytes, bytes]]:
    """Unfold octets before decoding, retaining each original byte range."""
    start = end = 0
    last_ending = b""
    unfolded = bytearray()
    for physical in re.finditer(rb"[^\n]*\n|[^\n]+$", body):
        raw = physical[0]
        ending = b"\r\n" if raw.endswith(b"\r\n") else b"\n" if raw.endswith(b"\n") else b""
        content = raw[: len(raw) - len(ending)]
        if content.startswith((b" ", b"\t")):
            if not unfolded:
                raise CalendarEditError("invalid_calendar")
            unfolded.extend(content[1:])
        else:
            if end:
                yield start, end, last_ending, bytes(unfolded)
            start = end
            unfolded = bytearray(content)
        end = physical.end()
        last_ending = ending
    if end:
        yield start, end, last_ending, bytes(unfolded)


def _read_line(start: int, end: int, ending: bytes, raw: bytes) -> _Line:
    # Parse the bounded header grammar separately from the value. vobject's
    # calendar parser transforms dates and timezones and loses physical lines.
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        pass
    else:
        header = _HEADER.match(text)
        if header and not _CONTROL.search(text):
            params = {}
            for param in _PARAMS.finditer(header[2]):
                name = param[1].upper()
                if name in params:
                    raise CalendarEditError("ambiguous_parameter")
                values = tuple(
                    match[1].removeprefix('"').removesuffix('"')
                    for match in _PARAM_VALUES.finditer(param[2])
                )
                params[name] = tuple(value.upper() for value in values) if name == "VALUE" else values
            return _Line(header[1].upper(), params, text[header.end() :], header[0], start, end, ending)
    raise CalendarEditError("invalid_calendar")


def _parse(body: bytes) -> _Component:
    stack: list[_Component] = []
    calendar = None
    for span in _logical_lines(body):
        line = _read_line(*span)
        if line.name in {"BEGIN", "END"}:
            name = line.value.upper()
            if line.params:
                raise CalendarEditError("invalid_calendar")
            if line.name == "END":
                if not stack or stack[-1].name != name:
                    raise CalendarEditError("invalid_calendar")
                stack.pop().end = line
            elif stack:
                if name not in _CHILDREN.get(stack[-1].name, ()):
                    raise CalendarEditError("unsupported_component")
                component = _Component(name, line)
                stack[-1].children.append(component)
                stack.append(component)
            elif calendar is None and name == "VCALENDAR":
                calendar = _Component(name, line)
                stack.append(calendar)
            else:
                raise CalendarEditError("invalid_calendar")
            continue
        if not stack:
            raise CalendarEditError("invalid_calendar")
        if (
            line.name in {"METHOD", "ORGANIZER", "ATTENDEE", "REQUEST-STATUS"}
            or line.name.startswith("SCHEDULE-")
            or any(param.startswith("SCHEDULE-") for param in line.params)
            or (stack[-1].name == "VALARM" and line.name == "ACTION" and line.value.upper() == "EMAIL")
        ):
            raise CalendarEditError("scheduling_object")
        stack[-1].properties.setdefault(line.name, []).append(line)
    if stack or calendar is None:
        raise CalendarEditError("invalid_calendar")
    version = _single(calendar, "VERSION")
    prodid = _single(calendar, "PRODID")
    if version is None or version.params or version.value != "2.0" or prodid is None or not prodid.value:
        raise CalendarEditError("invalid_calendar")
    return calendar


def _single(component: _Component, name: str) -> _Line | None:
    lines = component.properties.get(name, ())
    if len(lines) > 1:
        raise CalendarEditError("ambiguous_property")
    return lines[0] if lines else None


def _text(value: str) -> str:
    # vobject's compatibility decoder accepts unknown escapes and a dangling
    # backslash. Those are ambiguous when used to establish identity or a base.
    if any(len(match[0]) == 1 or match[0][1] not in '\\;,nN"' for match in _ESCAPE.finditer(value)):
        raise CalendarEditError("invalid_text")
    return stringToTextValues(value, listSeparator=None, strict=True)[0]


def _temporal(value: str, *, is_date: bool, tzid: str | None) -> TemporalValue:
    value = value.upper()
    try:
        if is_date and tzid is None and re.fullmatch(r"[0-9]{8}", value):
            date.fromisoformat(value)
            return TemporalValue("date", value)
        if not is_date and re.fullmatch(r"[0-9]{8}T[0-9]{6}Z?", value):
            datetime.fromisoformat(value)
            if value.endswith("Z") and tzid is None:
                return TemporalValue("utc", value)
            if not value.endswith("Z"):
                return TemporalValue("tzid", value, tzid) if tzid else TemporalValue("floating", value)
    except ValueError:
        pass
    raise CalendarEditError("invalid_time")


def _line_time(line: _Line) -> TemporalValue:
    value_type = line.params.get("VALUE", ("DATE-TIME",))
    tzid = line.params.get("TZID")
    if value_type not in {("DATE-TIME",), ("DATE",)} or (tzid is not None and (len(tzid) != 1 or not tzid[0])):
        raise CalendarEditError("unsupported_time")
    return _temporal(line.value, is_date=value_type == ("DATE",), tzid=tzid[0] if tzid else None)


def _domain(value: TemporalValue) -> tuple[str, str | None]:
    return value.form, value.tzid


def _events(calendar: _Component) -> dict[ComponentKey, _Component]:
    events: dict[ComponentKey, _Component] = {}
    starts: dict[ComponentKey, TemporalValue] = {}
    tzids = set()
    for event in calendar.children:
        if event.name == "VTIMEZONE":
            tzid = _single(event, "TZID")
            if tzid is None or not tzid.value or tzid.value in tzids:
                raise CalendarEditError("ambiguous_timezone")
            tzids.add(tzid.value)
            continue
        uid = _single(event, "UID")
        start = _single(event, "DTSTART")
        end = _single(event, "DTEND")
        duration = _single(event, "DURATION")
        recurrence = _single(event, "RECURRENCE-ID")
        stamp = _single(event, "DTSTAMP")
        _single(event, "RRULE")
        if uid is None or uid.params.keys() - {"VALUE"} or not uid.value or start is None or (end and duration):
            raise CalendarEditError("invalid_event")
        if uid.params.get("VALUE", ("TEXT",)) != ("TEXT",):
            raise CalendarEditError("invalid_event")
        if stamp is None or _line_time(stamp).form != "utc":
            raise CalendarEditError("invalid_event")
        if recurrence and recurrence.params.keys() - {"VALUE", "TZID"}:
            raise CalendarEditError("unsupported_recurrence")
        key = ComponentKey(_text(uid.value), _line_time(recurrence) if recurrence else None)
        if key in events:
            raise CalendarEditError("ambiguous_component")
        events[key] = event
        starts[key] = _line_time(start)
        if end:
            _check_interval(starts[key], _line_time(end))
        for name in _TEXT_FIELDS:
            _value(_single(event, name))
    masters = [key for key in events if key.recurrence_id is None]
    if len(masters) != 1:
        raise CalendarEditError("unsupported_series")
    master = masters[0]
    for key in events:
        if key.uid != master.uid or (
            key.recurrence_id is not None and _domain(key.recurrence_id) != _domain(starts[master])
        ):
            raise CalendarEditError("unsupported_series")
    return events


def is_editable_resource(body: bytes) -> bool:
    """Check supported resource shape and scheduling markers, independent of ACLs."""
    try:
        _events(_parse(body))
    except CalendarEditError:
        return False
    return True


def _params(line: _Line) -> dict[str, tuple[str, ...]]:
    default = ("DATE-TIME",) if line.name in _TIME_FIELDS else ("TEXT",)
    return {key: value for key, value in line.params.items() if key != "VALUE" or value != default}


def _value(line: _Line | None) -> _Value:
    if line is None:
        return None
    if line.name in _TIME_FIELDS:
        return _line_time(line)
    if line.params.get("VALUE", ("TEXT",)) != ("TEXT",) or "ENCODING" in line.params:
        raise CalendarEditError("unsupported_text")
    return _text(line.value)


def _property_values(lines: Iterable[_Line]) -> Counter:
    return Counter((tuple(sorted(line.params.items())), line.value) for line in lines)


def _signature(component: _Component) -> tuple:
    properties = frozenset(
        (name, frozenset(_property_values(lines).items()))
        for name, lines in component.properties.items()
    )
    children = frozenset(Counter(_signature(child) for child in component.children).items())
    return component.name, properties, children


def _compare_protected(served: _Component, submitted: _Component, ignored: set[str]) -> None:
    for name in (served.properties.keys() | submitted.properties.keys()) - ignored:
        if name.startswith("X-") and name not in submitted.properties:
            continue
        if _property_values(served.properties.get(name, ())) != _property_values(submitted.properties.get(name, ())):
            raise CalendarEditError("unsupported_property_change")
    # VEVENTs are compared separately by component key.
    before_children = Counter(_signature(child) for child in served.children if child.name != "VEVENT")
    after_children = Counter(_signature(child) for child in submitted.children if child.name != "VEVENT")
    if before_children != after_children:
        raise CalendarEditError("unsupported_component_change")


def _check_interval(start: TemporalValue, end: TemporalValue) -> None:
    if (start.form == "date") != (end.form == "date"):
        raise CalendarEditError("invalid_interval")
    # Comparing local wall times is insufficient across a timezone transition.
    if start.form != "tzid" and _domain(start) == _domain(end) and start.value >= end.value:
        raise CalendarEditError("invalid_interval")


def _validate_changes(
    events: dict[ComponentKey, _Component], update: EventUpdate,
) -> dict[str, _Value]:
    event = events.get(update.component_key)
    if event is None:
        raise CalendarEditError("unknown_component")
    replacements: dict[str, _Value] = {}
    seen = set()
    for change in update.changes:
        name = change.field
        if name not in _FIELDS or name in seen:
            raise CalendarEditError("unsupported_field")
        seen.add(name)
        line = _single(event, name)
        before, after = _value(line), change.after
        if before != change.before:
            raise CalendarEditError("stale_field")
        if before == after:
            continue
        if name in _TEXT_FIELDS:
            if after is not None and (not isinstance(after, str) or _TEXT_CONTROL.search(after)):
                raise CalendarEditError("invalid_text")
            if line and ("ALTREP" in line.params or (after is None and _params(line))):
                raise CalendarEditError("unsupported_text")
        elif (
            not isinstance(before, TemporalValue)
            or not isinstance(after, TemporalValue)
            or after.form == "tzid"
            or _domain(before) != _domain(after)
            or _temporal(after.value, is_date=after.form == "date", tzid=after.tzid) != after
            or (line and line.params.keys() - {"VALUE", "TZID"})
            or (event.properties.keys() & (_RECURRENCE | {"DURATION"}))
            or (update.component_key.recurrence_id is None and len(events) > 1)
        ):
            raise CalendarEditError("unsupported_time_change")
        replacements[name] = after
    if _TIME_FIELDS & replacements.keys():
        start, end = (replacements.get(name, _value(_single(event, name))) for name in ("DTSTART", "DTEND"))
        if isinstance(start, TemporalValue) and isinstance(end, TemporalValue):
            if _domain(start) != _domain(end):
                raise CalendarEditError("unsupported_time_change")
            _check_interval(start, end)
    return replacements


def derive_dav_update(served: bytes, submitted: bytes) -> EventUpdate | None:
    """Derive one update against the exact served projection of a DAV resource.

    Formatting, event order, PRODID, DTSTAMP and LAST-MODIFIED are ignored. A
    client may omit opaque X-properties at calendar or event level. An explicit
    change to one, or a change to protected component data, is ambiguous.
    """
    if served == submitted:
        return None
    base, incoming = _parse(served), _parse(submitted)
    base_events, incoming_events = _events(base), _events(incoming)
    if base_events.keys() != incoming_events.keys():
        raise CalendarEditError("component_identity_changed")
    _compare_protected(base, incoming, {"PRODID"})

    update = None
    for key, event in base_events.items():
        edited = incoming_events[key]
        _compare_protected(event, edited, set(_FIELDS) | {"UID", "RECURRENCE-ID", "DTSTAMP", "LAST-MODIFIED"})
        changes = []
        for name in _FIELDS:
            old, new = _single(event, name), _single(edited, name)
            if new and _params(new) != (_params(old) if old else {}):
                raise CalendarEditError("unsupported_parameter_change")
            before, after = _value(old), _value(new)
            if before != after:
                changes.append(FieldChange(name, before, after))
        if changes:
            if update is not None:
                raise CalendarEditError("multiple_component_changes")
            update = EventUpdate(key, tuple(changes))
            _validate_changes(base_events, update)
    return update


def _fold(header: str, value: str, ending: bytes) -> bytes:
    """Fold an edited line at 75 octets without splitting a UTF-8 character."""
    lines = []
    current = bytearray()
    for char in header + value:
        encoded = char.encode("utf-8")
        if len(current) + len(encoded) > 75:
            lines.append(bytes(current))
            current = bytearray(b" ")
        current.extend(encoded)
    lines.append(bytes(current))
    return ending.join(lines) + ending


def apply_update(original: bytes, update: EventUpdate | None) -> bytes:
    """Check the before values against the canonical resource and splice edits."""
    if update is None or not update.changes:
        return original
    events = _events(_parse(original))
    values = _validate_changes(events, update)
    event = events[update.component_key]
    assert event.end is not None  # The parser requires each component to close.
    insertion = event.children[0].begin if event.children else event.end
    edits = []
    additions = []
    for name, after in values.items():
        line = _single(event, name)
        if after is None:
            assert line is not None
            edits.append((line.start, line.end, b""))
            continue
        value = after.value if isinstance(after, TemporalValue) else backslashEscape(after)
        if line is None:
            additions.append(_fold(name + ":", value, insertion.ending))
        else:
            edits.append((line.start, line.end, _fold(line.header, value, line.ending)))
    if additions:
        edits.append((insertion.start, insertion.start, b"".join(additions)))
    if not edits:
        return original
    result = []
    offset = 0
    for start, end, replacement in sorted(edits):
        result.extend((original[offset:start], replacement))
        offset = end
    return b"".join([*result, original[offset:]])
