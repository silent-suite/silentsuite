"""Busy-add reports to scheduling shares after the Bridge's own calendar uploads."""

import base64
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import msgpack
import pytest
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305

from silentsuite_bridge import scheduler_busy, sharing_approvals

SOURCE = "C" * 32
OTHER = "D" * 32
TOKEN = "a" * 40


def ics(*lines):
    body = "\r\n".join(["UID:synthetic-event", "DTSTAMP:20260101T000000Z", *lines])
    return (
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Synthetic//EN\r\nBEGIN:VEVENT\r\n"
        f"{body}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    ).encode()


def zoned(vtimezone, *lines):
    body = "\r\n".join(["UID:synthetic-event", "DTSTAMP:20260101T000000Z", *lines])
    return (
        f"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Synthetic//EN\r\n{vtimezone}BEGIN:VEVENT\r\n"
        f"{body}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    ).encode()


def fixed_zone(tzid, offset):
    return (
        f"BEGIN:VTIMEZONE\r\nTZID:{tzid}\r\nBEGIN:STANDARD\r\nDTSTART:16010101T000000\r\n"
        f"TZOFFSETFROM:{offset}\r\nTZOFFSETTO:{offset}\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n"
    )


# Central European rules under a name no IANA lookup can resolve.
CENTRAL = (
    "BEGIN:VTIMEZONE\r\nTZID:Synthetic Central\r\n"
    "BEGIN:STANDARD\r\nDTSTART:19701025T030000\r\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\r\n"
    "TZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\n"
    "BEGIN:DAYLIGHT\r\nDTSTART:19700329T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\n"
    "TZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n"
)


def intervals(content, zone="Europe/Berlin"):
    return [
        (span["start"], span["end"])
        for span in scheduler_busy.busy_intervals([scheduler_busy.calendar_events(content)], zone)
    ]


# --- Interval builder ---------------------------------------------------------------


def test_timed_events_in_utc_and_named_zones():
    assert intervals(ics("DTSTART:20270110T100000Z", "DTEND:20270110T110000Z")) == [
        ("2027-01-10T10:00:00Z", "2027-01-10T11:00:00Z")
    ]
    assert intervals(ics("DTSTART;TZID=Europe/Berlin:20270710T100000", "DTEND;TZID=Europe/Berlin:20270710T113000")) == [
        ("2027-07-10T08:00:00Z", "2027-07-10T09:30:00Z")
    ]


def test_floating_times_use_the_share_zone_and_cover_a_repeated_hour():
    assert intervals(ics("DTSTART:20270110T100000", "DTEND:20270110T110000")) == [
        ("2027-01-10T09:00:00Z", "2027-01-10T10:00:00Z")
    ]
    assert intervals(ics("DTSTART:20270110T100000", "DTEND:20270110T110000"), "America/New_York") == [
        ("2027-01-10T15:00:00Z", "2027-01-10T16:00:00Z")
    ]
    # 02:30 happens twice on 31 October 2027 in Berlin; the earlier instant is used.
    assert intervals(ics("DTSTART:20271031T023000", "DTEND:20271031T030000")) == [
        ("2027-10-31T00:30:00Z", "2027-10-31T02:00:00Z")
    ]


def test_an_items_own_vtimezone_wins_over_one_seen_in_another_item():
    def item(offset):
        return zoned(
            fixed_zone("Customized Time Zone", offset),
            "DTSTART;TZID=Customized Time Zone:20270110T100000",
            "DTEND;TZID=Customized Time Zone:20270110T110000",
        )

    # The same TZID with different definitions: each item keeps its own.
    assert intervals(item("+0530")) == [("2027-01-10T04:30:00Z", "2027-01-10T05:30:00Z")]
    assert intervals(item("-0500")) == [("2027-01-10T15:00:00Z", "2027-01-10T16:00:00Z")]
    assert intervals(item("+0530")) == [("2027-01-10T04:30:00Z", "2027-01-10T05:30:00Z")]
    # An embedded definition also wins over the IANA zone of the same name.
    stale = zoned(
        fixed_zone("Europe/Berlin", "+0300"),
        "DTSTART;TZID=Europe/Berlin:20270110T100000",
        "DTEND;TZID=Europe/Berlin:20270110T110000",
    )
    assert intervals(stale) == [("2027-01-10T07:00:00Z", "2027-01-10T08:00:00Z")]


@pytest.mark.parametrize("zone", [CENTRAL, ""])
def test_skipped_and_repeated_hours_are_covered_with_either_zone_source(zone):
    tzid = "Synthetic Central" if zone else "Europe/Berlin"
    # 02:30 does not exist on 28 March 2027: the end may mean 00:30Z or 01:30Z.
    gap = zoned(zone, f"DTSTART;TZID={tzid}:20270328T010000", f"DTEND;TZID={tzid}:20270328T023000")
    assert intervals(gap) == [("2027-03-27T23:00:00Z", "2027-03-28T01:30:00Z")]
    # 02:30 happens twice on 31 October 2027: both readings are covered.
    fold = zoned(zone, f"DTSTART;TZID={tzid}:20271031T023000", f"DTEND;TZID={tzid}:20271031T030000")
    assert intervals(fold) == [("2027-10-31T00:30:00Z", "2027-10-31T02:00:00Z")]


def test_all_day_events_are_whole_days_in_the_share_zone():
    assert intervals(ics("DTSTART;VALUE=DATE:20270110")) == [("2027-01-09T23:00:00Z", "2027-01-10T23:00:00Z")]
    assert intervals(ics("DTSTART;VALUE=DATE:20270710", "DTEND;VALUE=DATE:20270712")) == [
        ("2027-07-09T22:00:00Z", "2027-07-11T22:00:00Z")
    ]
    assert intervals(ics("DTSTART;VALUE=DATE:20270110", "DURATION:P2D")) == [
        ("2027-01-09T23:00:00Z", "2027-01-11T23:00:00Z")
    ]


def test_duration_covers_nominal_days_and_exact_hours():
    assert intervals(ics("DTSTART:20270110T100000Z", "DURATION:PT90M")) == [
        ("2027-01-10T10:00:00Z", "2027-01-10T11:30:00Z")
    ]
    # One nominal day over the October change is 25 hours.
    assert intervals(ics("DTSTART;TZID=Europe/Berlin:20271030T120000", "DURATION:P1D")) == [
        ("2027-10-30T10:00:00Z", "2027-10-31T11:00:00Z")
    ]
    # Over the March change 24 exact hours end later than the nominal day.
    assert intervals(ics("DTSTART;TZID=Europe/Berlin:20270327T120000", "DURATION:PT24H")) == [
        ("2027-03-27T11:00:00Z", "2027-03-28T11:00:00Z")
    ]


def test_free_time_is_not_reported():
    assert intervals(ics("DTSTART:20270110T100000Z", "DTEND:20270110T110000Z", "TRANSP:TRANSPARENT")) == []
    assert intervals(ics("DTSTART:20270110T100000Z", "DTEND:20270110T110000Z", "STATUS:CANCELLED")) == []


@pytest.mark.parametrize(
    "extra",
    [
        "RRULE:FREQ=WEEKLY",
        "RDATE:20270111T100000Z",
        "EXDATE:20270110T100000Z",
        "RECURRENCE-ID:20270110T100000Z",
    ],
)
def test_recurring_items_are_never_reported(extra):
    with pytest.raises(scheduler_busy._Skip):
        scheduler_busy.calendar_events(ics("DTSTART:20270110T100000Z", "DTEND:20270110T110000Z", extra))


@pytest.mark.parametrize(
    "lines",
    [
        ("DTSTART:20270110T100000Z",),
        ("DTSTART:20270110T100000Z", "DTEND:20270110T100000Z"),
        ("DTSTART:20270110T100000Z", "DTEND:20270110T110000Z", "DURATION:PT1H"),
        ("DTSTART;TZID=Synthetic/Nowhere:20270110T100000", "DTEND;TZID=Synthetic/Nowhere:20270110T110000"),
        ("DTEND:20270110T110000Z",),
        ("DTSTART;TZID=America/New_York:20270110T100000Z", "DTEND;TZID=America/New_York:20270110T110000Z"),
        ("DTSTART:20270110T100000Z", "DTEND;TZID=America/New_York:20270110T110000Z"),
        ("A.DTSTART;TZID=America/New_York:20270110T100000Z", "DTEND;TZID=America/New_York:20270110T110000"),
        ("DTSTART;TZID=America/New_York:20270110T100000Z0", "DTEND;TZID=America/New_York:20270110T110000"),
    ],
)
def test_events_without_a_certain_interval_skip_the_report(lines):
    with pytest.raises(scheduler_busy._Skip):
        intervals(ics(*lines))


def test_items_without_events_or_unreadable_skip_the_report():
    todo = b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:x\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
    for content in (todo, b"not a calendar", b"\xff"):
        with pytest.raises(scheduler_busy._Skip):
            scheduler_busy.calendar_events(content)


# --- SDK session decode ---------------------------------------------------------------


def seal(key, message, associated):
    nonce = os.urandom(24)
    cipher = ChaCha20Poly1305(scheduler_busy.hchacha20(key, nonce[:16]))
    return nonce + cipher.encrypt(bytes(4) + nonce[16:], message, associated)


def stored_session(server_url, token):
    """A session in the SDK's Account.save(None) format with a synthetic identity."""
    main_key = os.urandom(32)
    main = scheduler_busy.hashlib.blake2b(
        b"", digest_size=32, key=main_key, salt=(1).to_bytes(8, "little") + bytes(8), person=b"Main    " + bytes(8)
    ).digest()
    account = {
        "version": 1,
        "key": seal(scheduler_busy.STORAGE_KEY, main_key, None),
        "user": {
            "username": "synthetic",
            "email": "synthetic@example.invalid",
            "pubkey": bytes(32),
            "encryptedContent": seal(main, os.urandom(64), None),
        },
        "serverUrl": server_url,
        "authToken": token,
    }
    stored = {"version": 1, "encryptedData": seal(scheduler_busy.STORAGE_KEY, msgpack.packb(account), bytes([1]))}
    return base64.urlsafe_b64encode(msgpack.packb(stored)).decode().rstrip("=")


def test_xchacha20_poly1305_matches_the_published_vectors():
    subkey = scheduler_busy.hchacha20(bytes(range(32)), bytes.fromhex("000000090000004a0000000031415927"))
    assert subkey.hex() == "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc"
    plaintext = (
        b"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, "
        b"sunscreen would be it."
    )
    sealed = bytes.fromhex(
        "404142434445464748494a4b4c4d4e4f5051525354555657"
        "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39"
        "ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9"
        "21f9664c97637da9768812f615c68b13b52ec0875924c1c7987947deafd8780acf49"
    )
    opened = scheduler_busy.xchacha_open(bytes(range(0x80, 0xA0)), sealed, bytes.fromhex("50515253c0c1c2c3c4c5c6c7"))
    assert opened == plaintext


def test_session_endpoint_reads_the_sdk_saved_session():
    account = SimpleNamespace(save=lambda key: stored_session("https://sync.example.invalid/base/", TOKEN))
    assert scheduler_busy.session_endpoint(account) == ("https://sync.example.invalid/base/", TOKEN)


def test_session_endpoint_matches_the_installed_sdk():
    # conftest mocks Etebase in pytest; a separate process uses the installed native SDK,
    # which must accept this session format and save the same endpoint back.
    code = """
import sys
from etebase import Account, Client
account = Account.restore(Client("synthetic", "https://ignored.example.invalid/"), sys.argv[1], None)
account.force_server_url("http://127.0.0.1:9/relay-capability/")
print(account.save(None))
"""
    result = subprocess.run(
        [sys.executable, "-c", code, stored_session("https://sync.example.invalid/", TOKEN)],
        capture_output=True, text=True, timeout=30,
    )
    assert result.returncode == 0, result.stderr
    saved = result.stdout.strip()
    account = SimpleNamespace(save=lambda key: saved)
    assert scheduler_busy.session_endpoint(account) == ("http://127.0.0.1:9/relay-capability/", TOKEN)


# --- Reports after an upload ------------------------------------------------------------


class FakeServer:
    def __init__(self, grants, busy_add_status=200, grants_status=200):
        self.requests = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _reply(self, status, body):
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):  # noqa: N802
                server.requests.append(("GET", self.path, self.headers["Authorization"], None))
                self._reply(grants_status, {"grants": grants} if grants_status == 200 else {"code": "not_found"})

            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                server.requests.append(("POST", self.path, self.headers["Authorization"], body))
                self._reply(busy_add_status, {"grant": {}} if busy_add_status == 200 else {"code": "stale"})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.httpd.server_port}/sync/"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def posts(self):
        return [request for request in self.requests if request[0] == "POST"]


def grant(grant_id, sources, *, mode="scheduler", zone="Europe/Berlin", generation=7, token="T" * 43):
    return {
        "id": grant_id, "sourceUid": sources[0], "mode": mode, "zone": zone, "generation": generation,
        "sourceToken": token, "sources": [{"uid": uid, "token": "S" * 20} for uid in sources],
    }


def item(uid, content, *, etag=None, deleted=False):
    return SimpleNamespace(uid=uid, etag=etag or f"{uid}-new", content=content, deleted=deleted, missing_content=False)


class FakeItems:
    def __init__(self, previous=None, updates=()):
        self.previous = previous or {}
        self.updates = list(updates)
        self.fetched = 0

    def fetch_updates(self, items, _options):
        self.fetched += 1
        return SimpleNamespace(data=self.updates)

    def item_revisions(self, current, _options):
        older = self.previous.get(current.uid)
        return SimpleNamespace(data=[current, older] if older is not None else [current])


@pytest.fixture
def server(monkeypatch):
    started = []

    def start(grants, *args, approved=None, **kwargs):
        fake = FakeServer(grants, *args, **kwargs)
        started.append(fake)
        monkeypatch.setattr(scheduler_busy, "session_endpoint", lambda account: (fake.base, TOKEN))
        # By default the owner approved every listed scheduling share as it is.
        if approved is None:
            approved = {
                listed["id"]: [sharing_approvals.Approval(
                    "scheduler", "read_write", frozenset((row["uid"], "events") for row in listed["sources"]),
                    listed["sourceUid"],
                )]
                for listed in grants if listed["mode"] == "scheduler"
            }
        monkeypatch.setattr(sharing_approvals, "load", lambda account: approved)
        return fake

    yield start
    for fake in started:
        fake.httpd.shutdown()
        fake.httpd.server_close()


OLD = ics("DTSTART:20270110T100000Z", "DTEND:20270110T110000Z")
NEW = ics("DTSTART;TZID=Europe/Berlin:20270112T100000", "DTEND;TZID=Europe/Berlin:20270112T113000")
EDITED, CREATED, DELETED = "E" * 32, "N" * 32, "X" * 32


def test_upload_reports_old_and_new_intervals_to_each_covering_share(server):
    fake = server([
        grant("synthetic-share-1", [SOURCE, OTHER]),
        grant("synthetic-share-2", [OTHER, SOURCE], zone="UTC", generation=3, token="U" * 43),
        grant("synthetic-share-3", [OTHER]),
        grant("synthetic-full", [SOURCE], mode="full"),
    ])
    items = FakeItems(previous={EDITED: item(EDITED, OLD, etag="old")})
    written = [
        item(EDITED, NEW),
        item(CREATED, ics("DTSTART;VALUE=DATE:20270115")),
        item(DELETED, None, deleted=True),
    ]
    scheduler_busy.report_upload(object(), items, SOURCE, written)

    assert fake.requests[0][:3] == ("GET", "/sync/api/v1/outbound-caldav/grants", f"Token {TOKEN}")
    posts = fake.posts()
    assert [post[1] for post in posts] == [
        "/sync/api/v1/outbound-caldav/grants/synthetic-share-1/busy-add",
        "/sync/api/v1/outbound-caldav/grants/synthetic-share-2/busy-add",
    ]
    changed = [{"sourceUid": SOURCE, "nativeUid": uid} for uid in (EDITED, CREATED, DELETED)]
    assert posts[0][3] == {
        "generation": 7,
        "sourceToken": "T" * 43,
        "changed": changed,
        "intervals": [
            {"start": "2027-01-12T09:00:00Z", "end": "2027-01-12T10:30:00Z"},
            {"start": "2027-01-10T10:00:00Z", "end": "2027-01-10T11:00:00Z"},
            {"start": "2027-01-14T23:00:00Z", "end": "2027-01-15T23:00:00Z"},
        ],
    }
    # All-day time follows each share's own zone.
    assert posts[1][3]["generation"] == 3 and posts[1][3]["sourceToken"] == "U" * 43
    assert posts[1][3]["intervals"][2] == {"start": "2027-01-15T00:00:00Z", "end": "2027-01-16T00:00:00Z"}


def test_busy_time_goes_only_to_shares_the_owner_approved(server):
    both = frozenset({(SOURCE, "events"), (OTHER, "events")})
    narrower = sharing_approvals.Approval("scheduler", "read_write", frozenset({(OTHER, "events")}), OTHER)
    exact = sharing_approvals.Approval("scheduler", "read_write", both, SOURCE)
    # The same calendars, but the owner approved bookings into OTHER, not SOURCE.
    moved = sharing_approvals.Approval("scheduler", "read_write", both, OTHER)
    fake = server([
        grant("synthetic-share-1", [SOURCE, OTHER]),
        grant("synthetic-share-2", [SOURCE]),
        grant("synthetic-share-3", [SOURCE]),
        grant("synthetic-share-4", [SOURCE, OTHER]),
        grant("synthetic-share-5", [OTHER, SOURCE]),
    ], approved={
        "synthetic-share-1": [exact],
        "synthetic-share-2": [narrower],
        "synthetic-share-3": [sharing_approvals.Approval("full", "read_write", frozenset({(SOURCE, "events")}))],
        "synthetic-share-4": [moved],
        "synthetic-share-5": [moved],
    })
    scheduler_busy.report_upload(object(), FakeItems(), SOURCE, [item(CREATED, OLD)])
    assert [post[1] for post in fake.posts()] == [
        "/sync/api/v1/outbound-caldav/grants/synthetic-share-1/busy-add",
        "/sync/api/v1/outbound-caldav/grants/synthetic-share-5/busy-add",
    ]

    fake = server([grant("synthetic-share", [SOURCE])], approved={})
    items = FakeItems()
    scheduler_busy.report_upload(object(), items, SOURCE, [item(CREATED, OLD)])
    assert fake.posts() == [] and items.fetched == 0


def test_no_request_when_no_share_covers_the_calendar(server):
    fake = server([grant("synthetic-share", [OTHER]), grant("synthetic-full", [SOURCE], mode="full")])
    items = FakeItems()
    scheduler_busy.report_upload(object(), items, SOURCE, [item(CREATED, OLD)])
    assert len(fake.requests) == 1 and fake.posts() == []
    assert items.fetched == 0


def test_recurring_old_version_skips_the_report(server):
    fake = server([grant("synthetic-share", [SOURCE])])
    recurring = ics("DTSTART:20270110T100000Z", "DTEND:20270110T110000Z", "RRULE:FREQ=DAILY")
    items = FakeItems(previous={EDITED: item(EDITED, recurring, etag="old")})
    scheduler_busy.report_upload(object(), items, SOURCE, [item(EDITED, NEW)])
    assert fake.posts() == []


def test_a_later_change_to_a_written_item_skips_the_report(server):
    fake = server([grant("synthetic-share", [SOURCE])])
    items = FakeItems(updates=[item(CREATED, OLD, etag="someone-else")])
    scheduler_busy.report_upload(object(), items, SOURCE, [item(CREATED, OLD)])
    assert fake.posts() == []


def test_missing_previous_content_skips_the_report(server):
    fake = server([grant("synthetic-share", [SOURCE])])
    previous = item(EDITED, None, etag="old")
    previous.missing_content = True
    scheduler_busy.report_upload(object(), FakeItems(previous={EDITED: previous}), SOURCE, [item(EDITED, NEW)])
    assert fake.posts() == []


def test_refusals_and_failures_never_raise(server, caplog):
    fake = server([grant("synthetic-share", [SOURCE])], busy_add_status=409)
    with caplog.at_level("DEBUG", logger="silentsuite-bridge.scheduler"):
        scheduler_busy.report_upload(object(), FakeItems(), SOURCE, [item(CREATED, OLD)])
    assert len(fake.posts()) == 1
    assert "HTTP 409" in caplog.text

    fake = server([], grants_status=404)
    scheduler_busy.report_upload(object(), FakeItems(), SOURCE, [item(CREATED, OLD)])
    assert fake.posts() == []

    # Logs carry no identifiers or times.
    for text in (CREATED, SOURCE, "2027", TOKEN):
        assert text not in caplog.text


def test_an_unreadable_session_never_raises():
    items = FakeItems()
    broken = SimpleNamespace(save=lambda key: "not a session")
    scheduler_busy.report_upload(broken, items, SOURCE, [item(CREATED, OLD)])
    assert items.fetched == 0
