"""Synthetic whole-resource and byte-preservation tests for linked DAV edits."""

from pathlib import Path

import pytest

from silentsuite_bridge.external_ical import (
    CalendarEditError,
    ComponentKey,
    EventUpdate,
    FieldChange,
    TemporalValue,
    apply_update,
    derive_dav_update,
    is_editable_resource,
)

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "external-caldav"
EDITABLE = "editable-event.ics"
RECURRING = "recurring-event.ics"
SCHEDULING = "scheduling-event.ics"
MASTER = ComponentKey("editable-event@example.invalid")
TITLE = b"SUMMARY:Review the workshop agenda"
SERIES_TITLE = b"SUMMARY:Weekly workshop\r\n"
OVERRIDE_TITLE = b"SUMMARY:Weekly workshop moved\r\n"


def _fixture(name=EDITABLE):
    return (FIXTURES / name).read_bytes()


def _with_event_lines(original, extra):
    return original.replace(b"END:VEVENT\r\n", extra + b"END:VEVENT\r\n", 1)


def _title_update(title="Revised workshop"):
    return EventUpdate(MASTER, (FieldChange("SUMMARY", "Review the workshop agenda", title),))


@pytest.mark.parametrize("name", [EDITABLE, RECURRING, SCHEDULING])
def test_exact_round_trip(name):
    original = _fixture(name)
    assert derive_dav_update(original, original) is None
    assert apply_update(original, None) == original


def test_normalized_whole_resource_changes_only_the_title():
    # The provider sends extensions, folded text, an attachment and an alarm.
    # An editor regenerates the envelope and stamps, drops opaque extensions,
    # and emits properties and subcomponents in its own order.
    description = b"Bring a list of topics to discuss.\r\n\t Please bring notes."
    original = _fixture().replace(
        b"BEGIN:VEVENT\r\n",
        b"X-EXAMPLE-CALENDAR-STATE:retained\r\nBEGIN:VEVENT\r\n",
    ).replace(b"DESCRIPTION:Bring a list of topics to discuss.", b"DESCRIPTION:" + description)
    original = _with_event_lines(
        original,
        b'X-EXAMPLE-EVENT-STATE;X-SOURCE="team:calendar,a":retained\r\n'
        b"SEQUENCE:2\r\nATTACH:https://example.invalid/agenda.pdf\r\n"
        b"BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\n",
    )
    submitted = (
        b"begin:vcalendar\r\nprodid:-//Example DAV Editor//EN\r\nversion:2.0\r\n"
        b"begin:vevent\r\nsummary;value=text:Revised workshop\r\n"
        b"location:Meeting room A\r\ndtend:20260324T143000Z\r\n"
        b"dtstart;value=date-time:20260324T140000Z\r\n"
        b"description:Bring a list of topics to discuss. Please bring notes.\r\n"
        b"uid:editable-event@example.invalid\r\ndtstamp:20260310T090000Z\r\n"
        b"last-modified:20260310T090000Z\r\n"
        b"attach:https://example.invalid/agenda.pdf\r\nsequence:2\r\n"
        b"begin:valarm\r\ntrigger:-PT15M\r\naction:DISPLAY\r\ndescription:Reminder\r\nend:valarm\r\n"
        b"end:vevent\r\nend:vcalendar\r\n"
    )
    assert is_editable_resource(original)
    update = derive_dav_update(original, submitted)
    assert update == _title_update()
    assert apply_update(original, update) == original.replace(TITLE, b"SUMMARY:Revised workshop")

    normalized_noop = submitted.replace(b"Revised workshop", b"Review the workshop agenda")
    assert normalized_noop != original
    assert derive_dav_update(original, normalized_noop) is None
    assert apply_update(original, derive_dav_update(original, normalized_noop)) == original


@pytest.mark.parametrize(
    ("old", "recurrence_id"),
    [
        (SERIES_TITLE, None),
        (OVERRIDE_TITLE, TemporalValue("tzid", "20260329T090000", "Europe/Vienna")),
    ],
)
def test_edit_recurring_master_or_existing_override(old, recurrence_id):
    original = _with_event_lines(
        _fixture(RECURRING),
        b"RDATE;TZID=Europe/Vienna:20260412T090000\r\nEXDATE;TZID=Europe/Vienna:20260405T090000\r\n",
    )
    submitted = original.replace(old, b"SUMMARY:Revised workshop\r\n")
    # Moving the override ahead of the master still targets the same component.
    start = submitted.index(b"BEGIN:VEVENT")
    cut = submitted.index(b"BEGIN:VEVENT", start + 1)
    end = submitted.index(b"END:VCALENDAR")
    reordered = submitted[:start] + submitted[cut:end] + submitted[start:cut] + submitted[end:]
    update = derive_dav_update(original, reordered)
    assert update.component_key == ComponentKey("recurring-event@example.invalid", recurrence_id)
    assert update.changes == (FieldChange("SUMMARY", old.decode()[8:-2], "Revised workshop"),)
    assert apply_update(original, update) == submitted


@pytest.mark.parametrize(
    ("form", "params", "start", "end", "rid", "moved"),
    [
        ("date", b";VALUE=DATE", b"20260324", b"20260325", b"20260331", b"20260401"),
        ("utc", b"", b"20260324T140000Z", b"20260324T143000Z", b"20260331T140000Z", b"20260331T141500Z"),
        ("floating", b"", b"20260324T140000", b"20260324T143000", b"20260331T140000", b"20260331T141500"),
    ],
)
def test_override_temporal_identity_preserves_original_form(form, params, start, end, rid, moved):
    original = _fixture().replace(
        b"DTSTART:20260324T140000Z\r\nDTEND:20260324T143000Z",
        b"DTSTART" + params + b":" + start + b"\r\nDTEND" + params + b":" + end,
    )
    original = _with_event_lines(original, b"RRULE:FREQ=WEEKLY;COUNT=3\r\n")
    override = (
        b"BEGIN:VEVENT\r\nUID:editable-event@example.invalid\r\nDTSTAMP:20260301T120000Z\r\n"
        b"RECURRENCE-ID" + params + b":" + rid + b"\r\n"
        b"DTSTART" + params + b":" + rid + b"\r\nSUMMARY:An occurrence\r\nEND:VEVENT\r\n"
    )
    original = original.replace(b"END:VCALENDAR", override + b"END:VCALENDAR")
    submitted = original.replace(b"DTSTART" + params + b":" + rid, b"DTSTART" + params + b":" + moved)
    update = derive_dav_update(original, submitted)
    assert update.component_key == ComponentKey(MASTER.uid, TemporalValue(form, rid.decode()))
    assert update.changes == (FieldChange(
        "DTSTART", TemporalValue(form, rid.decode()), TemporalValue(form, moved.decode()),
    ),)
    assert apply_update(original, update) == submitted


def test_all_day_range_preserves_exclusive_end():
    original = _fixture().replace(
        b"DTSTART:20260324T140000Z\r\nDTEND:20260324T143000Z",
        b"DTSTART;VALUE=DATE:20260324\r\nDTEND;VALUE=DATE:20260325",
    )
    submitted = original.replace(b":20260324\r\n", b":20260326\r\n").replace(b":20260325\r\n", b":20260327\r\n")
    assert apply_update(original, derive_dav_update(original, submitted)) == submitted
    bad_range = submitted.replace(b":20260327\r\n", b":20260326\r\n")
    with pytest.raises(CalendarEditError, match="^invalid_interval$"):
        derive_dav_update(original, bad_range)


def test_duration_survives_text_edit():
    original = _fixture().replace(b"DTEND:20260324T143000Z", b"DURATION:PT30M")
    assert apply_update(original, _title_update()) == original.replace(TITLE, b"SUMMARY:Revised workshop")


def test_typed_text_edit_unfolds_utf8_and_preserves_provider_parameters():
    original = _fixture().replace(
        TITLE,
        b'summary;LANGUAGE=de;X-SOURCE="work:calendar,a":Gr\xc3\r\n\t\xbc\xc3\x9fe',
    )
    new_title = "Ü" * 50 + ";,\\\nEND:VEVENT"
    update = EventUpdate(MASTER, (FieldChange("SUMMARY", "Grüße", new_title),))
    patched = apply_update(original, update)
    start, end = patched.index(b"summary;"), patched.index(b"DESCRIPTION:")
    assert patched[:start] + patched[end:] == original[:start] + original[original.index(b"DESCRIPTION:"):]
    raw_lines = patched[start:end].splitlines()
    assert all(len(line) <= 75 and line.decode("utf-8") for line in raw_lines)
    assert raw_lines[0].startswith(b'summary;LANGUAGE=de;X-SOURCE="work:calendar,a":')
    assert all(line.startswith(b" ") for line in raw_lines[1:])
    assert derive_dav_update(original, patched) == update
    assert patched.count(b"\r\nEND:VEVENT\r\n") == 1


def test_add_clear_and_explicit_field_noop():
    original = _fixture().replace(TITLE + b"\r\n", b"")
    assert apply_update(original, EventUpdate(MASTER, (FieldChange("SUMMARY", None, None),))) == original
    update = EventUpdate(MASTER, (FieldChange("SUMMARY", None, ""),))
    patched = apply_update(original, update)
    assert patched == _with_event_lines(original, b"SUMMARY:\r\n")
    assert derive_dav_update(original, patched) == update
    assert apply_update(patched, derive_dav_update(patched, original)) == original


def test_added_field_precedes_existing_alarm():
    original = _with_event_lines(
        _fixture().replace(TITLE + b"\r\n", b""),
        b"BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n",
    )
    update = EventUpdate(MASTER, (FieldChange("SUMMARY", None, "Revised workshop"),))
    expected = original.replace(b"BEGIN:VALARM", b"SUMMARY:Revised workshop\r\nBEGIN:VALARM")
    assert apply_update(original, update) == expected


def test_stale_before_value_is_refused_when_applying_dav_update():
    canonical = _fixture()
    submitted = canonical.replace(TITLE, b"SUMMARY:Revised workshop")
    update = derive_dav_update(canonical, submitted)
    newer = canonical.replace(TITLE, b"SUMMARY:Provider edit")
    with pytest.raises(CalendarEditError, match="^stale_field$"):
        apply_update(newer, update)


def test_scheduled_resource_preserves_alarm_and_attendees_and_refuses_edits():
    original = _fixture(SCHEDULING)
    assert not is_editable_resource(original)
    submitted = original.replace(b"SUMMARY:Workshop planning", b"SUMMARY:Revised workshop")
    with pytest.raises(CalendarEditError, match="^scheduling_object$"):
        derive_dav_update(original, submitted)
    update = EventUpdate(
        ComponentKey("scheduling-event@example.invalid"),
        (FieldChange("SUMMARY", "Workshop planning", "Revised workshop"),),
    )
    with pytest.raises(CalendarEditError, match="^scheduling_object$"):
        apply_update(original, update)
    assert apply_update(original, None) == original


@pytest.mark.parametrize(
    "extra",
    [
        b"ORGANIZER:mailto:organizer@example.invalid\r\n",
        b"ATTENDEE:mailto:attendee@example.invalid\r\n",
        b"BEGIN:VALARM\r\nACTION:EMAIL\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n",
    ],
)
def test_submission_cannot_add_scheduling_markers(extra):
    original = _fixture()
    with pytest.raises(CalendarEditError, match="^scheduling_object$"):
        derive_dav_update(original, _with_event_lines(original, extra))


@pytest.mark.parametrize(
    ("old", "new", "code"),
    [
        (TITLE, TITLE + b"\r\nSUMMARY:Second title", "ambiguous_property"),
        (TITLE, b"SUMMARY;LANGUAGE=en;language=de:Title", "ambiguous_parameter"),
        (TITLE, b"SUMMARY;LANGUAGE=en:Title", "unsupported_parameter_change"),
        (TITLE, b"SUMMARY:Unknown \\x escape", "invalid_text"),
        (TITLE, b"SUMMARY:Missing escape target\\", "invalid_text"),
        (b"LOCATION:Meeting room A", b"LOCATION:Meeting room A\r\nX-STATE:new", "unsupported_property_change"),
        (b"UID:editable-event", b"UID:other-event", "component_identity_changed"),
        (b"DTEND:20260324T143000Z", b"DURATION:PT30M", "unsupported_property_change"),
        (b"VERSION:2.0", b"VERSION:2.0\r\nMETHOD:PUBLISH", "scheduling_object"),
        (b"END:VCALENDAR", b"BEGIN:VTODO\r\nEND:VTODO\r\nEND:VCALENDAR", "unsupported_component"),
        (b"END:VCALENDAR", b"END:VCALENDAR\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR", "invalid_calendar"),
    ],
)
def test_ambiguous_submissions_are_refused(old, new, code):
    original = _fixture()
    with pytest.raises(CalendarEditError, match=f"^{code}$"):
        derive_dav_update(original, original.replace(old, new))


def test_opaque_provider_property_can_be_omitted_but_not_changed():
    prop = b'X-EXAMPLE-STATE;X-SOURCE="team:calendar,a":retained\r\n'
    original = _with_event_lines(_fixture(), prop)
    submitted = original.replace(prop, b"").replace(TITLE, b"SUMMARY:Revised workshop")
    assert apply_update(original, derive_dav_update(original, submitted)) == original.replace(
        TITLE, b"SUMMARY:Revised workshop",
    )
    with pytest.raises(CalendarEditError, match="^unsupported_property_change$"):
        derive_dav_update(original, original.replace(b":retained", b":edited"))


def test_recurring_ambiguous_edits_are_refused():
    original = _fixture(RECURRING)
    multiple_changes = original.replace(SERIES_TITLE, b"SUMMARY:Revised series\r\n").replace(
        OVERRIDE_TITLE, b"SUMMARY:Revised instance\r\n",
    )
    with pytest.raises(CalendarEditError, match="^multiple_component_changes$"):
        derive_dav_update(original, multiple_changes)
    with pytest.raises(CalendarEditError, match="^component_identity_changed$"):
        derive_dav_update(original, original.replace(b":20260329T090000", b":20260329T090100"))
    with pytest.raises(CalendarEditError, match="^unsupported_component_change$"):
        derive_dav_update(original, original.replace(b"TZNAME:CEST", b"TZNAME:Changed"))
    with pytest.raises(CalendarEditError, match="^unsupported_time_change$"):
        derive_dav_update(original, original.replace(b":20260329T113000", b":20260329T114500"))
    duplicate = original[original.rindex(b"BEGIN:VEVENT"):original.index(b"END:VCALENDAR")]
    with pytest.raises(CalendarEditError, match="^ambiguous_component$"):
        derive_dav_update(original, original.replace(b"END:VCALENDAR", duplicate + b"END:VCALENDAR"))
    assert not is_editable_resource(original.replace(b"RECURRENCE-ID;", b"RECURRENCE-ID;RANGE=THISANDFUTURE;"))


def test_altrep_edit_and_line_injection_are_refused():
    original = _fixture().replace(TITLE, TITLE.replace(b":", b';ALTREP="https://example.invalid/title":', 1))
    with pytest.raises(CalendarEditError, match="^unsupported_text$"):
        apply_update(original, _title_update())
    with pytest.raises(CalendarEditError, match="^invalid_text$"):
        apply_update(_fixture(), _title_update("New title\r\nATTENDEE:mailto:guest@example.invalid"))
