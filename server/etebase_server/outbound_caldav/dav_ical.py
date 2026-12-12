"""Bounded iCalendar validation and time matching for the recipient DAV endpoint."""

import calendar
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta, tzinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MAX_ICAL_BYTES = 128 * 1024
MAX_LINES = 4096
MAX_COMPONENTS = 256
RECURRENCE_PROPERTIES = {"RRULE", "RDATE", "EXDATE", "EXRULE", "RECURRENCE-ID"}
ALLOWED_CHILDREN = {
    "VCALENDAR": {"VEVENT", "VTODO", "VTIMEZONE"},
    "VEVENT": {"VALARM"},
    "VTODO": {"VALARM"},
    "VTIMEZONE": {"STANDARD", "DAYLIGHT"},
}
SINGLE_EVENT_PROPERTIES = {
    "UID", "DTSTART", "DTEND", "DTSTAMP", "DURATION", "STATUS", "TRANSP", "RRULE", "RECURRENCE-ID"
}

_TOKEN = re.compile(r"[A-Za-z0-9-]+")
_TEXT_ESCAPE = re.compile(r"\\([nN,;\\])|\\")
_CONTROL = re.compile(r"[\x00-\x08\x0a-\x1f\x7f\ufffe\uffff]")
_DATE = re.compile(r"[0-9]{8}")
_DATE_TIME = re.compile(r"[0-9]{8}T[0-9]{6}Z?")
_DURATION = re.compile(r"\+?P(?:(\d{1,6})W|(?:(\d{1,6})D)?(?:T(?:(\d{1,6})H)?(?:(\d{1,6})M)?(?:(\d{1,6})S)?)?)")
_OFFSET = re.compile(r"([+-])([0-9]{2})([0-9]{2})([0-9]{2})?")
_WEEKDAYS = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")


class UnsupportedTimeFilter(ValueError):
    """The resource is readable, but the server cannot match its time range exactly."""


@dataclass(frozen=True)
class Property:
    value: str
    params: dict[str, str]


@dataclass
class Component:
    name: str
    properties: dict[str, list[Property]] = field(default_factory=dict)
    children: list["Component"] = field(default_factory=list)
    offset_years: dict[int, list[tuple[datetime, tuple[timedelta, timedelta]]]] = field(default_factory=dict)

    def one(self, name: str) -> Property:
        values = self.properties.get(name, [])
        if len(values) != 1:
            raise ValueError
        return values[0]


@dataclass
class EventCalendar:
    uid: str
    events: list[Component]
    zones: dict[str, Component]


def _without_line_ending(line: str) -> str:
    return line.removesuffix("\r\n") if line.endswith("\r\n") else line.removesuffix("\n")


def _line_groups(ics: str) -> list[list[str]]:
    if len(ics.encode("utf-8")) > MAX_ICAL_BYTES:
        raise ValueError
    physical = re.findall(r"[^\n]*\n|[^\n]+$", ics)
    if len(physical) > MAX_LINES:
        raise ValueError
    groups: list[list[str]] = []
    for line in physical:
        text = _without_line_ending(line)
        if not text or _CONTROL.search(text):
            raise ValueError
        if text.startswith((" ", "\t")):
            if not groups:
                raise ValueError
            groups[-1].append(line)
        else:
            groups.append([line])
    return groups


def _unfold(group: list[str]) -> str:
    return "".join((_without_line_ending(group[0]), *(_without_line_ending(line)[1:] for line in group[1:])))


def _lines(ics: str) -> list[str]:
    return [_unfold(group) for group in _line_groups(ics)]


def _content_line(line: str) -> tuple[str, Property]:
    head = []
    start = 0
    quoted = False
    for pos, char in enumerate(line):
        if char == '"':
            quoted = not quoted
        elif not quoted and char in ";:":
            head.append(line[start:pos])
            start = pos + 1
            if char == ":":
                break
    else:
        raise ValueError
    if not _TOKEN.fullmatch(head[0]):
        raise ValueError
    params = {}
    for part in head[1:]:
        key, separator, param = part.partition("=")
        key = key.upper()
        if not separator or not _TOKEN.fullmatch(key) or not param or key in params:
            raise ValueError
        params[key] = param.removeprefix('"').removesuffix('"')
    return head[0].upper(), Property(line[start:], params)


def _tree(ics: str) -> Component:
    root = None
    stack: list[Component] = []
    components = 0
    for line in _lines(ics):
        name, prop = _content_line(line)
        if name == "BEGIN":
            kind = prop.value.upper()
            if prop.params or components >= MAX_COMPONENTS:
                raise ValueError
            component = Component(kind)
            if stack:
                if kind not in ALLOWED_CHILDREN.get(stack[-1].name, ()):
                    raise ValueError
                stack[-1].children.append(component)
            elif root is None and kind == "VCALENDAR":
                root = component
            else:
                raise ValueError
            stack.append(component)
            components += 1
        elif not stack or name == "METHOD":
            raise ValueError
        elif name == "END":
            if prop.params or stack[-1].name != prop.value.upper():
                raise ValueError
            stack.pop()
        else:
            stack[-1].properties.setdefault(name, []).append(prop)
    if root is None or stack:
        raise ValueError
    return root


def _local_datetime(value: str) -> datetime:
    if _DATE_TIME.fullmatch(value) is None:
        raise ValueError
    return datetime.fromisoformat(value)


def _date_value(prop: Property) -> datetime:
    if prop.params.get("VALUE", "DATE-TIME").upper() == "DATE":
        if _DATE.fullmatch(prop.value) is None or "TZID" in prop.params:
            raise ValueError
        return datetime.fromisoformat(prop.value)
    if prop.params.get("VALUE", "DATE-TIME").upper() != "DATE-TIME":
        raise ValueError
    value = _local_datetime(prop.value)
    if value.tzinfo is not None and "TZID" in prop.params:
        raise ValueError
    return value


def _duration(prop: Property) -> tuple[timedelta, timedelta]:
    match = _DURATION.fullmatch(prop.value)
    if match is None or not any(match.groups()) or prop.value.endswith("T"):
        raise ValueError
    weeks, days, hours, minutes, seconds = (int(value or 0) for value in match.groups())
    nominal = timedelta(weeks=weeks, days=days)
    exact = timedelta(hours=hours, minutes=minutes, seconds=seconds)
    if not nominal and not exact:
        raise ValueError
    return nominal, exact


def _text_value(prop: Property) -> str:
    def unescape(match: re.Match) -> str:
        value = match[1]
        if value is None:
            raise ValueError
        return "\n" if value.lower() == "n" else value

    return _TEXT_ESCAPE.sub(unescape, prop.value)


def _parse(ics: str, *, native_source: bool = False, component_type: str = "VEVENT") -> EventCalendar:
    root = _tree(ics)
    if root.one("VERSION") != Property("2.0", {}) or not root.one("PRODID").value:
        raise ValueError
    scales = root.properties.get("CALSCALE", [])
    if scales and (len(scales) != 1 or scales[0].value.upper() != "GREGORIAN"):
        raise ValueError
    events = []
    zones = {}
    uid = None
    recurrence_ids = set()
    for component in root.children:
        if component.name == "VTIMEZONE":
            tzid = _text_value(component.one("TZID"))
            if not tzid or len(tzid) > 128 or tzid in zones or not component.children:
                raise ValueError
            zones[tzid] = component
            continue
        if component.name != component_type:
            raise ValueError
        props = component.properties
        if any(len(props.get(name, [])) > 1 for name in SINGLE_EVENT_PROPERTIES):
            raise ValueError
        uid_prop = component.one("UID")
        if uid_prop.params or not uid_prop.value.strip() or len(uid_prop.value.encode("utf-8")) > 1024:
            raise ValueError
        event_uid = _text_value(uid_prop)
        if uid is not None and uid != event_uid:
            raise ValueError
        uid = event_uid
        # Native Web serialization can omit DTSTAMP. Recipient PUT still
        # requires one, and an existing stamp must always be valid.
        if not native_source or "DTSTAMP" in props:
            if _date_value(component.one("DTSTAMP")).tzinfo is None:
                raise ValueError
        recurrence_id = component.one("RECURRENCE-ID") if "RECURRENCE-ID" in props else None
        if recurrence_id:
            _date_value(recurrence_id)
        instance_key = recurrence_id.value if recurrence_id else None
        if instance_key in recurrence_ids or (recurrence_id and "RRULE" in props):
            raise ValueError
        recurrence_ids.add(instance_key)
        if "DTSTART" in props:
            _date_value(component.one("DTSTART"))
        elif component_type == "VEVENT" and (not recurrence_id or component.one("STATUS").value.upper() != "CANCELLED"):
            raise ValueError
        if component_type == "VTODO" and "DUE" in props:
            _date_value(component.one("DUE"))
            if "DURATION" in props:
                raise ValueError
        if "DTEND" in props:
            _date_value(component.one("DTEND"))
            if "DURATION" in props:
                raise ValueError
        if "DURATION" in props:
            _duration(component.one("DURATION"))
        if "RRULE" in props:
            _rule_parts(component.one("RRULE").value)
        events.append(component)
    if uid is None:
        raise ValueError
    return EventCalendar(uid, events, zones)


def validate_calendar(
    ics: str, *, booking: bool = False, native_source: bool = False, component_type: str = "VEVENT"
) -> str | None:
    try:
        parsed = _parse(ics, native_source=native_source and not booking, component_type=component_type)
        if booking and (parsed.uid.lower().startswith("busy-") or not _is_concrete_booking(parsed)):
            return None
        return parsed.uid
    except (ValueError, OverflowError):
        return None


def _derived_stamp(event: Component) -> str:
    for name in ("LAST-MODIFIED", "CREATED"):
        try:
            return ical_utc(parse_ical_utc(event.one(name).value))
        except ValueError:
            continue
    return "19700101T000000Z"


def serve_full_calendar(ics: str, *, component_type: str = "VEVENT") -> str:
    """Complete DTSTAMP on the DAV copy of a validated native calendar."""
    events = _parse(ics, native_source=True, component_type=component_type).events
    if all("DTSTAMP" in event.properties for event in events):
        return ics
    remaining = iter(events)
    output = []
    for group in _line_groups(ics):
        output.extend(group)
        name, prop = _content_line(_unfold(group))
        if name == "BEGIN" and prop.value.upper() == component_type:
            event = next(remaining)
            if "DTSTAMP" not in event.properties:
                ending = "\r\n" if group[-1].endswith("\r\n") else "\n"
                output.append(f"DTSTAMP:{_derived_stamp(event)}{ending}")
    return "".join(output)


def _is_concrete_booking(parsed: EventCalendar) -> bool:
    if len(parsed.events) != 1:
        return False
    event = parsed.events[0]
    props = event.properties
    if props.keys() & RECURRENCE_PROPERTIES:
        return False
    all_day = event.one("DTSTART").params.get("VALUE", "DATE-TIME").upper() == "DATE"
    if not (all_day or "DTEND" in props or "DURATION" in props):
        return False
    return not any(
        name in props and event.one(name).value.upper() == value
        for name, value in (("STATUS", "CANCELLED"), ("TRANSP", "TRANSPARENT"))
    )


def _offset(value: str) -> timedelta:
    match = _OFFSET.fullmatch(value)
    if match is None:
        raise ValueError
    sign, hours, minutes, seconds = match.groups()
    result = timedelta(hours=int(hours), minutes=int(minutes), seconds=int(seconds or 0))
    if int(hours) > 23 or int(minutes) > 59 or int(seconds or 0) > 59 or (sign == "-" and not result):
        raise ValueError
    return -result if sign == "-" else result


def _rule_parts(rule: str) -> dict[str, str]:
    parts = {}
    for part in rule.upper().split(";"):
        key, separator, value = part.partition("=")
        if not separator or key in parts or not _TOKEN.fullmatch(key) or not value:
            raise ValueError
        parts[key] = value
    return parts


def _rule_numbers(parts: dict[str, str], key: str, limit: int, *, signed: bool = False) -> set[int]:
    if key not in parts:
        return set()
    values = parts[key].split(",")
    pattern = r"[+-]?[0-9]{1,2}" if signed else r"[0-9]{1,2}"
    if len(values) > limit * (2 if signed else 1) or any(
        re.fullmatch(pattern, item) is None or not 1 <= abs(int(item)) <= limit for item in values
    ):
        raise UnsupportedTimeFilter
    return {int(item) for item in values}


def _rule_weekdays(parts: dict[str, str]) -> set[tuple[int, int]]:
    if "BYDAY" not in parts:
        return set()
    values = parts["BYDAY"].split(",")
    if len(values) > 77:
        raise UnsupportedTimeFilter
    days = set()
    for value in values:
        match = re.fullmatch(r"([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)", value)
        if match is None:
            raise UnsupportedTimeFilter
        days.add((_WEEKDAYS.index(match[2]), int(match[1] or 0)))
    return days


def _month_days(
    year: int, month: int, default: int, month_days: set[int], weekdays: set[tuple[int, int]]
) -> list[int]:
    first_weekday, days = calendar.monthrange(year, month)
    if not month_days and not weekdays:
        return [default] if default <= days else []
    selected = {day if day > 0 else days + day + 1 for day in month_days}
    if weekdays:
        by_day = set()
        for weekday, ordinal in weekdays:
            first = 1 + (weekday - first_weekday) % 7
            if ordinal > 0:
                by_day.add(first + (ordinal - 1) * 7)
            elif ordinal < 0:
                last = first + (days - first) // 7 * 7
                by_day.add(last + (ordinal + 1) * 7)
            else:
                by_day.update(range(first, days + 1, 7))
        selected = selected & by_day if month_days else by_day
    return sorted(day for day in selected if 1 <= day <= days)


def _yearly_transitions(rule: dict[str, str], start: datetime, year: int):
    if rule.get("FREQ") != "YEARLY" or rule.keys() - {"FREQ", "BYMONTH", "BYDAY", "BYMONTHDAY"}:
        raise UnsupportedTimeFilter
    months = _rule_numbers(rule, "BYMONTH", 12)
    weekdays = _rule_weekdays(rule)
    month_days = _rule_numbers(rule, "BYMONTHDAY", 31, signed=True)
    if len(months) != 1 or any(not ordinal for _, ordinal in weekdays):
        raise UnsupportedTimeFilter
    month = next(iter(months))
    for day in _month_days(year, month, start.day, month_days, weekdays):
        yield start.replace(year=year, month=month, day=day)


def _zone_transitions(component: Component, year: int) -> list[tuple[datetime, tuple[timedelta, timedelta]]]:
    if len(component.children) > 32:
        raise UnsupportedTimeFilter
    transitions = {}
    for observance in component.children:
        supported = {"DTSTART", "TZOFFSETFROM", "TZOFFSETTO", "RRULE", "RDATE", "TZNAME", "COMMENT"}
        if observance.properties.keys() - supported:
            raise UnsupportedTimeFilter
        start = _date_value(observance.one("DTSTART"))
        if start.tzinfo is not None:
            raise ValueError
        previous = _offset(observance.one("TZOFFSETFROM").value)
        next_offset = _offset(observance.one("TZOFFSETTO").value)
        candidates = [start]
        if "RRULE" in observance.properties:
            rule = _rule_parts(observance.one("RRULE").value)
            for occurrence_year in range(max(start.year, year - 1), min(9999, year + 1) + 1):
                candidates.extend(
                    occurrence for occurrence in _yearly_transitions(rule, start, occurrence_year) if occurrence >= start
                )
        for rdate in observance.properties.get("RDATE", []):
            for value in rdate.value.split(","):
                occurrence = _date_value(Property(value, rdate.params))
                if occurrence.tzinfo is not None:
                    raise ValueError
                candidates.append(occurrence)
                if len(candidates) > 256:
                    raise UnsupportedTimeFilter
        for occurrence in candidates:
            instant = occurrence - previous
            offsets = previous, next_offset
            if instant in transitions and transitions[instant] != offsets:
                raise UnsupportedTimeFilter
            transitions[instant] = offsets
            if len(transitions) > 512:
                raise UnsupportedTimeFilter
    return sorted(transitions.items())


def _embedded_utc(component: Component, local: datetime) -> datetime:
    if local.year not in component.offset_years:
        if len(component.offset_years) >= 8:
            component.offset_years.pop(next(iter(component.offset_years)))
        component.offset_years[local.year] = _zone_transitions(component, local.year)
    ordered = component.offset_years[local.year]
    offset = ordered[0][1][0]
    for instant, (before, after) in ordered:
        # In a fold use the first occurrence; in a gap use the offset before it.
        if local < max(instant + before, instant + after):
            break
        offset = after
    return (local - offset).replace(tzinfo=UTC)


def _resolved_utc(value: datetime, prop: Property, zone: tzinfo, zones: dict[str, Component]) -> datetime:
    if value.tzinfo is not None:
        return value
    tzid = prop.params.get("TZID")
    if tzid in zones:
        return _embedded_utc(zones[tzid], value)
    if tzid:
        if not re.fullmatch(r"[A-Za-z0-9_+-]+(?:/[A-Za-z0-9_+-]+)*", tzid) or len(tzid) > 128:
            raise UnsupportedTimeFilter
        zone = ZoneInfo(tzid)
    return value.replace(tzinfo=zone).astimezone(UTC)


def _interval(
    event: Component, zone: tzinfo, zones: dict[str, Component],
    occurrence: datetime | None = None, occurrence_prop: Property | None = None,
    original: tuple[datetime, datetime] | None = None,
):
    start_prop = event.one("DTSTART")
    start = _date_value(start_prop)
    current = start if occurrence is None else occurrence
    current_prop = occurrence_prop or start_prop
    first = _resolved_utc(current, current_prop, zone, zones)
    all_day = start_prop.params.get("VALUE", "DATE-TIME").upper() == "DATE"
    if "DTEND" in event.properties:
        end_prop = event.one("DTEND")
        if end_prop.params.get("VALUE", "DATE-TIME").upper() != ("DATE" if all_day else "DATE-TIME"):
            raise ValueError
        end = _date_value(end_prop)
        if occurrence is None:
            last = _resolved_utc(end, end_prop, zone, zones)
        elif all_day:
            last = _resolved_utc(current + (end - start), current_prop, zone, zones)
        else:
            original_start, original_end = original or (
                _resolved_utc(start, start_prop, zone, zones), _resolved_utc(end, end_prop, zone, zones)
            )
            last = first + (original_end - original_start)
    elif "DURATION" in event.properties:
        nominal, exact = _duration(event.one("DURATION"))
        if all_day and exact:
            raise ValueError
        last = _resolved_utc(current + nominal, current_prop, zone, zones) + exact
    else:
        last = _resolved_utc(current + timedelta(days=1), current_prop, zone, zones) if all_day else first
    if last < first or (last == first and ("DTEND" in event.properties or "DURATION" in event.properties)):
        raise ValueError
    return first, last


def booking_interval(ics: str, zone: str) -> tuple[datetime, datetime] | None:
    try:
        parsed = _parse(ics)
        if parsed.uid.lower().startswith("busy-") or not _is_concrete_booking(parsed):
            return None
        return _interval(parsed.events[0], ZoneInfo(zone), parsed.zones)
    except (ValueError, ZoneInfoNotFoundError, OverflowError):
        return None


def expand_booking(ics: str, zone: str) -> str | None:
    """Emit the concrete occurrence in UTC for CALDAV:expand, preserving its other fields."""
    interval = booking_interval(ics, zone)
    if interval is None:
        return None
    depth = 0
    skip_zone = False
    output = []
    for line in _lines(ics):
        field, value = _content_line(line)
        if field == "BEGIN":
            depth += 1
            if depth == 2 and value.value.upper() == "VTIMEZONE":
                skip_zone = True
        if not skip_zone:
            if depth == 2 and field == "DTSTART":
                if value.params.get("VALUE", "DATE-TIME").upper() == "DATE":
                    return ics
                start, end = interval
                output.extend((f"DTSTART:{ical_utc(start)}", f"DTEND:{ical_utc(end)}"))
            elif depth != 2 or field not in ("DTEND", "DURATION"):
                output.append(line)
        if field == "END":
            if depth == 2:
                skip_zone = False
            depth -= 1
    return "\r\n".join((*output, ""))


def ical_utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("-", "").replace(":", "").replace("+0000", "Z")


def parse_ical_utc(value: str) -> datetime:
    parsed = _local_datetime(value)
    if parsed.tzinfo is None:
        raise ValueError
    return parsed


def overlaps(first: datetime, last: datetime, start: datetime | None, end: datetime | None) -> bool:
    if first == last:
        return (start is None or start <= first) and (end is None or first < end)
    return (start is None or start < last) and (end is None or first < end)


def _date_list(event: Component, name: str, zone: tzinfo, zones: dict[str, Component]) -> set[datetime]:
    dates = set()
    for prop in event.properties.get(name, []):
        for value in prop.value.split(","):
            candidate = Property(value, prop.params)
            dates.add(_resolved_utc(_date_value(candidate), candidate, zone, zones))
    return dates


def _recurrence_limit(budget: list[int], units: int = 1) -> None:
    budget[0] -= units
    if budget[0] < 0:
        raise UnsupportedTimeFilter


def _initial_period(
    seed: datetime, lower: datetime | None, duration: timedelta, frequency: str, interval: int, count: int
) -> int:
    if lower is None or count:
        return 0
    # Leave room for wall-time offsets and for variation in nominal duration.
    try:
        lower = lower.replace(tzinfo=None) - duration - timedelta(days=4)
    except OverflowError:
        return 0
    wall = seed.replace(tzinfo=None)
    if frequency in ("DAILY", "WEEKLY"):
        periods = (lower - wall).days // (1 if frequency == "DAILY" else 7)
    elif frequency == "MONTHLY":
        periods = (lower.year - wall.year) * 12 + lower.month - wall.month
    else:
        periods = lower.year - wall.year
    return max(0, periods // interval - 1)


def _period(
    seed: datetime, frequency: str, index: int, week_start: int,
    months: set[int], month_days: set[int], weekdays: set[tuple[int, int]],
) -> tuple[datetime, list[datetime]] | None:
    if frequency == "DAILY":
        try:
            day = seed + timedelta(days=index)
        except OverflowError:
            return None
        return day, [day]
    if frequency == "WEEKLY":
        try:
            monday_offset = (seed.weekday() - week_start) % 7
            first = seed + timedelta(days=index * 7 - monday_offset)
            selected = sorted((day - week_start) % 7 for day, _ in weekdays) or [monday_offset]
            dates = [first + timedelta(days=day) for day in selected]
        except OverflowError:
            return None
        return first, dates
    if frequency == "MONTHLY":
        year, month = divmod(seed.year * 12 + seed.month - 1 + index, 12)
        month += 1
        target_months = [month] if not months or month in months else []
    else:
        year = seed.year + index
        month = 1
        target_months = sorted(months) if months else (range(1, 13) if month_days or weekdays else [seed.month])
    if year > 9999:
        return None
    dates = [
        seed.replace(year=year, month=target, day=day)
        for target in target_months
        for day in _month_days(year, target, seed.day, month_days, weekdays)
    ]
    return seed.replace(year=year, month=month, day=1), dates


def _rule_occurrences(
    master: Component, zone: tzinfo, zones: dict[str, Component], lower: datetime | None,
    upper: datetime | None, budget: list[int], original: tuple[datetime, datetime],
):
    start_prop = master.one("DTSTART")
    seed = _date_value(start_prop)
    rule = _rule_parts(master.one("RRULE").value)
    frequency = rule.get("FREQ")
    if frequency not in ("DAILY", "WEEKLY", "MONTHLY", "YEARLY") or rule.keys() - {
        "FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "WKST",
    }:
        raise UnsupportedTimeFilter
    for key in ("INTERVAL", "COUNT"):
        if key in rule and re.fullmatch(r"[1-9][0-9]{0,5}", rule[key]) is None:
            raise UnsupportedTimeFilter
    count, interval = int(rule.get("COUNT", "0")), int(rule.get("INTERVAL", "1"))
    weekdays = _rule_weekdays(rule)
    month_days = _rule_numbers(rule, "BYMONTHDAY", 31, signed=True)
    months = _rule_numbers(rule, "BYMONTH", 12)
    week_start = _WEEKDAYS.index(rule.get("WKST", "MO"))
    if (
        (frequency == "DAILY" and (weekdays or month_days or months))
        or (frequency == "WEEKLY" and (month_days or months or any(ordinal for _, ordinal in weekdays)))
        or (frequency == "YEARLY" and not months and any(ordinal for _, ordinal in weekdays))
    ):
        raise UnsupportedTimeFilter
    until = None
    if "UNTIL" in rule:
        if count:
            raise ValueError
        raw = rule["UNTIL"]
        params = dict(start_prop.params)
        if raw.endswith("Z"):
            params.pop("TZID", None)
        until_prop = Property(raw, params)
        until = _resolved_utc(_date_value(until_prop), until_prop, zone, zones)
    index = _initial_period(seed, lower, original[1] - original[0], frequency, interval, count)
    emitted = 1  # DTSTART is the first instance counted by RRULE.
    ceiling = min(bound for bound in (until, upper, datetime.max.replace(tzinfo=UTC)) if bound is not None)
    while not count or emitted < count:
        _recurrence_limit(budget)
        period = _period(seed, frequency, index * interval, week_start, months, month_days, weekdays)
        if period is None:
            return
        floor, occurrences = period
        # A local timestamp can precede its represented UTC time by up to
        # one day, or follow it by up to one day. Compare wall values here.
        if floor.replace(tzinfo=UTC) - ceiling > timedelta(days=1):
            return
        for occurrence in occurrences:
            if occurrence <= seed:
                continue
            _recurrence_limit(budget)
            first, last = _interval(master, zone, zones, occurrence, original=original)
            if until is not None and first > until:
                continue
            emitted += 1
            if upper is None or first < upper:
                yield first, last
            if count and emitted >= count:
                return
        index += 1


def _recurrences(
    master: Component, zone: tzinfo, zones: dict[str, Component], lower: datetime | None,
    upper: datetime | None, budget: list[int],
):
    original = _interval(master, zone, zones)
    yield original
    date_type = master.one("DTSTART").params.get("VALUE", "DATE-TIME").upper()
    for prop in master.properties.get("RDATE", []):
        if prop.params.get("VALUE", "DATE-TIME").upper() != date_type:
            raise UnsupportedTimeFilter
        for value in prop.value.split(","):
            _recurrence_limit(budget)
            occurrence = Property(value, prop.params)
            yield _interval(master, zone, zones, _date_value(occurrence), occurrence, original)
    if "RRULE" in master.properties:
        yield from _rule_occurrences(master, zone, zones, lower, upper, budget, original)


def matches_time(
    ics: str, zone_name: str, start: datetime | None, end: datetime | None, budget: list[int],
    *, native_source: bool = False,
) -> bool:
    """Match the supported recurrence subset or fail the entire query explicitly."""
    try:
        parsed = _parse(ics, native_source=native_source)
        zone = ZoneInfo(zone_name)
        master = None
        replaced = set()
        matched = False
        for event in parsed.events:
            if "RECURRENCE-ID" not in event.properties:
                master = event
                continue
            rid = event.one("RECURRENCE-ID")
            if "RANGE" in rid.params or event.properties.keys() & {"RDATE", "EXDATE", "EXRULE"}:
                raise UnsupportedTimeFilter
            replaced.add(_resolved_utc(_date_value(rid), rid, zone, parsed.zones))
            if "DTSTART" in event.properties:
                first, last = _interval(event, zone, parsed.zones)
                matched |= overlaps(first, last, start, end)
        if matched or master is None:
            return matched
        if "EXRULE" in master.properties:
            raise UnsupportedTimeFilter
        excluded = replaced | _date_list(master, "EXDATE", zone, parsed.zones)
        for first, last in _recurrences(master, zone, parsed.zones, start, end, budget):
            if first not in excluded and overlaps(first, last, start, end):
                return True
        return False
    except (ValueError, ZoneInfoNotFoundError, OverflowError) as error:
        raise UnsupportedTimeFilter from error
