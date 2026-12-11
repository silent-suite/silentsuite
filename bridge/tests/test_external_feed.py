"""Read-only iCal feed provider, alone and driven by the external sync engine."""

from email.message import Message

import pytest

from silentsuite_bridge import external_feed
from silentsuite_bridge.external_caldav_wire import ReplicaRecord
from silentsuite_bridge.external_caldav_write import source_key
from silentsuite_bridge.external_feed import ICalFeedProvider, normalize_url, redact_url, split_feed
from silentsuite_bridge.external_provider import ProviderError, WriteNotAppliedError
from silentsuite_bridge.external_sync import ExternalSync
from tests.test_external_sync import BINDING, COMMON, HOST, Journal, Replica

FEED_URL = "https://indico.example.invalid/category/1/events.ics?user_token=secret"
TZ = (
    "BEGIN:VTIMEZONE\r\nTZID:Europe/Zurich\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\n"
    "TZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n"
)
UNUSED_TZ = TZ.replace("Europe/Zurich", "America/Chicago")


def event(uid, summary="Meeting", stamp="20261205T193300Z", extra=""):
    return (
        f"BEGIN:VEVENT\r\nSUMMARY:{summary}\r\nDTSTART:20261110T090000Z\r\nDTEND:20261110T100000Z\r\n"
        f"DTSTAMP:{stamp}\r\nUID:{uid}\r\n{extra}END:VEVENT\r\n"
    )


def feed(*parts, prelude="METHOD:PUBLISH\r\nX-WR-CALNAME:Category\r\n"):
    return ("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Indico//EN\r\n" + prelude
            + "".join(parts) + "END:VCALENDAR\r\n").encode()


def uids(resources):
    return sorted(uid for uid, _ in resources.values())


@pytest.mark.parametrize("value, expected", [
    ("webcal://example.invalid/a.ics?t=1", "https://example.invalid/a.ics?t=1"),
    ("WEBCALS://example.invalid/a.ics", "https://example.invalid/a.ics"),
    ("https://example.invalid:8443/a.ics", "https://example.invalid:8443/a.ics"),
    ("https://Indico.Example.INVALID:443/a.ics?t=1", "https://indico.example.invalid/a.ics?t=1"),
])
def test_feed_urls_normalize_to_https(value, expected):
    assert normalize_url(value) == expected


@pytest.mark.parametrize("value", [
    "http://example.invalid/a.ics", "https://user:pw@example.invalid/a.ics", "https://example.invalid/a.ics#x",
    "https://example.invalid", "ftp://example.invalid/a.ics", "https://exa mple.invalid/a.ics", "",
])
def test_unsafe_feed_urls_are_refused(value):
    with pytest.raises(ProviderError, match="invalid"):
        normalize_url(value)


@pytest.mark.parametrize("url", [
    FEED_URL,
    "https://calendar.google.com/calendar/ical/me%40example.invalid/private-0123abcd/basic.ics",
    "https://outlook.office365.com/owa/calendar/0123abcd@example.invalid/4567efgh/calendar.ics",
    "https://cloud.example.invalid:8443/remote.php/dav/public-calendars/AbCdEf123?export",
])
def test_redaction_keeps_only_the_origin(url):
    redacted = redact_url(url)
    assert redacted == url[:url.index("/", 8)] + "/..."
    assert not any(secret in redacted for secret in ("secret", "0123abcd", "AbCdEf123", "me%40"))


def test_split_groups_overrides_and_carries_only_referenced_timezones():
    override = event("series", "Moved", extra="RECURRENCE-ID;TZID=Europe/Zurich:20261117T100000\r\n")
    master = event("series", extra="RRULE:FREQ=WEEKLY\r\n").replace(
        "DTSTART:20261110T090000Z", "DTSTART;TZID=Europe/Zurich:20261110T100000")
    resources = split_feed(feed(UNUSED_TZ, TZ, override, master, event("single")))
    assert uids(resources) == ["series", "single"]
    body = next(raw for uid, raw in resources.values() if uid == "series").decode()
    assert "TZID:Europe/Zurich" in body and "America/Chicago" not in body
    assert body.index("RRULE") < body.index("RECURRENCE-ID")  # master first
    assert "METHOD" not in body and "X-WR-CALNAME" not in body
    assert body.startswith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//Bridge iCal feed//EN\r\n")


def test_regenerated_dtstamp_does_not_change_resources():
    first = split_feed(feed(event("a", stamp="20261205T193300Z")))
    again = split_feed(feed(event("a", stamp="20261206T080000Z")))
    edited = split_feed(feed(event("a", "Renamed", stamp="20261206T080000Z")))
    assert first == again != edited
    assert b"DTSTAMP:19700101T000000Z\r\n" in next(iter(first.values()))[1]


def test_last_modified_becomes_the_stable_dtstamp():
    resources = split_feed(feed(event("a", extra="LAST-MODIFIED:20261101T120000Z\r\n")))
    assert b"DTSTAMP:20261101T120000Z\r\n" in next(iter(resources.values()))[1]


def test_folded_lf_feed_keeps_content_and_uses_crlf():
    raw = feed(event("a", extra="DESCRIPTION:long\r\n  text\r\n")).replace(b"\r\n", b"\n")
    body = next(iter(split_feed(raw).values()))[1]
    assert b"DESCRIPTION:long\r\n  text\r\n" in body and b"\r\n" in body and b"\n\n" not in body


def test_unmappable_components_are_skipped():
    todo = "BEGIN:VTODO\r\nUID:task\r\nSUMMARY:Task\r\nEND:VTODO\r\n"
    no_uid = event("x").replace("UID:x\r\n", "")
    two_uids = event("y", extra="UID:z\r\n")
    bad_escape = event("corp\\event-1")  # "\e" is not a valid TEXT escape.
    assert uids(split_feed(feed(todo, no_uid, two_uids, bad_escape, event("ok")))) == ["ok"]


def padded(block, size):
    """Pad a component with X- lines to roughly size bytes."""
    line = "X-PAD:" + "x" * 70 + "\r\n"
    head, tail = block.rsplit("END:", 1)
    return head + line * (size // len(line)) + "END:" + tail


def zoned(uid):
    return event(uid).replace("DTSTART:20261110T090000Z", "DTSTART;TZID=Europe/Zurich:20261110T100000")


def test_an_oversized_event_is_skipped_and_the_rest_kept():
    big = padded(event("big"), external_feed._EVENT_BYTES)
    assert uids(split_feed(feed(big, event("small")))) == ["small"]


def test_a_shared_timezone_cannot_blow_up_the_feed(monkeypatch):
    # Each resource stays under the per-event cap, but the copies add up.
    zone = padded(TZ, external_feed._EVENT_BYTES - 4096)
    count = external_feed._TOTAL_BYTES // len(zone) + 8
    built = []
    envelope = external_feed._calendar_envelope
    monkeypatch.setattr(external_feed, "_calendar_envelope", lambda raw: built.append(1) or envelope(raw))
    with pytest.raises(ProviderError, match="incomplete"):
        split_feed(feed(zone, *(zoned(f"e{i}") for i in range(count))))
    assert len(built) <= external_feed._TOTAL_BYTES // len(zone)


def test_many_events_sharing_a_timezone_fit():
    resources = split_feed(feed(TZ, *(zoned(f"e{i}") for i in range(external_feed._MAX_EVENTS))))
    assert len(resources) == external_feed._MAX_EVENTS


def test_a_byte_order_mark_is_accepted():
    assert uids(split_feed(b"\xef\xbb\xbf" + feed(event("a")))) == ["a"]


def test_an_empty_feed_has_no_events():
    assert split_feed(feed()) == {}


@pytest.mark.parametrize("raw, code", [
    (feed(event("a"))[:-15], "incomplete"),  # truncated: END:VCALENDAR missing
    (b"<html>login</html>", "unsupported"),
    (feed(event("a")).replace(b"END:VEVENT", b"END:VTODO"), "unsupported"),
])
def test_broken_feeds_never_read_as_removals(raw, code):
    with pytest.raises(ProviderError, match=code):
        split_feed(raw)


class FakeResponse:
    def __init__(self, status, body=b"", content_type="text/calendar; charset=utf-8", headers=None, chunk=65536):
        self.status = status
        self.body = body
        self.chunk = chunk
        self.headers = Message()
        self.headers["Content-Type"] = content_type
        for name, value in (headers or {}).items():
            self.headers[name] = value

    def getheader(self, name, default=None):
        return self.headers.get(name, default)

    def read1(self, limit):
        data, self.body = self.body[:min(limit, self.chunk)], self.body[min(limit, self.chunk):]
        return data

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


@pytest.fixture
def http(monkeypatch):
    calls = []
    state = {"response": FakeResponse(200, feed(event("a")))}

    class Connection:
        def __init__(self, host, port, *, timeout, context):
            calls.append((host, port))
            self.sock = None

        def connect(self):
            self.sock = object()

        def request(self, method, target, headers):
            calls.append((method, target))

        def getresponse(self):
            response = state["response"]
            if isinstance(response, Exception):
                raise response
            return response

        def close(self):
            pass

    monkeypatch.setattr(external_feed.http.client, "HTTPSConnection", Connection)
    return state, calls


def test_one_get_per_cycle_with_the_full_query(http):
    state, calls = http
    provider = ICalFeedProvider(FEED_URL)
    info = provider.discover()
    provider.inventory()
    provider.read(next(iter(provider.inventory().members)))
    assert calls == [("indico.example.invalid", None), ("GET", "/category/1/events.ics?user_token=secret")]
    assert info.url == "https://indico.example.invalid/..."
    assert "secret" not in info.principal and info.capabilities == external_feed.READ_ONLY
    assert source_key(info.url, info.principal) != source_key(*_info("https://indico.example.invalid/x?t=2"))


def _info(url):
    provider = ICalFeedProvider(url)
    provider._resources = {}
    info = provider.discover()
    return info.url, info.principal


@pytest.mark.parametrize("response, code", [
    (FakeResponse(302, headers={"Location": "/login"}), "denied"),
    (FakeResponse(403), "denied"),
    (FakeResponse(401), "unauthorized"),
    (FakeResponse(404), "missing"),
    (FakeResponse(503), "unavailable"),
    (FakeResponse(200, b"<html/>", "text/html"), "unsupported"),
    (FakeResponse(200, b"x" * (8 << 20) + b"x"), "incomplete"),
    (TimeoutError(), "unavailable"),
])
def test_http_failures_map_to_provider_codes(http, response, code):
    http[0]["response"] = response
    with pytest.raises(ProviderError, match=code):
        ICalFeedProvider(FEED_URL).discover()


@pytest.mark.parametrize("status, header, expected", [
    (429, "120", 120), (503, "30", 30), (429, "\u00b2", None), (429, "9" * 5000, None), (429, None, None),
])
def test_rate_limit_keeps_a_sane_retry_after(http, status, header, expected):
    http[0]["response"] = FakeResponse(status, headers={"Retry-After": header} if header else {})
    with pytest.raises(ProviderError) as error:
        ICalFeedProvider(FEED_URL).discover()
    assert (error.value.code, error.value.retry_after) == ("rate_limited", expected)


@pytest.mark.parametrize("headers", [
    {"Content-Length": "999999"},  # The connection closed early.
    {"Content-Length": str(9 << 20)},
    {"Content-Encoding": "gzip"},
])
def test_short_oversized_or_encoded_bodies_are_incomplete(http, headers):
    http[0]["response"] = FakeResponse(200, feed(event("a")), headers=headers)
    with pytest.raises(ProviderError, match="incomplete"):
        ICalFeedProvider(FEED_URL).discover()


def test_a_trickling_server_hits_the_whole_exchange_deadline(http, monkeypatch):
    clock = iter(range(0, 10_000, 7))
    monkeypatch.setattr(external_feed.time, "monotonic", lambda: next(clock))
    http[0]["response"] = FakeResponse(200, feed(*(event(f"e{i}") for i in range(50))), chunk=16)
    with pytest.raises(ProviderError, match="unavailable"):
        ICalFeedProvider(FEED_URL).discover()


def test_another_feed_cannot_take_over_a_connection(http):
    principal = ICalFeedProvider(FEED_URL).discover().principal
    with pytest.raises(ProviderError, match="denied"):
        ICalFeedProvider(FEED_URL.replace("secret", "other"), expected_principal=principal).discover()


def test_writes_are_refused_without_being_sent(http):
    provider = ICalFeedProvider(FEED_URL)
    for call in (lambda: provider.create("x", b"", authorize=None), lambda: provider.update("x", b"", '"e"',
                 authorize=None), lambda: provider.delete("x", '"e"', authorize=None)):
        with pytest.raises(WriteNotAppliedError, match="denied"):
            call()
    with pytest.raises(ProviderError, match="denied"):
        provider.new_href()
    assert http[1] == []


def test_every_inventory_is_the_whole_feed(http):
    state, _ = http
    state["response"] = FakeResponse(200, feed(event("a"), event("b"), event("c")))
    first = ICalFeedProvider(FEED_URL).inventory()
    assert first.full and first.authoritative and len(first.members) == 3 and not first.deleted
    assert first.token is None  # Nothing for removals to go stale against.


class Feed:
    """Serves a mutable feed through ICalFeedProvider without the network."""

    def __init__(self, monkeypatch, *events):
        self.raw = feed(*events)
        monkeypatch.setattr(ICalFeedProvider, "_fetch", lambda provider: self.raw)

    def set(self, *events):
        self.raw = feed(*events)


def _engine(journal, replica):
    return ExternalSync(ICalFeedProvider(FEED_URL), replica, journal, **BINDING)


def _live(replica):
    return sorted(r.body.decode().split("UID:")[1].split("\r\n")[0] for r in replica.records.values()
                  if r.kind == "event" and r.meta["visibility"] == "live")


@pytest.fixture
def mirror(monkeypatch):
    source = Feed(monkeypatch, event("a"), event("b"), event("c"))
    info = ICalFeedProvider(FEED_URL).discover()
    journal, replica = Journal(), Replica()
    replica.records["control"] = ReplicaRecord(
        "control", "control", dict(COMMON, externalKind="control"),
        dict(COMMON, ownerHostId=HOST, state="active", sourceKey=source_key(info.url, info.principal),
             capabilities=dict(external_feed.READ_ONLY), lastConfirmedExchange=None))
    ExternalSync.initialize(journal, **BINDING)
    return source, journal, replica


def test_engine_mirrors_a_feed_without_dtstamp_churn(mirror):
    source, journal, replica = mirror
    result = _engine(journal, replica).cycle()
    assert (result.changed, result.held) == (3, 0) and _live(replica) == ["a", "b", "c"]
    assert all(not any(r.meta["capabilities"][k] for k in ("create", "update", "delete"))
               for r in replica.records.values() if r.kind == "event")
    commits = len(replica.commits)
    source.set(event("a", stamp="20261224T000000Z"), event("b", stamp="20261224T000000Z"),
               event("c", stamp="20261224T000000Z"))
    assert _engine(journal, replica).cycle().changed == 0 and len(replica.commits) == commits


def test_engine_applies_edits_additions_and_batch_removals(mirror):
    source, journal, replica = mirror
    _engine(journal, replica).cycle()
    source.set(event("a", "Renamed"), event("d"))
    result = _engine(journal, replica).cycle()
    assert result.held == 0 and _live(replica) == ["a", "d"]
    renamed = [r for r in replica.records.values() if r.kind == "event" and b"UID:a" in r.body]
    assert b"SUMMARY:Renamed" in renamed[0].body
    assert _engine(journal, replica).cycle().changed == 0


def test_engine_follows_a_moved_event(mirror):
    source, journal, replica = mirror
    _engine(journal, replica).cycle()
    moved = event("b").replace("20261110T090000Z", "20261111T140000Z").replace("20261110T100000Z", "20261111T150000Z")
    source.set(event("a"), moved, event("c"))
    assert _engine(journal, replica).cycle().changed == 1
    body, = [r.body for r in replica.records.values() if r.kind == "event" and b"UID:b" in r.body]
    assert b"DTSTART:20261111T140000Z" in body and b"DTEND:20261111T150000Z" in body


def test_engine_keeps_events_while_the_feed_fails(mirror, monkeypatch):
    _, journal, replica = mirror
    _engine(journal, replica).cycle()

    def fail(provider):
        raise ProviderError("denied")
    monkeypatch.setattr(ICalFeedProvider, "_fetch", fail)
    with pytest.raises(ProviderError, match="denied"):
        _engine(journal, replica).cycle()
    assert _live(replica) == ["a", "b", "c"]


def _cycle_to(source, journal, replica, *uids):
    source.set(*(event(uid) for uid in uids))
    result = _engine(journal, replica).cycle()
    return result.held, _live(replica)


def test_an_event_that_returns_is_restored_and_removals_continue(mirror):
    source, journal, replica = mirror
    steps = [("a", "b", "c"), ("a",), ("a", "b"), ("a", "b", "e"), ("a", "b"), ("a", "b")]
    assert [_cycle_to(source, journal, replica, *uids) for uids in steps] == [(0, list(uids)) for uids in steps]
    restored = [r for r in replica.records.values() if r.kind == "event" and b"UID:b" in r.body]
    assert len(restored) == 1  # Same SDK item, deleted and then live again.
    assert replica.records["control"].body["lastConfirmedExchange"] is not None


def test_a_capped_batch_of_removals_resumes_and_misses_nothing(mirror):
    source, journal, replica = mirror
    many = [f"x{i:02}" for i in range(17)]
    assert _cycle_to(source, journal, replica, "a", *many) == (0, ["a", *many])
    held, live = _cycle_to(source, journal, replica, "a", "e")
    assert held == 1 and len(live) == 3  # 16 probes per cycle; one removal waits.
    assert _cycle_to(source, journal, replica, "a") == (0, ["a"])


def test_a_restored_event_follows_later_edits(mirror):
    source, journal, replica = mirror
    _cycle_to(source, journal, replica, "a", "b")
    _cycle_to(source, journal, replica, "a")
    assert _cycle_to(source, journal, replica, "a", "b") == (0, ["a", "b"])
    source.set(event("a"), event("b", "Edited after restore"))
    assert _engine(journal, replica).cycle().changed == 1
    body, = [r.body for r in replica.records.values() if r.kind == "event" and b"UID:b" in r.body]
    assert b"SUMMARY:Edited after restore" in body
