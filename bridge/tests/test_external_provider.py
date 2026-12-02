"""Synthetic origin, ACL, inventory and conditional write tests at the HTTPS boundary."""

import ssl
from email.message import Message
from http.server import BaseHTTPRequestHandler, HTTPServer
from io import BytesIO
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from xml.etree import ElementTree as ET

import pytest

from silentsuite_bridge.external_provider import CalDAVProvider, ProviderError, WriteNotAppliedError

ORIGIN = "https://calendar.example.invalid"
COL = "/work/"
EVENT = COL + "a.ics"
FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "external-caldav"
DAV = "{DAV:}"
NS = 'xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"'
KIND = "<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>"
PRINCIPAL = "<D:current-user-principal><D:href>/people/demo</D:href></D:current-user-principal>"
REPORT = ("<D:supported-report-set><D:supported-report><D:report><D:sync-collection/></D:report>"
          "</D:supported-report></D:supported-report-set>")


def _body(name="editable-event.ics"):
    return (FIXTURES / name).read_bytes()


def _acl(*rights):
    privs = "".join(f"<D:privilege><D:{right}/></D:privilege>" for right in rights)
    return f"<D:current-user-privilege-set>{privs}</D:current-user-privilege-set>"


def _propstat(props, status="200 OK"):
    return f"<D:propstat><D:prop>{props}</D:prop><D:status>HTTP/1.1 {status}</D:status></D:propstat>"


def _row(path, contents):
    return f"<D:response><D:href>{path}</D:href>{contents}</D:response>"


def _xml(*rows, token=None):
    cursor = "" if token is None else f"<D:sync-token>{token}</D:sync-token>"
    return Response(207, (f"<D:multistatus {NS}>" + "".join(rows) + cursor + "</D:multistatus>").encode())


def _calendar(*privileges, sync=False, principal=PRINCIPAL, components=""):
    props = KIND + principal + _acl(*privileges) + components + (REPORT if sync else "")
    return _xml(_row(COL, _propstat(props)))


def _item(*privileges, etag='"v1"', path=EVENT):
    props = f"<D:resourcetype/><D:getetag>{etag}</D:getetag>" + _acl(*privileges)
    return _xml(_row(path, _propstat(props)))


def _get(body=None, etag='"v1"', mime="text/calendar"):
    headers = {"ETag": etag} if etag else {}
    return Response(200, _body() if body is None else body, mime, **headers)


class Response(BytesIO):
    def __init__(self, status, data=b"", mime="application/xml", **headers):
        super().__init__(data)
        self.status = status
        self.headers = Message()
        self.headers["Content-Type"] = mime
        for key, value in headers.items():
            self.headers[key] = value

    def getheader(self, name, default=None):
        return self.headers.get(name, default)


class Wire:
    def __init__(self):
        self.replies = []
        self.calls = []
        self.sock = self

    def connection(self, host, port, *, timeout, context):
        assert (host, port) == ("calendar.example.invalid", None)
        assert timeout > 0 and context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
        return self

    def set_debuglevel(self, level):
        assert level == 0

    def connect(self):
        pass

    def shutdown(self, how):
        raise AssertionError("Synthetic response exceeded the transport deadline")

    def request(self, method, path, *, body, headers):
        assert headers["Authorization"].startswith("Basic ")
        assert headers["Accept-Encoding"] == "identity"
        self.calls.append((method, path, body, headers))

    def getresponse(self):
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    def close(self):
        pass


@pytest.fixture
def endpoint():
    wire = Wire()
    with patch("silentsuite_bridge.external_provider.http.client.HTTPSConnection", wire.connection):
        yield CalDAVProvider(ORIGIN + COL, "demo", "synthetic"), wire
    assert not wire.replies


def test_discovery_uses_selected_collection_and_authenticated_principal(endpoint):
    provider, wire = endpoint
    wire.replies.append(_calendar("read", "bind", sync=True))
    info = provider.discover()
    assert info.url == ORIGIN + COL and info.principal == ORIGIN + "/people/demo"
    assert info.supports_sync
    assert info.capabilities == dict(read=True, create=True, update=False, delete=False)
    method, path, body, headers = wire.calls[0]
    assert (method, path, headers["Depth"]) == ("PROPFIND", COL, "0")
    assert ET.fromstring(body).find(f"{DAV}prop/{DAV}current-user-privilege-set") is not None
    wire.replies.append(_calendar("read", principal=PRINCIPAL.replace("demo", "someone-else")))
    with pytest.raises(ProviderError, match="^denied$"):
        provider.discover()


@pytest.mark.parametrize("url", ["http://calendar.example.invalid/work/", ORIGIN + "/user/../work/",
                                 "https://demo:synthetic@calendar.example.invalid/work/", ORIGIN + "/work/?secret=1"])
def test_selected_url_is_checked_before_transport(url):
    with pytest.raises(ProviderError, match="^invalid$"):
        CalDAVProvider(url, "demo", "synthetic")


@pytest.mark.parametrize("path", ["https://elsewhere.invalid/work/a.ics", "//elsewhere.invalid/work/a.ics",
                                  "/elsewhere/a.ics", "../secret", COL + "%2e%2e", "x%2fy", "x%252fy",
                                  "a.ics?q=1", COL, COL.rstrip("/"), "nested/a.ics", "x%5cy", "x%0ay"])
def test_member_requests_never_leave_the_collection(endpoint, path):
    provider, wire = endpoint
    with pytest.raises(ProviderError, match="^invalid$"):
        provider.delete(path, '"v1"', authorize=lambda: True)
    assert not wire.calls


def test_vevent_and_read_privilege_required(endpoint):
    provider, wire = endpoint
    components = '<C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>'
    wire.replies.extend([_calendar("read", components=components), _calendar("bind"),
                         _calendar("read", principal="")])
    for code in ("unsupported", "denied", "denied"):
        with pytest.raises(ProviderError, match=code):
            provider.discover()


def test_depth_one_inventory_contains_every_member_including_missing_validator(endpoint):
    provider, wire = endpoint
    unavailable_etag = _propstat("<D:getetag/>", "404 Not Found")
    wire.replies.extend([_calendar("read"), _xml(
        _row(COL, _propstat(KIND)), _row("a.ics", _propstat('<D:resourcetype/><D:getetag>"v1"</D:getetag>')),
        _row(ORIGIN + COL + "b.ics", _propstat("<D:resourcetype/>") + unavailable_etag),
    )])
    result = provider.inventory("previously-advertised-token")
    assert result.full and result.token is None and not result.deleted
    assert result.members == {EVENT: '"v1"', COL + "b.ics": None}
    assert [call[3]["Depth"] for call in wire.calls] == ["0", "1"]


@pytest.mark.parametrize("rows", [
    (), (_row(EVENT, _propstat("<D:resourcetype/>")),),
    (_row(COL, _propstat(KIND)), _row(EVENT, "<D:status>HTTP/1.1 404 Not Found</D:status>")),
    (_row(COL, _propstat(KIND)), _row(EVENT, _propstat("<D:getetag/>", "403 Forbidden"))),
    (_row(COL, _propstat(KIND)), _row(EVENT, _propstat("<D:resourcetype/>")),
     _row(COL + "%61.ics", _propstat("<D:resourcetype/>"))),
    (_row(COL, _propstat(KIND)), _row("/other/", _propstat(KIND))),
])
def test_bad_inventory_never_returns_a_partial_snapshot(endpoint, rows):
    provider, wire = endpoint
    wire.replies.extend([_calendar("read"), _xml(*rows)])
    with pytest.raises(ProviderError):
        provider.inventory()


MORE = _row(COL, "<D:status>HTTP/1.1 507 Insufficient Storage</D:status>"
                 "<D:error><D:number-of-matches-within-limits/></D:error>")
GONE = _row(EVENT, "<D:status>HTTP/1.1 404 Not Found</D:status>")


def test_paged_sync_preserves_last_change_and_reports_final_cursor(endpoint):
    provider, wire = endpoint
    wire.replies.extend([_calendar("read", sync=True), _xml(_row(EVENT, _propstat('<D:getetag>"1"</D:getetag>')),
                                                           MORE, token="mid"),
                         _xml(GONE, _row("b.ics", _propstat('<D:getetag>W/"weak"</D:getetag>')), token="end")])
    result = provider.inventory("start")
    assert not result.full and result.members == {COL + "b.ics": None}
    assert result.deleted == {EVENT} and result.token == "end"
    reports = wire.calls[1:]
    assert all(call[0:2] == ("REPORT", COL) and call[3]["Depth"] == "0" for call in reports)
    assert [ET.fromstring(call[2]).findtext(DAV + "sync-token") for call in reports] == ["start", "mid"]


def test_sync_cursor_recovers_only_from_explicit_invalid_token(endpoint):
    provider, wire = endpoint
    expired = Response(403, f"<D:error {NS}><D:valid-sync-token/></D:error>".encode())
    wire.replies.extend([_calendar("read", sync=True), expired, _calendar("read", sync=True),
                         _xml(_row(EVENT, _propstat('<D:getetag>"2"</D:getetag>')), token="fresh")])
    result = provider.inventory("stale")
    assert result.full and result.members == {EVENT: '"2"'} and result.token == "fresh"
    assert ET.fromstring(wire.calls[-1][2]).findtext(DAV + "sync-token") == ""
    wire.replies.extend([_calendar("read", sync=True), Response(403)])
    with pytest.raises(ProviderError, match="^denied$"):
        provider.inventory("fresh")


def test_unchanged_token_is_only_valid_for_an_empty_incremental_report(endpoint):
    provider, wire = endpoint
    wire.replies.extend([_calendar("read", sync=True), _xml(token="same")])
    assert provider.inventory("same").token == "same"
    wire.replies.extend([_calendar("read", sync=True), _xml(GONE, token="same")])
    with pytest.raises(ProviderError, match="incomplete"):
        provider.inventory("same")


@pytest.mark.parametrize("failure", [
    "repeat", "late-page", "redirect", "doctype", "short", "partial", "long", "foreign",
])
def test_incomplete_or_hostile_responses_do_not_advance_cursor(endpoint, failure):
    provider, wire = endpoint
    bad = {
        "repeat": lambda: _xml(MORE, token="old"),
        "late-page": lambda: Response(500),
        "redirect": lambda: Response(307, Location="https://elsewhere.invalid/secret"),
        "doctype": lambda: Response(207, f'<!DOCTYPE m [<!ENTITY key "x">]><D:multistatus {NS}/>'.encode()),
        "short": lambda: Response(207, b"<xml>", **{"Content-Length": "999"}),
        "partial": lambda: Response(207, b'<D:multistatus xmlns:D="DAV:">'),
        "long": lambda: Response(207, **{"Content-Length": str(1 << 29)}),
        "foreign": lambda: _xml(_row("https://elsewhere.invalid/secret", _propstat("<D:getetag/>")), token="x"),
    }
    wire.replies.append(_calendar("read", sync=True))
    if failure == "late-page":
        wire.replies.append(_xml(MORE, token="mid"))
    wire.replies.append(bad[failure]())
    with pytest.raises(ProviderError) as error:
        provider.inventory("old")
    assert "secret" not in str(error.value)
    assert all(call[1] == COL for call in wire.calls)


def test_conditional_create_requires_bind_and_final_host_check(endpoint):
    provider, wire = endpoint
    href = provider.new_href()
    assert href.startswith(COL) and href.endswith(".ics") and href != provider.new_href()
    wire.replies.append(_calendar("read", "bind"))
    with pytest.raises(ProviderError, match="^denied$"):
        provider.create(href, _body(), authorize=lambda: 1)
    wire.replies.append(_calendar("read", "write-content"))
    with pytest.raises(ProviderError, match="^denied$"):
        provider.create(href, _body(), authorize=lambda: True)
    wire.replies.extend([_calendar("read", "bind"), Response(201)])
    provider.create(href, _body(), authorize=lambda: wire.calls[-1][0] == "PROPFIND")
    assert [call[0] for call in wire.calls] == ["PROPFIND"] * 3 + ["PUT"]
    method, path, body, headers = wire.calls[-1]
    assert (method, path, body, headers["If-None-Match"]) == ("PUT", href, _body(), "*")


@pytest.mark.parametrize("action", ["update", "delete"])
def test_conditional_mutations_reread_acl_bytes_and_validator(endpoint, action):
    provider, wire = endpoint
    wire.replies.extend([_calendar("all"), _item("read", "write-content"), _get(), Response(204)])
    calls_at_authorization = []

    def authorize():
        calls_at_authorization.extend([call[0] for call in wire.calls])
        return True

    if action == "update":
        provider.update(EVENT, _body().replace(b"room A", b"room B"), '"v1"', authorize=authorize)
        assert wire.calls[-1][2].count(b"room B") == 1
    else:
        provider.delete(EVENT, '"v1"', authorize=authorize)
        assert wire.calls[-1][2] is None
    assert calls_at_authorization == ["PROPFIND", "PROPFIND", "GET"]
    assert wire.calls[-1][0:2] == ("PUT" if action == "update" else "DELETE", EVENT)
    assert wire.calls[-1][3]["If-Match"] == '"v1"'


@pytest.mark.parametrize("issue", ["weak", "stale", "permission", "missing-read", "meeting", "host", "changed",
                                   "wrong-type", "collection"])
def test_unauthorized_or_unsafe_delete_never_reaches_wire(endpoint, issue):
    provider, wire = endpoint
    if issue != "weak":
        wire.replies.append(_calendar("read", "write"))
        if issue == "collection":
            wire.replies.append(_xml(_row(EVENT, _propstat(KIND + _acl("all")))))
        else:
            rights = {"permission": ("read",), "missing-read": ("write",)}.get(issue, ("read", "write"))
            wire.replies.append(_item(*rights))
            if issue != "missing-read":
                wire.replies.append(_get(_body("scheduling-event.ics") if issue == "meeting" else None,
                                         etag='"v2"' if issue == "changed" else '"v1"',
                                         mime="text/html" if issue == "wrong-type" else "text/calendar"))
    tag = {"weak": 'W/"v1"', "stale": '"older"'}.get(issue, '"v1"')
    with pytest.raises(ProviderError):
        provider.delete(EVENT, tag, authorize=lambda: issue != "host")
    assert all(call[0] in ("PROPFIND", "GET") for call in wire.calls)


def test_meetings_preserve_original_bytes_and_are_view_only(endpoint):
    provider, wire = endpoint
    body = _body("scheduling-event.ics")
    wire.replies.extend([_calendar("all"), _item("all"), _get(body)])
    resource = provider.read(EVENT)
    assert resource.body == body and resource.etag == '"v1"'
    assert resource.capabilities == dict(read=True, create=True, update=False, delete=False)
    with pytest.raises(ProviderError, match="^unsupported$"):
        provider.create(provider.new_href(), body, authorize=lambda: True)


@pytest.mark.parametrize("tag", [None, 'W/"v1"', "*"])
def test_resource_without_strong_get_validator_remains_readable(endpoint, tag):
    provider, wire = endpoint
    wire.replies.extend([_calendar("all"), _item("all"), _get(etag=tag)])
    resource = provider.read(EVENT)
    assert resource.body == _body() and resource.etag is None
    assert not resource.capabilities["update"] and not resource.capabilities["delete"]


def test_ambiguous_and_rejected_writes_are_never_retried(endpoint):
    provider, wire = endpoint
    for response, code in ((TimeoutError(), "uncertain"), (Response(412), "precondition"),
                           (Response(403), "denied"), (Response(202), "uncertain"),
                           (Response(429, **{"Retry-After": "240"}), "rate_limited")):
        wire.replies.extend([_calendar("all"), response])
        with pytest.raises(ProviderError, match=code) as error:
            provider.create(EVENT, _body(), authorize=lambda: True)
        if code == "rate_limited":
            assert error.value.retry_after == 240
    assert [call[0] for call in wire.calls] == ["PROPFIND", "PUT"] * 5


def test_confirm_absent_checks_inventory_get_and_principal(endpoint):
    provider, wire = endpoint

    def full():
        return _xml(_row(COL, _propstat(KIND)))

    wire.replies.extend([_calendar("read"), full(), Response(404), _calendar("read")])
    assert provider.confirm_absent(EVENT)
    wire.replies.extend([_calendar("read"), full(), _get()])
    assert not provider.confirm_absent(EVENT)
    wire.replies.extend([_calendar("read"), full(), Response(403)])
    with pytest.raises(ProviderError, match="denied"):
        provider.confirm_absent(EVENT)
    wire.replies.extend([_calendar("read"), full(), Response(404), _calendar("read", principal="")])
    with pytest.raises(ProviderError, match="denied"):
        provider.confirm_absent(EVENT)


def test_real_https_requires_trust_before_sending_credentials(tmp_path, monkeypatch):
    from tests.test_listener_isolation import _generate_localhost_certificate, _has_openssl

    if not _has_openssl():
        pytest.skip("Synthetic TLS certificate requires openssl")
    cert, key = _generate_localhost_certificate(tmp_path)
    calls = []

    class CalendarHandler(BaseHTTPRequestHandler):
        def do_PROPFIND(self):  # noqa: N802 - standard library request dispatch
            calls.append((self.path, self.headers["Authorization"].startswith("Basic ")))
            self.rfile.read(int(self.headers["Content-Length"]))
            body = _calendar("read").getvalue()
            self.send_response(207)
            self.send_header("Content-Type", "application/xml")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), CalendarHandler) as server:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            provider = CalDAVProvider(f"https://127.0.0.1:{server.server_port}/work/", "demo", "synthetic")
            with pytest.raises(ProviderError, match="unavailable"):
                provider.discover()
            assert calls == []
            monkeypatch.setenv("SSL_CERT_FILE", str(cert))
            assert provider.discover().capabilities["read"]
            assert calls == [(COL, True)]
        finally:
            server.shutdown()
            thread.join(5)


def test_deadline_after_admission_proves_put_never_entered_request(endpoint):
    provider, wire = endpoint
    wire.replies.append(_calendar("all"))
    now = 0

    def authorize():
        nonlocal now
        now += 3600
        return True

    with patch("silentsuite_bridge.external_provider.time.monotonic", lambda: now):
        with pytest.raises(WriteNotAppliedError, match="unavailable"):
            provider.create(EVENT, _body(), authorize=authorize)
    assert [call[0] for call in wire.calls] == ["PROPFIND"]


def test_write_401_is_definitive_but_a_lost_http_response_is_ambiguous(endpoint):
    provider, wire = endpoint
    wire.replies.extend([_calendar("all"), Response(401), _calendar("all"), TimeoutError()])
    with pytest.raises(WriteNotAppliedError, match="unauthorized"):
        provider.create(EVENT, _body(), authorize=lambda: True)
    with pytest.raises(ProviderError, match="uncertain") as lost:
        provider.create(EVENT, _body(), authorize=lambda: True)
    assert not isinstance(lost.value, WriteNotAppliedError)
    assert [call[0] for call in wire.calls] == ["PROPFIND", "PUT"] * 2
