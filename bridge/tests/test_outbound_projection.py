"""The Bridge and web share the same full-detail recipient formats."""

import json
import re
from pathlib import Path

import pytest

from silentsuite_bridge.outbound_projection import ITEM_LIMITS, ProjectionError, new_href, project, read_note

CORPUS = Path(__file__).resolve().parents[2] / "packages" / "core" / "fixtures" / "item-format"
FORMATS = {"vevent": "events", "vtodo": "tasks", "vcard": "contacts"}
FIXTURES = json.loads((CORPUS / "manifest.json").read_text(encoding="utf-8"))["fixtures"]
FLOATING = (
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:floating\r\n"
    "DTSTART:20260313T090000\r\nDURATION:PT30M\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
)


@pytest.mark.parametrize("fixture", FIXTURES, ids=[fixture["path"] for fixture in FIXTURES])
def test_shared_native_item_formats_keep_original_bytes(fixture):
    raw = (CORPUS / fixture["path"]).read_bytes()
    content, uid = project(FORMATS[fixture["kind"]], raw, {})
    assert content.encode() == raw
    assert uid == fixture["expected"]["uid"]


def test_floating_event_and_bare_task_match_web_projection():
    assert project("events", FLOATING.encode(), {}) == (FLOATING, "floating")
    raw = "BEGIN:VTODO\nUID:todo\nDUE:20260313T090000\nEND:VTODO\n"
    wrapped = (
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//EN\r\n"
        "BEGIN:VTODO\nUID:todo\nDUE:20260313T090000\nEND:VTODO\r\nEND:VCALENDAR\r\n"
    )
    assert project("tasks", raw.encode(), {}) == (wrapped, "todo")


def test_native_vcard_4_keeps_version_groups_and_data_uris():
    raw = (
        b"BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:synthetic\r\nFN:Fixture\r\n"
        b"item1.TEL;VALUE=uri:tel:+1-555-0100\r\nPHOTO:data:image/png;base64,AAAA\r\nEND:VCARD\r\n"
    )
    content, uid = project("contacts", raw, {})
    assert content.encode() == raw
    assert uid == "urn:uuid:synthetic"


def test_note_export_quotes_title_and_keeps_body_bytes():
    title = 'Réunion "A"\\\n\u2028'
    raw = "\r\nAgenda\r\n😀\n\n"
    content, uid = project("notes", raw.encode(), {"name": title, "mtime": 0})
    expected = '---\ntitle: "Réunion \\"A\\"\\\\\\n\\u2028"\nmodified: 1970-01-01T00:00:00.000Z\n---\n'
    assert content == expected + raw
    assert uid is None
    assert read_note(content) == (title, raw)
    assert project("notes", raw.encode(), {"name": " ", "mtime": "0"}) == ("---\n---\n" + raw, None)
    assert read_note("---\nMarkdown horizontal rule\n") == (None, "---\nMarkdown horizontal rule\n")
    assert re.fullmatch(r"reunion-a-[0-9a-f]{6}\.md", new_href("notes", {"name": title}))
    assert re.fullmatch(r"note-[0-9a-f]{6}\.md", new_href("notes", {"name": "東京"}))


@pytest.mark.parametrize("kind", ITEM_LIMITS)
def test_projection_flags_size_in_utf8_bytes(kind):
    raw = "é".encode() * (ITEM_LIMITS[kind] // 2 + 1)
    with pytest.raises(ProjectionError, match="^item_too_large$"):
        project(kind, raw, {})


def test_note_frontmatter_counts_towards_item_limit():
    with pytest.raises(ProjectionError, match="^item_too_large$"):
        project("notes", b"x" * ITEM_LIMITS["notes"], {"name": "Title", "mtime": 0})


def test_note_requires_a_supported_title_scalar_when_frontmatter_is_present():
    with pytest.raises(ProjectionError):
        read_note("---\ntitle: first\n  second\n---\nBody\n")


def test_escaped_surrogate_pairs_become_one_character():
    content = '---\ntitle: "\\ud83d\\ude00 \\uD83D\\uDE00 lone \\ud83d"\n---\nBody\n'
    assert read_note(content) == ("😀 😀 lone \ufffd", "Body\n")


@pytest.mark.parametrize("content", [
    "---\n# Heading\n---\nBody",
    "---\nproject: Orion\n---\nBody",
    "---\ntitle: Kept\ntags: [a, b]\n---\nBody",
    "---\ntitle: One\ntitle: Two\n---\nBody",
    "---\nmodified: 2026-12-01T10:00:00.000Z\nmodified: 2026-12-02T10:00:00.000Z\n---\nBody",
    "---\ntitle: Kept\n  more\n---\nBody",
], ids=["heading", "custom-field", "field-beside-title", "repeated-title", "repeated-modified", "continuation"])
def test_note_header_the_export_does_not_write_is_refused(content):
    # Saving only the body would silently drop the header text.
    with pytest.raises(ProjectionError):
        read_note(content)


@pytest.mark.parametrize("content,title,body", [
    (project("notes", b"# Body\n", {"name": 'Caf\u00e9: "quoted"', "mtime": 0})[0], 'Caf\u00e9: "quoted"', "# Body\n"),
    ("---\nmodified: 2026-12-01T10:00:00.000Z\n---\nBody", None, "Body"),
    ("---\n---\nBody", None, "Body"),
    ("---\r\n\r\ntitle: Kept\r\n\r\n---\r\nBody", "Kept", "Body"),
    ("# Heading\n\n---\nproject: Orion\n", None, "# Heading\n\n---\nproject: Orion\n"),
    ("---\nproject: Orion\n", None, "---\nproject: Orion\n"),
], ids=["exported", "modified-only", "empty", "blank-lines-crlf", "plain-markdown", "unclosed"])
def test_note_header_the_export_writes_is_read_and_the_body_kept(content, title, body):
    assert read_note(content) == (title, body)
