"""Tests for the bridge "Report a problem" builder, POST helper and routes."""

import copy
import html
import io
import json
import os
import re
import stat
import threading
import time
import urllib.error
from collections import OrderedDict
from contextlib import contextmanager, nullcontext
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

import silentsuite_bridge.web as web_module
from silentsuite_bridge import accounts, activity, auth_browser, config, privacy_logging, sync_reports, tray
from silentsuite_bridge.privacy_logging import bounded_exception_class
from silentsuite_bridge.local_cache import models
from silentsuite_bridge.radicale import server, storage
from silentsuite_bridge.radicale.creds import Credentials
from silentsuite_bridge.web import Web, _dashboard_csrf_token, update_status
from silentsuite_bridge.web import report
from tests.test_collection_sync_isolation import BROKEN, HEALTHY, _World
from tests.test_web_dashboard import _stamped_environ

NODE = shutil.which("node")
SCHEMA_PATH = Path(__file__).resolve().parents[2] / "contracts" / "problem-report.schema.json"

PRIVATE_EMAIL = "private.person@example.org"
PRIVATE_USER = "second.private.user@example.net"
PRIVATE_SERVER = "https://dav.private-host.example"
PRIVATE_NAME = "Private_Meeting_Title"


class Private_Meeting_Title(Exception):
    """Identifier-shaped exception class name that carries private content."""


class FakeResponse:
    def __init__(self, status=201, content=b'{"ok":true}', headers=None):
        self.status = status
        self.content = content
        self.headers = headers or {}
        self.closed = False

    def close(self):
        self.closed = True


class SpyTransport:
    def __init__(self, response=None, error=None):
        self.calls = []
        self.response = response if response is not None else FakeResponse()
        self.error = error

    def post(self, url, data, headers, timeout):
        self.calls.append({"url": url, "data": data, "headers": headers, "timeout": timeout})
        if self.error is not None:
            raise self.error
        return self.response


@pytest.fixture(autouse=True)
def report_state(monkeypatch, tmp_path):
    """Isolate bridge status, credentials and the relay transport per test."""
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(config, "DATABASE_FILE", str(tmp_path / "bridge.sqlite"))
    monkeypatch.setattr(web_module, "_report_failures", {})
    monkeypatch.setattr(web_module, "_report_clear_controls", OrderedDict())
    monkeypatch.setattr(web_module, "_report_forms", OrderedDict())
    monkeypatch.setattr(web_module, "_report_activity_forms", OrderedDict())
    monkeypatch.setattr(activity, "_rows", OrderedDict())
    monkeypatch.setattr(activity, "_dropped_hour", None)
    monkeypatch.setattr(web_module, "_sync_requests", {})
    monkeypatch.setattr(storage, "_sync_threads", {})
    saved = copy.deepcopy(web_module._bridge_status)
    web_module._bridge_status.clear()
    web_module._bridge_status.update({
        "state": "starting",
        "last_sync": None,
        "error": None,
        "collections": {"calendars": 0, "contacts": 0, "tasks": 0},
        "collections_by_account": {},
        "account_states": {},
        "collections_scope": "all configured accounts",
    })
    spy = SpyTransport()
    monkeypatch.setattr(web_module, "_report_transport", spy)
    real_network = []

    def _no_real_network(*args, **kwargs):
        real_network.append(args)
        raise AssertionError("real network used in a test")

    monkeypatch.setattr(report.urllib.request, "build_opener", _no_real_network)
    yield SimpleNamespace(spy=spy, real_network=real_network)
    assert real_network == []
    web_module._bridge_status.clear()
    web_module._bridge_status.update(saved)


def _store_accounts(*accounts):
    creds = Credentials()
    for username, server_url in accounts:
        creds.set_etebase(username, f"session-{len(username)}", server_url)
    creds.save()


def _get(path, environ=None):
    return Web.__new__(Web).get(environ or _stamped_environ(), "", path, "")


def _post(path, payload, csrf_token=_dashboard_csrf_token, environ=None):
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    environ = environ or _stamped_environ()
    environ["CONTENT_LENGTH"] = str(len(body))
    environ["wsgi.input"] = io.BytesIO(body)
    if csrf_token is not None:
        environ["HTTP_X_SILENTSUITE_CSRF"] = csrf_token
    return Web.__new__(Web).post(environ, "", path, "")


def _page_snapshot(page):
    """Return (diagnostics object, preview text) from the rendered report page."""
    marker = "var DIAGNOSTICS = "
    start = page.index(marker) + len(marker)
    diagnostics, _ = json.JSONDecoder().raw_decode(page, start)
    pre_start = page.index('<pre id="diagnosticsText">') + len('<pre id="diagnosticsText">')
    preview = html.unescape(page[pre_start:page.index("</pre>", pre_start)])
    return diagnostics, preview


def _request(**overrides):
    request = {
        "kind": "problem",
        "summary": "Calendar does not sync",
        "description": "Events stopped appearing in Thunderbird.",
        "contact_email": "",
        "diagnostics": None,
    }
    request.update(overrides)
    return request


def _full_diagnostics():
    return report.build_diagnostics(
        state="error",
        last_sync=None,
        account_entries=[{"state": "error", "report_code": code, "last_sync": None}
                         for code in sorted(report.ERROR_CODES)],
        account_count=999,
        server_urls=[PRIVATE_SERVER],
        app_version="0.5.18-beta",
        platform="macos-arm64",
        frozen=True,
        tray=True,
        ssl=True,
        now=0,
    )


# ---------------------------------------------------------------------------
# Contract
# ---------------------------------------------------------------------------


def test_error_code_table_matches_bounded_codes_and_schema_enum():
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    enum = set(schema["$defs"]["bridgeErrorCode"]["enum"])
    assert set(report._ERROR_CODES) == (
        set(privacy_logging._BOUNDED_DIAGNOSTIC_CODES)
        | {"SyncTimeout", "SyncStopped", web_module.REAUTH_REQUIRED}
    )
    assert report.ERROR_CODES == enum
    assert set(schema["$defs"]["bridgeFields"]["properties"]) == set(report._FIELD_KEYS)
    assert set(schema["properties"]["diagnostics"]["properties"]) == set(report._DIAGNOSTIC_KEYS)


def test_disclosure_states_retention_and_deletion_on_request():
    assert report.DISCLOSURE_TEXT == (
        "Your report is sent through Cloudflare and delivered by email (via Resend) "
        "to the SilentSuite support inbox. It is not end-to-end encrypted and not "
        "linked to your account. We keep it for as long as we need it to deal with "
        "your report; to have it deleted, email support@silentsuite.io."
    )
    assert "support@silentsuite.io" in report.DISCLOSURE_TEXT


# ---------------------------------------------------------------------------
# Builder
# ---------------------------------------------------------------------------


def test_diagnostics_count_accounts_and_never_carry_identity_or_free_text_errors(monkeypatch):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER), (PRIVATE_USER, report.HOSTED_SERVER_URL))
    update_status(
        "error",
        error=bounded_exception_class(Private_Meeting_Title()),
        account=PRIVATE_EMAIL,
    )
    update_status("error", error="SyncTimeout", account=PRIVATE_USER)
    web_module._bridge_status["error"] = f"{PRIVATE_NAME} failed for {PRIVATE_EMAIL}"
    assert web_module._bridge_status["account_states"][PRIVATE_EMAIL]["error"] == PRIVATE_NAME

    diagnostics = web_module._report_diagnostics()
    body = report.serialize_payload(report.build_payload(_request(diagnostics=diagnostics)))
    page = web_module._render_report_page()

    assert diagnostics["error_codes"] == ["other", "sync_timeout"]
    assert diagnostics["server"] == "custom"
    assert diagnostics["sync_status"] == "error"
    assert diagnostics["fields"]["accounts"] == 2
    for private in (PRIVATE_EMAIL, PRIVATE_USER, "private-host", PRIVATE_NAME, "example"):
        assert private.encode() not in body
        assert private not in page


def test_bounded_diagnostic_code_maps_by_table_lookup():
    update_status(
        "error",
        error=bounded_exception_class(
            privacy_logging.BoundedDiagnosticError("CacheRevisionIntegrityError")
        ),
        account=PRIVATE_EMAIL,
    )
    assert web_module._report_diagnostics()["error_codes"] == ["cache_revision_integrity_error"]


def test_reauth_required_status_reports_its_own_code():
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER), (PRIVATE_USER, PRIVATE_SERVER))
    update_status("error", error=web_module.REAUTH_REQUIRED, account=PRIVATE_EMAIL)
    update_status("error", error="ConnectionError", account=PRIVATE_USER)

    diagnostics = web_module._report_diagnostics()

    assert report.error_code_for("ReauthRequired") == "reauth_required"
    assert diagnostics["error_codes"] == ["other", "reauth_required"]
    assert diagnostics["sync_status"] == "error"


def test_no_accounts_reports_offline_like_the_dashboard():
    # The dashboard shows Disconnected with no accounts; the report must not
    # turn the initial "starting" state into "syncing".
    assert web_module._bridge_status["state"] == "starting"
    diagnostics = web_module._report_diagnostics()
    assert diagnostics["sync_status"] == "offline"
    assert diagnostics["fields"]["accounts"] == 0
    assert "Disconnected" in web_module._render_dashboard()


def test_starting_with_accounts_still_reports_syncing():
    _store_accounts((PRIVATE_EMAIL, report.HOSTED_SERVER_URL))
    assert web_module._report_diagnostics()["sync_status"] == "syncing"


def test_unknown_state_and_unmapped_codes_become_other_and_unknown():
    diagnostics = report.build_diagnostics(
        state="mystery-state",
        last_sync="not a timestamp",
        account_entries=[
            {"state": "error", "report_code": PRIVATE_NAME, "last_sync": None},
            {"state": "error", "report_code": None, "last_sync": None},
        ],
        account_count="many",
        server_urls=[report.HOSTED_SERVER_URL + "/"],
        app_version="0.5.18 beta <script>",
        platform=PRIVATE_EMAIL,
        frozen=False,
        tray=False,
        ssl=False,
        now=0,
    )
    assert diagnostics == {
        "app_version": "unknown",
        "platform": "unknown",
        "server": "hosted",
        "sync_status": "unknown",
        "last_success": "unknown",
        "error_codes": ["other"],
        "fields": {"install": "python", "accounts": 0, "tray": "no", "ssl": "no"},
    }
    assert report.error_code_for(PRIVATE_NAME) == "other"
    assert report.error_code_for(RuntimeError("SyncTimeout")) == "other"
    assert report.error_code_for("SyncStopped") == "sync_stopped"


def test_hosted_accounts_report_hosted_and_last_success_bucket():
    _store_accounts((PRIVATE_EMAIL, report.HOSTED_SERVER_URL))
    update_status("connected", account=PRIVATE_EMAIL)
    diagnostics = web_module._report_diagnostics()
    assert diagnostics["server"] == "hosted"
    assert diagnostics["sync_status"] == "synced"
    assert diagnostics["last_success"] == "under_1h"
    assert diagnostics["error_codes"] == []
    assert diagnostics["fields"]["accounts"] == 1
    assert report.validate_diagnostics(diagnostics) == diagnostics


# ---------------------------------------------------------------------------
# User text limits and serialization
# ---------------------------------------------------------------------------


def test_maximum_four_byte_text_fits_and_one_more_is_rejected():
    emoji = "\U0001F600"
    local = "a" * 64
    contact = f"{local}@{'b' * 185}.org"
    assert len(contact) == 254
    payload = report.build_payload(_request(
        summary=emoji * 120,
        description=emoji * 4000,
        contact_email=contact,
        diagnostics=_full_diagnostics(),
    ))
    body = report.serialize_payload(payload)
    assert len(body) <= report.MAX_BODY_BYTES
    # ensure_ascii=False: raw UTF-8, not \\u escapes.
    assert emoji.encode("utf-8") * 120 in body
    assert b"\\ud83d" not in body
    assert len(body) > (120 + 4000) * 4

    with pytest.raises(report.ReportError):
        report.build_payload(_request(summary=emoji * 121))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(description=emoji * 4001))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(contact_email="a" + contact))


def test_maximum_escaped_characters_fit_and_one_more_is_rejected():
    escaped = '"\\\n\t' * 1000
    payload = report.build_payload(_request(
        summary='"\\' * 60,
        description=escaped,
        diagnostics=_full_diagnostics(),
    ))
    body = report.serialize_payload(payload)
    assert len(body) <= report.MAX_BODY_BYTES
    assert json.loads(body.decode("utf-8"))["description"] == escaped
    with pytest.raises(report.ReportError):
        report.build_payload(_request(description=escaped + '"'))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(summary='"' * 121))


@pytest.mark.parametrize("contact", [
    "a@x.io\r",
    "a@x.io\n",
    "a\n@x.io",
    "a@x.io\t",
    "\ta@x.io",
    "a@x.io\r\n",
    " a@x.io",
    "a@x.io,b@y.io",
    "Name <a@x.io>",
    "a@x.io b@y.io",
    "no-at-sign.example",
])
def test_contact_email_must_fullmatch_the_schema_pattern(contact):
    with pytest.raises(report.ReportError):
        report.build_payload(_request(contact_email=contact))


def test_valid_contact_email_is_kept_and_empty_is_omitted():
    assert report.build_payload(_request(contact_email="a@x.io"))["contact_email"] == "a@x.io"
    assert "contact_email" not in report.build_payload(_request(contact_email=""))
    assert "contact_email" not in report.build_payload(_request(contact_email=None))


@pytest.mark.parametrize("control", ["\x00", "\x07", "\x0b", "\x0c", "\r", "\x1b", "\x7f", "\x85", "\x9f"])
def test_control_characters_are_rejected(control):
    with pytest.raises(report.ReportError):
        report.build_payload(_request(summary=f"bad{control}summary"))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(description=f"bad{control}description"))


def test_crlf_is_normalised_and_tab_newline_kept():
    payload = report.build_payload(_request(description="line one\r\nline\ttwo\n"))
    assert payload["description"] == "line one\nline\ttwo\n"


@pytest.mark.parametrize("surrogate", [
    "\ud800", "\ud83d", "\udbff", "\udc00", "\udfff",
    b"bad \xff bytes".decode("utf-8", "surrogateescape"),
])
def test_lone_surrogates_are_rejected_before_send(surrogate, report_state):
    with pytest.raises(report.ReportError):
        report.build_payload(_request(summary=f"bad {surrogate} text"))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(description=f"bad {surrogate} text"))
    # Through the route as well: rejected locally, relay never contacted.
    body = json.dumps(_request(description=f"bad {surrogate} text")).encode()
    status, _, response = _post("/.web/api/report", body)
    assert status == 400
    assert json.loads(response)["outcome"] == "invalid"
    assert report_state.spy.calls == []


def test_lone_surrogates_and_blank_text_are_rejected():
    with pytest.raises(report.ReportError):
        report.build_payload(_request(description="bad \ud83d text"))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(summary="   "))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(kind="question"))
    with pytest.raises(report.ReportError):
        report.build_payload(_request(extra="field"))


@pytest.mark.parametrize("mutate", [
    lambda d: d.update(extra="x"),
    lambda d: d.pop("platform"),
    lambda d: d.update(platform=PRIVATE_EMAIL),
    lambda d: d.update(app_version="1.0\n"),
    lambda d: d.update(server=["hosted"]),
    lambda d: d.update(error_codes=[PRIVATE_NAME]),
    lambda d: d.update(error_codes=["other", "other"]),
    lambda d: d.update(error_codes=["other"] * 11),
    lambda d: d["fields"].update(accounts=True),
    lambda d: d["fields"].update(accounts=1000),
    lambda d: d["fields"].update(server_url=PRIVATE_SERVER),
    lambda d: d["fields"].update(tray={"yes": 1}),
])
def test_diagnostics_snapshot_is_revalidated_strictly(mutate):
    diagnostics = _full_diagnostics()
    mutate(diagnostics)
    with pytest.raises(report.ReportError):
        report.validate_diagnostics(diagnostics)


# ---------------------------------------------------------------------------
# POST helper
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("url", [
    "http://silentsuite.io/api/report",
    "https://evil.example/api/report",
    "https://silentsuite.io.evil.example/api/report",
    "https://www.silentsuite.io/api/report",
    "https://report.silentsuite.io/v1/reports",
    "https://silentsuite.io:8443/api/report",
    "https://user@silentsuite.io/api/report",
    "ftp://silentsuite.io/api/report",
])
def test_post_helper_refuses_other_hosts_and_schemes_before_network(url):
    spy = SpyTransport()
    with pytest.raises(report.ReportSendError):
        report.send_report(b"{}", url=url, transport=spy)
    assert spy.calls == []


def test_post_helper_sends_once_with_fixed_headers_and_no_origin():
    spy = SpyTransport()
    assert report.send_report(b'{"schema":1}', transport=spy) == report.OUTCOME_SENT
    assert len(spy.calls) == 1
    call = spy.calls[0]
    assert call["url"] == "https://silentsuite.io/api/report"
    assert call["data"] == b'{"schema":1}'
    assert call["headers"] == {
        "Content-Type": "application/json",
        "User-Agent": "SilentSuite-Bridge-Report",
    }
    assert call["timeout"] == report.SEND_TIMEOUT
    assert spy.response.closed


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_post_helper_does_not_follow_redirects(status):
    spy = SpyTransport(FakeResponse(status=status, content=b"", headers={"Location": "https://evil.example/"}))
    assert report.send_report(b"{}", transport=spy) == report.OUTCOME_FAILED
    assert len(spy.calls) == 1


def test_urllib_redirect_handler_returns_response_unfollowed():
    response = object()
    handler = report._NoRedirect()
    for code in (301, 302, 303, 307, 308):
        assert getattr(handler, f"http_error_{code}")(None, response, code, "", {}) is response


@pytest.mark.parametrize("status", [400, 413, 415, 429, 502, 503, 200])
def test_post_helper_reports_definite_failures(status):
    spy = SpyTransport(FakeResponse(status=status, content=b'{"ok":false}'))
    assert report.send_report(b"{}", transport=spy) == report.OUTCOME_FAILED
    assert len(spy.calls) == 1


def test_post_helper_timeout_is_unknown_and_not_retried():
    spy = SpyTransport(error=TimeoutError())
    assert report.send_report(b"{}", transport=spy) == report.OUTCOME_UNKNOWN
    assert len(spy.calls) == 1


def test_post_helper_caps_response_size_and_body_size():
    spy = SpyTransport(FakeResponse(content=b" " * (report.MAX_RESPONSE_BYTES + 1)))
    assert report.send_report(b"{}", transport=spy) == report.OUTCOME_UNKNOWN
    spy = SpyTransport()
    with pytest.raises(report.ReportSendError):
        report.send_report(b"x" * (report.MAX_BODY_BYTES + 1), transport=spy)
    assert spy.calls == []


# ---------------------------------------------------------------------------
# Dashboard routes
# ---------------------------------------------------------------------------


def test_report_page_is_served_with_disclosure_and_actions(report_state):
    status, headers, body = _get("/.web/report")
    page = body.decode("utf-8")
    assert status == 200
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert html.escape(report.DISCLOSURE_TEXT) in page
    assert report.PRIVACY_URL in page
    for label in ("Send", "Email instead", "Copy", "Include diagnostic info", "Feature request"):
        assert label in page
    assert report_state.spy.calls == []


def test_dashboard_links_to_report_page():
    assert 'href="/.web/report"' in web_module._render_dashboard()


@pytest.mark.parametrize("environ", [
    _stamped_environ(HTTP_HOST="evil.example:37358"),
    _stamped_environ(HTTP_HOST="localhost:9999"),
    _stamped_environ(listener_host="192.0.2.10", accepted_host="192.0.2.10", peer="192.0.2.20"),
    {"HTTP_HOST": "localhost:37358", "REMOTE_ADDR": "127.0.0.1"},
])
def test_report_routes_deny_foreign_host_and_non_loopback(environ, report_state):
    status, _, _ = _get("/.web/report", environ=dict(environ))
    assert status == 404
    status, _, _ = _post("/.web/api/report", _request(), environ=dict(environ))
    assert status == 404
    assert report_state.spy.calls == []


@pytest.mark.parametrize("token", [None, "", "wrong-token"])
def test_report_send_requires_csrf_before_any_network(token, report_state):
    status, _, body = _post("/.web/api/report", _request(), csrf_token=token)
    assert status == 403
    assert json.loads(body) == {"error": "Invalid dashboard CSRF token"}
    assert report_state.spy.calls == []


def test_no_relay_request_before_send(report_state):
    # Opening the page (with and without accounts), and local validation
    # failures, never contact the relay.
    _get("/.web/report")
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    update_status("error", error="SyncTimeout", account=PRIVATE_EMAIL)
    _get("/.web/report")
    status, _, body = _post("/.web/api/report", _request(summary=""))
    assert status == 400
    assert json.loads(body)["outcome"] == "invalid"
    status, _, _ = _post("/.web/api/report", b"not json")
    assert status == 400
    assert report_state.spy.calls == []


def test_preview_snapshot_is_exactly_what_is_sent(report_state):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    update_status("connected", account=PRIVATE_EMAIL)
    _, _, body = _get("/.web/report")
    diagnostics, preview = _page_snapshot(body.decode("utf-8"))

    # Status changes after the preview is shown must not change what is sent.
    update_status("error", error="SyncTimeout", account=PRIVATE_EMAIL)

    status, _, response = _post("/.web/api/report", _request(diagnostics=diagnostics))
    assert status == 200
    assert json.loads(response) == {"ok": True, "outcome": "sent"}
    assert len(report_state.spy.calls) == 1
    sent = json.loads(report_state.spy.calls[0]["data"].decode("utf-8"))
    assert sent["diagnostics"] == diagnostics
    assert report.preview_text(sent["diagnostics"]) == preview
    assert sent["diagnostics"]["sync_status"] == "synced"
    assert sent["surface"] == "bridge"
    assert sent["schema"] == 1


def test_feature_request_without_diagnostics_sends_none(report_state):
    status, _, _ = _post("/.web/api/report", _request(kind="feature", diagnostics=None))
    assert status == 200
    sent = json.loads(report_state.spy.calls[0]["data"].decode("utf-8"))
    assert "diagnostics" not in sent
    assert "contact_email" not in sent
    assert sent["kind"] == "feature"


def test_timeout_reports_unknown_outcome_with_exactly_one_request(report_state):
    report_state.spy.error = TimeoutError()
    status, _, body = _post("/.web/api/report", _request())
    assert status == 502
    assert json.loads(body) == {"ok": False, "outcome": "unknown"}
    assert len(report_state.spy.calls) == 1


def test_report_content_is_not_logged_or_printed(report_state, caplog, capsys):
    caplog.set_level("DEBUG")
    marker = "UniqueReportMarker"
    _post("/.web/api/report", _request(summary=marker, description=marker, contact_email="m@example.org"))
    report_state.spy.error = TimeoutError()
    _post("/.web/api/report", _request(summary=marker, description=marker))
    captured = capsys.readouterr()
    assert marker not in caplog.text
    assert marker not in captured.out + captured.err
    assert all(marker not in entry["message"] for entry in web_module._sync_log)


def test_report_page_sends_csrf_header_and_freezes_snapshot():
    page = web_module._render_report_page()
    assert "'X-SilentSuite-CSRF': CSRF" in page
    assert "diagnostics: include.checked ? DIAGNOSTICS : null" in page
    assert "We couldn't confirm your report was sent" in page
    assert "mailto:" in page


@pytest.mark.skipif(NODE is None, reason="node is required to parse the report page script")
def test_report_page_script_parses(tmp_path):
    page = web_module._render_report_page()
    start = page.index("<script>") + len("<script>")
    script = page[start:page.index("</script>", start)]
    path = tmp_path / "report-script.js"
    path.write_text(script, encoding="utf-8")
    check = subprocess.run([NODE, "--check", str(path)], capture_output=True, text=True, timeout=60)
    assert check.returncode == 0, check.stderr


def _json_var(page, name):
    marker = f"var {name} = "
    return json.JSONDecoder().raw_decode(page, page.index(marker) + len(marker))[0]


def _activity_page(page=None):
    if page is None:
        page = _get("/.web/report")[2].decode()
    return _json_var(page, "ACTIVITY_SELECTION"), _json_var(page, "activity")


@pytest.mark.parametrize("kind", ["problem", "feature"])
def test_activity_preview_and_send_share_frozen_snapshot(kind, report_state):
    activity.record("listener_started")
    page = _get("/.web/report")[2].decode()
    key, frozen = _activity_page(page)
    checkbox = re.search(r'<input[^>]+id="includeActivity"[^>]*>', page).group()
    assert "checked" not in checkbox and "disabled" not in checkbox
    assert f'<pre id="activityText">{html.escape(report.preview_text(frozen))}</pre>' in page
    assert report_state.spy.calls == []

    activity.record("sign_in_failed_other")
    assert _post("/.web/api/report/context", {"activity_selection": key})[0] == 200
    assert _post("/.web/api/report", _request(kind=kind, activity_selection=key))[0] == 200
    assert json.loads(report_state.spy.calls[0]["data"])["activity_log"] == frozen
    assert _post("/.web/api/report", _request(kind=kind))[0] == 200
    assert "activity_log" not in json.loads(report_state.spy.calls[1]["data"])


@pytest.mark.parametrize("retire", ["delete", "replace", "expire"])
def test_activity_scope_expires_before_context_check_or_send(monkeypatch, report_state, retire):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER), (PRIVATE_USER, PRIVATE_SERVER))
    clock = [int(time.time() // 3600) * 3600]
    monkeypatch.setattr(activity.time, "time", lambda: clock[0])
    creds = Credentials()
    owner = creds.report_generation(PRIVATE_EMAIL)
    other_owner = creds.report_generation(PRIVATE_USER)
    activity.record("contacts_sync_failed", owner)
    activity.record("sync_completed", other_owner)
    key, _ = _activity_page()

    if retire == "expire":
        clock[0] += activity.RETENTION_HOURS * 3600
    else:
        # A separate CLI changes the credentials file without calling activity.forget.
        if retire == "delete":
            creds.delete(PRIVATE_EMAIL)
        else:
            creds.set_etebase(PRIVATE_EMAIL, "replacement-session", PRIVATE_SERVER)
        creds.save()
        activity.record("contacts_sync_failed", owner)

    status, _, reply = _post("/.web/api/report/context", {"activity_selection": key})
    assert status == 409 and json.loads(reply)["activity_expired"]
    status, _, reply = _post("/.web/api/report", _request(activity_selection=key))
    assert status == 409 and json.loads(reply)["outcome"] == "activity_expired"
    assert report_state.spy.calls == []
    _, fresh = _activity_page()
    if retire == "expire":
        assert fresh is None
    else:
        assert [row["code"] for row in fresh["entries"]] == ["sync_completed"]


def test_activity_counts_are_capped_after_merge_and_removed_account_is_filtered(monkeypatch, report_state):
    now = time.time()
    monkeypatch.setattr(activity.time, "time", lambda: now)
    monkeypatch.setattr(accounts, "clear_cached_user", lambda _: False)
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER), (PRIVATE_USER, PRIVATE_SERVER))
    creds = Credentials()
    owner = creds.report_generation(PRIVATE_EMAIL)
    other = creds.report_generation(PRIVATE_USER)
    for generation, count in [(owner, 200), (other, 100)]:
        for _ in range(count):
            activity.record("dav_contacts_read_responded", generation)
    activity.record(PRIVATE_NAME)
    activity.record("sync_completed", PRIVATE_EMAIL)
    page = _get("/.web/report")[2].decode()
    key, frozen = _activity_page(page)
    assert len(frozen["entries"]) == 1 and frozen["entries"][0]["count"] == 255
    assert _post("/.web/api/report", _request(activity_selection=key))[0] == 200
    for private in [PRIVATE_EMAIL, PRIVATE_USER, PRIVATE_SERVER, PRIVATE_NAME, owner, other]:
        assert private not in page
        assert private.encode() not in report_state.spy.calls[0]["data"]

    accounts.logout_account(PRIVATE_EMAIL)
    _, fresh = _activity_page()
    assert fresh["entries"][0]["count"] == 100
    assert all(row["code"] != "account_removed" for row in fresh["entries"])
    accounts.remove_account(PRIVATE_USER)
    _, fresh = _activity_page()
    assert [row["code"] for row in fresh["entries"]] == ["account_removed"]


def test_activity_cannot_be_supplied_by_caller(report_state):
    key, _ = _activity_page()
    assert key is None
    payload = _request(activity_log={"version": 1, "entries": []})
    assert _post("/.web/api/report", payload)[0] == 400
    assert _post("/.web/api/report", _request(activity_selection="forged"))[0] == 409
    assert report_state.spy.calls == []


@pytest.mark.parametrize("mutate", [
    lambda value: value.update(version=True),
    lambda value: value["entries"][0].update(code=PRIVATE_NAME),
    lambda value: value["entries"][0].update(account=PRIVATE_EMAIL),
    lambda value: value["entries"][0].update(count=256),
    lambda value: value["entries"][0].update(hours_ago=168),
    lambda value: value.update(entries=value["entries"] * 129),
])
def test_activity_validation_rejects_unexpected_fields_and_values(mutate):
    value = {"version": 1, "entries": [
        {"hours_ago": 1, "code": "listener_started", "app_version": "0.5.0", "count": 1},
    ]}
    mutate(value)
    with pytest.raises(report.ReportError):
        report.validate_activity_log(value)


def test_bridge_activity_codes_match_public_schema():
    schema = json.loads(SCHEMA_PATH.read_text())
    assert set(schema["$defs"]["bridgeActivityCode"]["enum"]) == activity.CODES


def test_activity_caps_public_traffic_and_expires_old_groups(monkeypatch):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    owner = Credentials().report_generation(PRIVATE_EMAIL)
    now = int(time.time() // 3600) * 3600
    clock = [now]
    monkeypatch.setattr(activity.time, "time", lambda: clock[0])
    activity.record("account_signed_in", owner)
    for code in sorted(activity.CODES):
        if code.startswith("dav_"):
            activity.record(code)
    assert len(activity._rows) == activity._PUBLIC_LIMIT + 1
    assert activity.snapshot(now, "test").dropped
    for index in range(129):
        clock[0] = now + (index + 1) * 3600
        activity.record("sync_completed", owner)
    frozen = activity.snapshot(clock[0], "test")
    assert frozen.dropped
    assert len(frozen.payload["entries"]) == activity.LIMIT
    assert frozen.payload["entries"][0]["hours_ago"] == activity.LIMIT - 1
    assert activity.is_current(frozen)
    clock[0] = frozen.expires
    assert not activity.is_current(frozen)


@pytest.mark.parametrize("stage", ["refresh", "start"])
@pytest.mark.parametrize("owner_state", ["current", "legacy", "replaced", "removed"])
def test_sync_start_failure_uses_operation_start_generation(monkeypatch, stage, owner_state):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    creds = Credentials()
    if owner_state == "legacy":
        creds.content["users"][PRIVATE_EMAIL].pop("reportGeneration")
        creds.save()

    def fail(*_args, **_kwargs):
        if owner_state == "replaced":
            creds.set_etebase(PRIVATE_EMAIL, "replacement-session", PRIVATE_SERVER)
            creds.save()
        if owner_state == "removed":
            creds.delete(PRIVATE_EMAIL)
            creds.save()
        raise RuntimeError(PRIVATE_NAME)

    if stage == "refresh":
        monkeypatch.setattr(storage, "update_status", fail)
    else:
        monkeypatch.setattr(storage.SyncThread, "start", fail)
    with pytest.raises(RuntimeError):
        storage.refresh_sync_thread(PRIVATE_EMAIL)
    frozen = activity.snapshot(time.time(), "test")
    if owner_state == "current":
        assert frozen.owners == {creds.report_generation(PRIVATE_EMAIL)}
        assert [(row["code"], row["count"]) for row in frozen.payload["entries"]] == [
            ("sync_start_failed", 1),
        ]
    else:
        assert frozen is None


@pytest.mark.parametrize("error, expected", [
    ("Wrong password for user.", "sign_in_failed_credentials"),
    ("Temporary server error", "sign_in_failed_unreachable"),
    ("NotFound", "sign_in_failed_not_silentsuite"),
    (PRIVATE_NAME, "sign_in_failed_other"),
    (auth_browser.etebase_transport.ClientCertificateError(PRIVATE_NAME), "sign_in_failed_certificate"),
])
def test_dashboard_records_only_fixed_sign_in_causes_before_any_account_exists(monkeypatch, error, expected):
    def fail(*_args):
        raise auth_browser._etebase_sdk.Error(error) if isinstance(error, str) else error

    monkeypatch.setattr(auth_browser.etebase_transport, "login_session", fail)
    status, _, _ = _post("/.web/api/accounts/login", {"email": PRIVATE_EMAIL, "password": PRIVATE_NAME})
    assert status == 401
    _, frozen = _activity_page()
    assert [row["code"] for row in frozen["entries"]] == [expected]
    assert PRIVATE_EMAIL not in json.dumps(frozen) and PRIVATE_NAME not in json.dumps(frozen)


def test_tray_sign_in_and_failed_sync_start_use_the_shared_producers(monkeypatch):
    def login(*, running_bridge):
        assert running_bridge
        return auth_browser.authenticate_and_store_account(PRIVATE_EMAIL, "synthetic-password").username

    def start_tray_worker(*, target, daemon):
        assert daemon
        return SimpleNamespace(start=target)

    def fail(_self):
        raise RuntimeError(PRIVATE_NAME)

    monkeypatch.setattr(auth_browser, "browser_login", login)
    monkeypatch.setattr(auth_browser.etebase_transport, "login_session", lambda *_: "test-session")
    monkeypatch.setattr(tray.threading, "Thread", start_tray_worker)
    monkeypatch.setattr(storage.SyncThread, "start", fail)
    tray.BridgeTray.__new__(tray.BridgeTray)._reauthenticate()
    _, frozen = _activity_page()
    assert {row["code"] for row in frozen["entries"]} == {"account_signed_in", "sync_start_failed"}


def test_listener_and_tls_activity_omit_addresses_and_count_past_log_limiter():
    registry = server.ListenerRegistry()
    registry.record_bound(("127.0.0.7", 12345), 2, ssl=True)
    registry.record_failed(OSError(PRIVATE_NAME), 12346)
    limiter = server._TlsFailureLimiter(burst=1)
    for _ in range(3):
        server._report_tls_handshake_failure("loopback", OSError(PRIVATE_NAME), limiter)
    _, frozen = _activity_page()
    assert {row["code"]: row["count"] for row in frozen["entries"]} == {
        "listener_started": 1, "listener_bind_failed": 1, "tls_handshake_failed": 3,
    }
    for value in ("127.0.0.7", "12345", "12346", PRIVATE_NAME):
        assert value not in json.dumps(frozen)


def _dashboard_failure():
    status, _, page = _get("/.web/")
    assert status == 200
    return re.search(rb'/\.web/report\?failure=([A-Za-z0-9_-]+)', page).group(1).decode()


def _open_failure(marker):
    status, _, body = _get("/.web/report", _stamped_environ(QUERY_STRING=f"failure={marker}"))
    assert status == 200
    page = body.decode()
    return _json_var(page, "SELECTION"), _json_var(page, "context"), page


def _guidance_request(selection, **overrides):
    options = dict(selection=selection, description="", include_sync_context=True)
    options.update(overrides)
    return _request(**options)


def _observe_worker(username, *, deadline=None, after_generation=None):
    thread = storage.SyncThread(username, daemon=True)
    generation = thread.force_sync(deadline=deadline, after_generation=after_generation)
    thread.start()
    try:
        assert thread.wait_for_generation(generation, timeout=5)
        return thread.generation_status(generation)
    finally:
        thread.stop()
        thread.join(timeout=5)
        assert not thread.is_alive()


def test_bridge_activity_records_completed_failed_and_confirmed_recovery(monkeypatch):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    service = MagicMock()
    service.sync_report_stage = "collection_sync"
    service.sync_report_service = "contacts"
    service.list.return_value = [SimpleNamespace(col_type="etebase.vcard")]
    _bind_test_session(monkeypatch, PRIVATE_EMAIL, service)
    assert _observe_worker(PRIVATE_EMAIL)["state"] == "succeeded"
    service.sync.side_effect = RuntimeError(PRIVATE_NAME)
    assert _observe_worker(PRIVATE_EMAIL)["state"] == "failed"
    service.sync.side_effect = None
    assert _observe_worker(PRIVATE_EMAIL)["state"] == "succeeded"
    _, frozen = _activity_page()
    assert {row["code"] for row in frozen["entries"]} == {
        "sync_completed", "contacts_sync_failed", "sync_recovered",
    }


@pytest.mark.parametrize("retire", [False, True])
def test_stopped_sync_does_not_follow_retired_account(monkeypatch, retire):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    service = MagicMock()
    _bind_test_session(monkeypatch, PRIVATE_EMAIL, service)
    worker = storage.SyncThread(PRIVATE_EMAIL, daemon=True)

    def stop():
        worker.stop()
        if retire:
            creds = Credentials()
            creds.delete(PRIVATE_EMAIL)
            creds.save()

    service.sync.side_effect = stop
    generation = worker.force_sync()
    worker.start()
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert worker.generation_status(generation)["error_code"] == "SyncStopped"
    _, frozen = _activity_page()
    if retire:
        assert frozen is None
    else:
        assert [row["code"] for row in frozen["entries"]] == ["sync_stopped"]


def _bind_test_session(monkeypatch, username, service):
    service._report_generation = Credentials().report_generation(username)
    monkeypatch.setattr(storage, "etesync_for_user", lambda user: nullcontext((service, False)))


@pytest.mark.parametrize("progress", [False, True])
def test_actual_dav_reconciliation_failure_from_worker_to_report(
    tmp_path, monkeypatch, report_state, progress,
):
    world = _World(tmp_path)
    username = world.user.username
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    _store_accounts((username, PRIVATE_SERVER), (PRIVATE_USER, report.HOSTED_SERVER_URL))
    _bind_test_session(monkeypatch, username, world.service)
    pending = models.DavUnresolvedItem.create(
        collection=world.rows[BROKEN],
        remote_uid="private-unresolved-id",
        eb_item=b"private-cache-envelope",
        deleted=False,
    )
    real_retry = world.service._retry_unresolved_items
    monkeypatch.setattr(world.service, "_retry_unresolved_items", lambda *_: None)
    if progress:
        world.queue_remote_event(HEALTHY, "private-event-id", "private-cursor")

    first = _observe_worker(username)
    assert first["error_code"] == "DavUnresolvedItemsError"
    marker = _dashboard_failure()
    selection, context, page = _open_failure(marker)
    failure = {
        "kind": "failed", "hours_ago": 0, "stage": "dav_reconcile",
        "reason": "unresolved_dav_items", "service": "calendar", "duration": "under_10s",
        "unresolved": "one",
    }
    if progress:
        failure["progress"] = "confirmed"
    assert context == {"version": 1, "failure": failure, "history": [failure]}
    assert 'value="Bridge sync failed"' in page
    assert "Description (optional" in page

    # A new worker can recover; only the new report launch loses the old selection.
    pending.delete_instance()
    monkeypatch.setattr(world.service, "_retry_unresolved_items", real_retry)
    assert _observe_worker(username)["state"] == "succeeded"
    assert _open_failure(marker)[:2] == (None, None)
    _, _, dashboard = _get("/.web/")
    assert re.search(rb'/\.web/report\?failure=[^"]+">Report this problem</a>', dashboard)
    recovered_marker = _dashboard_failure()
    assert recovered_marker != marker
    recent_selection, recent, recent_page = _open_failure(recovered_marker)
    assert recent["failure"] == failure
    assert recent["history"][0] == failure
    assert recent["history"][-1] == {
        "kind": "recovered", "hours_ago": 0, "stage": "dav_reconcile",
        "service": "calendar", "duration": "under_10s",
    }
    assert _post("/.web/api/report", _guidance_request(recent_selection))[0] == 200
    assert json.loads(report_state.spy.calls[-1]["data"])["sync_context"] == recent
    status, _, _ = _post("/.web/api/report", _guidance_request(selection))
    assert status == 200
    sent = json.loads(report_state.spy.calls[-1]["data"])
    assert sent["description"] == report.NO_DESCRIPTION
    assert sent["sync_context"] == context

    # Both terminals are restart-safe and belong to this credential slot alone.
    owner = sync_reports.capture(username)
    path = Path(sync_reports._path(Credentials(), owner.generation))
    stored = path.read_text()
    assert len(json.loads(stored)["rows"]) == 2
    assert json.loads(stored)["rows"][-1]["kind"] == "recovered"
    assert json.loads(stored)["rows"][-1]["service"] == "calendar"
    if os.name != "nt":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    for private in (username, PRIVATE_USER, PRIVATE_SERVER, owner.generation, "private-event-id",
                    "private-unresolved-id", "private-cursor", "private-cache-envelope"):
        assert private not in page
        assert private not in recent_page
        assert private not in stored
        assert private not in report_state.spy.calls[-1]["data"].decode()

    # After restart a fresh marker comes from the same retained pair.
    web_module.forget_account_status(username)
    assert _open_failure(recovered_marker)[:2] == (None, None)
    restored_marker = _dashboard_failure()
    _, restored, _ = _open_failure(restored_marker)
    assert restored == recent

    # Clear remains reachable after recovery. It revokes already frozen reports.
    _, _, dashboard = _get("/.web/")
    control = re.search(rb'data-report-clear="([^"]+)"', dashboard).group(1).decode()
    assert _post("/.web/api/report/clear", {"selection": control}, csrf_token="invalid")[0] == 403
    assert _post("/.web/api/report/clear", {"selection": control})[0] == 200
    assert _post("/.web/api/report", _guidance_request(selection))[0] == 409
    assert _post("/.web/api/report/context", {"selection": selection})[0] == 409
    assert _post("/.web/api/report", _guidance_request(recent_selection))[0] == 409
    assert _open_failure(restored_marker)[:2] == (None, None)
    assert b"/.web/report?failure=" not in _get("/.web/")[2]
    sync_reports.record(username, owner, time.time(), failure | {"hours_ago": 0})
    assert json.loads(path.read_text())["rows"] == []


@pytest.mark.parametrize("boundary", ["session", "collection_list", "collection_sync"])
def test_worker_observes_failure_stage_without_inspecting_message(
    tmp_path, monkeypatch, boundary,
):
    world = _World(tmp_path)
    username = world.user.username
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    _store_accounts((username, PRIVATE_SERVER))
    detail = "https://private-host.test/item/secret?token=private"
    if boundary == "session":
        from etebase import etebase_python

        @contextmanager
        def refused(_user):
            raise etebase_python.Error("Unauthorized")
            yield

        monkeypatch.setattr(storage, "etesync_for_user", refused)
    else:
        _bind_test_session(monkeypatch, username, world.service)
        method = "sync_collection_list" if boundary == "collection_list" else "sync_collection"
        monkeypatch.setattr(world.service, method, MagicMock(side_effect=RuntimeError(detail)))
    _observe_worker(username)
    _, context, page = _open_failure(_dashboard_failure())
    assert context["failure"]["stage"] == boundary
    assert context["failure"]["reason"] == ("reauth_required" if boundary == "session" else "other")
    assert context["failure"].get("service") == ("calendar" if boundary == "collection_sync" else None)
    assert detail not in page


@pytest.mark.parametrize("late_refusal", [False, True])
def test_manual_dashboard_timeout_preserves_request_and_surfaces_verified_refusal(
    monkeypatch, report_state, late_refusal,
):
    from etebase import etebase_python

    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    monkeypatch.setattr(web_module, "_sync_request_timeout", 0.75)
    service = MagicMock()
    service.list.return_value = []
    _bind_test_session(monkeypatch, PRIVATE_EMAIL, service)
    worker = storage.start_sync_thread(PRIVATE_EMAIL)
    entered, finish, refusal_published = threading.Event(), threading.Event(), threading.Event()
    real_update = storage.update_status

    def observe_status(state, **details):
        real_update(state, **details)
        if details.get("error") == web_module.REAUTH_REQUIRED:
            refusal_published.set()

    monkeypatch.setattr(storage, "update_status", observe_status)

    def delayed_failure():
        entered.set()
        assert finish.wait(5)
        if late_refusal:
            raise etebase_python.Error("Unauthorized")
        raise RuntimeError("late private failure")

    try:
        initial = worker.force_sync()
        assert worker.wait_for_generation(initial, timeout=5)
        service.sync.side_effect = delayed_failure
        status, _, raw = _post("/.web/api/sync", {})
        assert status == 202
        request = json.loads(raw)
        request_id = request["request_id"]
        assert entered.wait(5)
        threading.Event().wait(max(0, request["deadline"] - time.time()) + 0.01)
        _, _, raw = _get(f"/.web/api/sync/{request_id}")
        request_before_refusal = json.loads(raw)
        assert request_before_refusal["state"] == "timed_out"
        marker = _dashboard_failure()
        selection, frozen, _ = _open_failure(marker)
        assert frozen["failure"]["stage"] == "dashboard_wait"
        assert frozen["failure"]["reason"] == "timeout"
        assert frozen["failure"]["duration"] == "under_10s"

        finish.set()
        if late_refusal:
            assert refusal_published.wait(5)
            request_target, = web_module._sync_requests[request_id]["targets"]
            assert worker.generation_status(request_target["generation"])["error_code"] == "SyncTimeout"
            assert web_module.REAUTH_REQUIRED_TEXT.encode() in _get("/.web/")[2]
            refusal_marker = _dashboard_failure()
            assert refusal_marker != marker
            assert _open_failure(marker)[:2] == (None, None)
            refusal_selection, observed, _ = _open_failure(refusal_marker)
            assert observed["failure"]["reason"] == "reauth_required"
            assert observed["failure"]["stage"] == "collection_sync"
            assert [row["reason"] for row in observed["history"]] == ["timeout", "reauth_required"]
            assert _post("/.web/api/report", _guidance_request(refusal_selection))[0] == 200
            assert json.loads(report_state.spy.calls[-1]["data"])["sync_context"] == observed
        else:
            worker.stop()
            worker.join(timeout=5)
            assert _dashboard_failure() == marker
        assert _post("/.web/api/report", _guidance_request(selection))[0] == 200
        assert json.loads(report_state.spy.calls[-1]["data"])["sync_context"] == frozen
        _, _, raw = _get(f"/.web/api/sync/{request_id}")
        assert json.loads(raw) == request_before_refusal
        web_module._prune_sync_requests(time.time() + web_module._sync_request_terminal_ttl)
        assert _get(f"/.web/api/sync/{request_id}")[0] == 404
    finally:
        finish.set()
        storage.stop_sync_thread(PRIVATE_EMAIL)


def test_older_inflight_success_does_not_replace_a_queued_timeout(monkeypatch):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    worker = storage.SyncThread(PRIVATE_EMAIL, daemon=True)
    service = MagicMock()
    service.list.return_value = []
    _bind_test_session(monkeypatch, PRIVATE_EMAIL, service)
    entered, finish = threading.Event(), threading.Event()

    def inflight_success():
        entered.set()
        assert finish.wait(5)

    service.sync.side_effect = inflight_success
    older = worker.force_sync()
    worker.start()
    try:
        assert entered.wait(5)
        successor = worker.force_sync(deadline=time.time(), after_generation=older)
        assert worker.generation_status(successor)["state"] == "timed_out"
        marker = _dashboard_failure()
        finish.set()
        assert worker.wait_for_generation(older, timeout=5)
        assert worker.generation_status(older)["state"] == "succeeded"
        assert _dashboard_failure() == marker
        _, context, _ = _open_failure(marker)
        assert context["history"] == [context["failure"]]
    finally:
        finish.set()
        worker.stop()
        worker.join(timeout=5)


def test_pending_timeout_reauthentication_and_legacy_generation(monkeypatch):
    creds = Credentials()
    creds.content["users"][PRIVATE_EMAIL] = {"storedSession": "synthetic-old"}
    creds.save()
    assert Credentials().report_generation(PRIVATE_EMAIL) is None
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    worker = storage.SyncThread(PRIVATE_EMAIL)
    generation = worker.force_sync(deadline=time.time() - 0.01)
    assert worker.generation_status(generation)["state"] == "timed_out"
    before = Credentials().report_generation(PRIVATE_EMAIL)
    assert before
    mark = _dashboard_failure()
    selection, context, _ = _open_failure(mark)
    assert "duration" not in context["failure"]

    accounts.store_authenticated_account(PRIVATE_EMAIL, "synthetic-old")
    assert Credentials().report_generation(PRIVATE_EMAIL) != before
    assert _open_failure(mark)[:2] == (None, None)
    assert _post("/.web/api/report", _guidance_request(selection))[0] == 409
    accounts.logout_account(PRIVATE_EMAIL)
    accounts.store_authenticated_account(PRIVATE_EMAIL, "synthetic-old")
    assert Credentials().report_generation(PRIVATE_EMAIL) != before
    assert _open_failure(mark)[:2] == (None, None)
    _get("/.web/")
    assert not Path(sync_reports._path(Credentials(), before)).exists()


def test_stale_card_never_selects_another_failure_and_legacy_rejection_needs_opt_out(
    monkeypatch, report_state,
):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    worker = storage.SyncThread(PRIVATE_EMAIL)
    first = worker.force_sync(deadline=time.time() - 0.01)
    assert worker.generation_status(first)["state"] == "timed_out"
    old_marker = _dashboard_failure()
    worker._begin_generation()
    worker._complete_generation(first, "failed", time.time(), "SyncTimeout")
    second = worker.force_sync(deadline=time.time() - 0.01)
    assert worker.generation_status(second)["state"] == "timed_out"
    assert _open_failure(old_marker)[:2] == (None, None)

    selection, context, _ = _open_failure(_dashboard_failure())
    report_state.spy.response = FakeResponse(status=400, content=b'{"ok":false,"error":"invalid"}')
    status, _, response = _post("/.web/api/report", _guidance_request(selection))
    assert status == 400
    assert json.loads(response)["outcome"] == "unsupported_sync_context"
    assert len(report_state.spy.calls) == 1
    assert json.loads(report_state.spy.calls[0]["data"])["sync_context"] == context
    assert _post("/.web/api/report/context", {"selection": selection})[0] == 200
    report_state.spy.response = FakeResponse()
    assert _post("/.web/api/report", _guidance_request(selection, include_sync_context=False))[0] == 200
    legacy = json.loads(report_state.spy.calls[-1]["data"])
    assert "sync_context" not in legacy
    assert legacy["description"] == report.NO_DESCRIPTION


@pytest.mark.parametrize("include_sync, include_activity, expected", [
    (False, False, "failed"),
    (True, False, "unsupported_sync_context"),
    (False, True, "unsupported_attachment"),
    (True, True, "unsupported_attachment"),
])
def test_legacy_relay_rejection_keeps_selected_attachment_available(
    monkeypatch, report_state, include_sync, include_activity, expected,
):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    worker = storage.SyncThread(PRIVATE_EMAIL)
    generation = worker.force_sync(deadline=time.time() - 0.01)
    assert worker.generation_status(generation)["state"] == "timed_out"
    selection, context, page = _open_failure(_dashboard_failure())
    key, frozen = _activity_page(page)
    report_state.spy.response = FakeResponse(status=400, content=b'{"ok":false,"error":"invalid"}')

    status, _, reply = _post("/.web/api/report", _guidance_request(
        selection, include_sync_context=include_sync, activity_selection=key if include_activity else None,
    ))
    assert status == (502 if expected == "failed" else 400)
    assert json.loads(reply)["outcome"] == expected
    assert len(report_state.spy.calls) == 1
    sent = json.loads(report_state.spy.calls[0]["data"])
    assert sent.get("sync_context") == (context if include_sync else None)
    assert sent.get("activity_log") == (frozen if include_activity else None)
    assert _post("/.web/api/report/context", {"activity_selection": key, "selection": selection})[0] == 200


def test_legacy_relay_can_accept_common_activity_and_timeout_never_retries(report_state):
    activity.record("sync_failed")
    key, frozen = _activity_page()
    assert _post("/.web/api/report", _request(activity_selection=key))[0] == 200
    assert json.loads(report_state.spy.calls[0]["data"])["activity_log"] == frozen
    report_state.spy.error = TimeoutError()
    status, _, reply = _post("/.web/api/report", _request(activity_selection=key))
    assert status == 502 and json.loads(reply)["outcome"] == "unknown"
    assert len(report_state.spy.calls) == 2


@pytest.mark.parametrize("code, response, expected", [
    (400, b'{"ok":false,"error":"invalid"}', report.OUTCOME_UNSUPPORTED_SYNC_CONTEXT),
    (400, b'{"ok":false,"error":"different"}', report.OUTCOME_FAILED),
    (400, b'invalid', report.OUTCOME_UNKNOWN),
    (502, b'{"ok":false,"error":"invalid"}', report.OUTCOME_FAILED),
])
def test_real_urllib_http_error_classification(monkeypatch, code, response, expected):
    calls = []

    def fail(request, timeout):
        calls.append(request)
        raise urllib.error.HTTPError(request.full_url, code, "test", {}, io.BytesIO(response))

    monkeypatch.setattr(report.urllib.request, "build_opener", lambda *_: SimpleNamespace(open=fail))
    assert report.send_report(b"{}", has_sync_context=True) == expected
    assert len(calls) == 1


def test_coalesced_failure_requires_recovery_started_after_latest_failure():
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    owner = sync_reports.capture(PRIVATE_EMAIL)
    earlier = int(time.time() // 3600) * 3600 - 3600
    failure = {"kind": "failed", "stage": "dashboard_wait", "reason": "timeout"}
    recovery = {"kind": "recovered", "stage": "dav_reconcile"}
    sync_reports.record(PRIVATE_EMAIL, owner, earlier + 1, failure)
    sync_reports.record(PRIVATE_EMAIL, owner, earlier + 3, failure)
    sync_reports.record(
        PRIVATE_EMAIL, owner, earlier + 4, recovery, recovered_start=earlier + 2,
    )

    path = Path(sync_reports._path(Credentials(), owner.generation))
    assert json.loads(path.read_text())["rows"] == [{"at": earlier + 3, **failure, "count": 2}]

    sync_reports.record(
        PRIVATE_EMAIL, owner, earlier + 6, recovery, recovered_start=earlier + 5,
    )
    assert json.loads(path.read_text())["rows"][-1] == {"at": earlier + 6, **recovery}


def test_retention_and_history_corruption_leave_ordinary_report_available(monkeypatch):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    owner = sync_reports.capture(PRIVATE_EMAIL)
    fields = {"kind": "failed", "stage": "session", "reason": "other"}
    now = time.time()
    path = Path(sync_reports._path(Credentials(), owner.generation))
    for hour in reversed(range(34)):
        sync_reports.record(PRIVATE_EMAIL, owner, now - 3600 * hour, fields)
    assert len(json.loads(path.read_text())["rows"]) == 32
    record = json.loads(path.read_text())
    record["rows"][0]["at"] = now - sync_reports.RETENTION - 1
    record["rows"][1]["at"] = now + 3600
    record["rows"][2]["password"] = "private-marker"
    path.write_text(json.dumps(record))
    _get("/.web/")
    assert len(json.loads(path.read_text())["rows"]) == 29

    worker = storage.SyncThread(PRIVATE_EMAIL)
    generation = worker.force_sync(deadline=time.time() - 0.01)
    assert worker.generation_status(generation)["state"] == "timed_out"
    marker = _dashboard_failure()
    selection, context, _ = _open_failure(marker)
    assert len(context["history"]) <= 32
    path.write_text("invalid local data")
    assert _open_failure(marker)[:2] == (None, None)
    assert _post("/.web/api/report/context", {"selection": selection})[0] == 409
    assert _post("/.web/api/report", _request())[0] == 200


def test_clear_and_logout_revoke_in_flight_sync_evidence(monkeypatch, tmp_path):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    worker = storage.SyncThread(PRIVATE_EMAIL, daemon=True)
    storage._sync_threads[PRIVATE_EMAIL] = worker
    service = MagicMock()
    _bind_test_session(monkeypatch, PRIVATE_EMAIL, service)
    owner = sync_reports.capture(PRIVATE_EMAIL)
    old = {"kind": "failed", "stage": "session", "reason": "other"}
    sync_reports.record(PRIVATE_EMAIL, owner, time.time(), old)
    _, _, dashboard = _get("/.web/")
    control = re.search(rb'data-report-clear="([^"]+)"', dashboard).group(1).decode()
    entered, finish = threading.Event(), threading.Event()

    def inflight_failure():
        entered.set()
        assert finish.wait(5)
        raise RuntimeError("late private failure")

    service.sync.side_effect = inflight_failure
    generation = worker.force_sync()
    worker.start()
    try:
        assert entered.wait(5)
        assert _post("/.web/api/report/clear", {"selection": control})[0] == 200
        finish.set()
        assert worker.wait_for_generation(generation, timeout=5)
        worker.generation_status(generation)
        path = Path(sync_reports._path(Credentials(), owner.generation))
        assert not json.loads(path.read_text())["rows"]
        assert re.search(
            rb'class="fingerprint-help">[^<]*<a href="/\.web/report">Report this problem</a>',
            _get("/.web/")[2],
        )
        assert b'/.web/report?failure=' not in _get("/.web/")[2]

        # A new attempt after clear may report. Logout during the following
        # operation may never publish into a later credential slot.
        entered.clear()
        finish.clear()
        successor = worker.force_sync()
        assert entered.wait(5)
        accounts.logout_account(PRIVATE_EMAIL)
        accounts.store_authenticated_account(PRIVATE_EMAIL, "synthetic-new", PRIVATE_SERVER)
        finish.set()
        assert worker.wait_for_generation(successor, timeout=5)
        worker.generation_status(successor)
        assert b'/.web/report?failure=' not in _get("/.web/")[2]
        new_owner = sync_reports.capture(PRIVATE_EMAIL)
        assert new_owner.generation != owner.generation
        assert not Path(sync_reports._path(Credentials(), new_owner.generation)).exists()
    finally:
        finish.set()
        worker.stop()
        worker.join(timeout=5)


def test_failed_history_write_keeps_the_worker_and_report_available(monkeypatch):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    service = MagicMock()
    service.sync.side_effect = RuntimeError("private error details")
    _bind_test_session(monkeypatch, PRIVATE_EMAIL, service)
    monkeypatch.setattr(sync_reports, "_write", MagicMock(side_effect=OSError("test")))
    assert _observe_worker(PRIVATE_EMAIL)["state"] == "failed"
    _, context, _ = _open_failure(_dashboard_failure())
    assert context["failure"]["reason"] == "other"
    assert "history" not in context
    assert _post("/.web/api/report", _request())[0] == 200


@pytest.mark.skipif(NODE is None, reason="node is required to exercise the report page script")
def test_contextual_browser_preview_copy_email_consent_and_retry(tmp_path, monkeypatch):
    _store_accounts((PRIVATE_EMAIL, PRIVATE_SERVER))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda *_: None)
    worker = storage.SyncThread(PRIVATE_EMAIL)
    generation = worker.force_sync(deadline=time.time() - 0.01)
    assert worker.generation_status(generation)["state"] == "timed_out"
    activity.record("listener_started")
    _, context, page = _open_failure(_dashboard_failure())
    _, frozen_activity = _activity_page(page)
    assert html.escape(report.preview_text(context)) in page
    start = page.index("<script>") + len("<script>")
    script = page[start:page.index("</script>", start)]
    setup = r"""
const assert = require('node:assert/strict');
const tick = () => new Promise(resolve => setImmediate(resolve));
const callbacks = {};
const elements = {};
for (const name of ['reportSend', 'reportCopy', 'reportEmail', 'reportForm', 'reportThanks',
                    'reportMessage', 'reportSize', 'reportDescription', 'reportSummary',
                    'reportContact', 'kindProblem', 'kindFeature', 'includeDiagnostics',
                    'includeSyncContext', 'diagnosticsPreview', 'syncContextFields',
                    'syncContextPreview', 'clearSyncContext', 'includeActivity',
                    'activityPreview', 'activityText', 'activityEmpty']) {
    elements[name] = {
        value: '', checked: false, disabled: false, textContent: '',
        addEventListener(event, fn) { callbacks[name + event] = fn; },
        querySelector() { return {}; },
        classList: {toggle() {}, add() {}, remove() {}},
    };
}
elements.reportSummary.value = 'Bridge sync failed';
elements.includeSyncContext.checked = true;
elements.includeDiagnostics.checked = true;
elements.kindProblem.checked = true;
global.document = {getElementById: name => elements[name]};
global.window = {isSecureContext: true, location: {}, addEventListener() {}};
let copied = [];
Object.defineProperty(global, 'navigator', {value: {clipboard: {writeText: async text => {copied.push(text);}}}});
global.BroadcastChannel = undefined;
let sent = [];
let response = {status: 400, outcome: 'unsupported_sync_context'};
let active = true;
let activityActive = true;
let contextGate = null;
global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(options.headers['X-SilentSuite-CSRF']);
    if (url === '/.web/api/report/context') {
        if (contextGate) await contextGate;
        const stale = {};
        if (body.selection && !active) stale.context_expired = true;
        if (body.activity_selection && !activityActive) stale.activity_expired = true;
        const ok = !Object.keys(stale).length;
        return {status: ok ? 200 : 409, ok, json: async () => stale};
    }
    assert.equal(url, '/.web/api/report');
    sent.push(body);
    return {status: response.status, json: async () => ({outcome: response.outcome})};
};
"""
    actions = r"""
(async () => {
    const attachment = '--- Sync context ---\n' + expected;
    const activityAttachment = '--- Activity log ---\n' + expectedActivity;
    assert.equal(elements.includeActivity.checked, false);
    callbacks.reportCopyclick();
    await tick();
    assert.ok(copied[0].includes(attachment));
    assert.ok(copied[0].includes('(No description provided)'));
    callbacks.reportEmailclick();
    await tick();
    const mail = new URLSearchParams(window.location.href.split('?')[1]).get('body');
    assert.equal(mail, copied[0]);
    assert.ok(!mail.includes(activityAttachment));

    elements.includeSyncContext.checked = false;
    callbacks.includeSyncContextchange();
    elements.includeActivity.checked = true;
    callbacks.includeActivitychange();
    response = {status: 400, outcome: 'unsupported_attachment'};
    callbacks.reportSendclick();
    await tick();
    assert.equal(sent.length, 1);
    assert.ok(sent[0].activity_selection);
    assert.equal(sent[0].include_sync_context, false);
    assert.equal(elements.includeActivity.checked, true);
    assert.equal(elements.reportSend.disabled, true);
    elements.includeActivity.checked = false;
    callbacks.includeActivitychange();
    assert.equal(elements.reportSend.disabled, false);
    response = {status: 400, outcome: 'unsupported_sync_context'};
    sent = [];
    elements.includeSyncContext.checked = true;
    callbacks.includeSyncContextchange();

    elements.includeActivity.checked = true;
    callbacks.includeActivitychange();
    callbacks.reportCopyclick();
    await tick();
    assert.ok(copied.at(-1).includes(attachment));
    assert.ok(copied.at(-1).includes(activityAttachment));
    callbacks.reportEmailclick();
    await tick();
    assert.equal(new URLSearchParams(window.location.href.split('?')[1]).get('body'), copied.at(-1));

    let release;
    contextGate = new Promise(resolve => { release = resolve; });
    const beforeRace = copied.length;
    const beforeMail = window.location.href;
    callbacks.reportCopyclick();
    elements.includeSyncContext.checked = false;
    callbacks.includeSyncContextchange();
    release();
    await tick();
    assert.equal(copied.length, beforeRace);

    contextGate = new Promise(resolve => { release = resolve; });
    callbacks.reportEmailclick();
    elements.includeSyncContext.checked = true;
    callbacks.includeSyncContextchange();
    release();
    await tick();
    assert.equal(window.location.href, beforeMail);
    contextGate = null;

    elements.includeSyncContext.checked = false;
    callbacks.includeSyncContextchange();
    callbacks.reportCopyclick();
    await tick();
    assert.ok(copied.at(-1).includes(activityAttachment));
    assert.ok(!copied.at(-1).includes(attachment));
    elements.kindFeature.checked = true;
    callbacks.kindFeaturechange();
    assert.equal(elements.includeActivity.checked, true);
    elements.kindFeature.checked = false;
    callbacks.kindProblemchange();
    activityActive = false;
    const beforeExpiry = copied.length;
    callbacks.reportCopyclick();
    callbacks.reportEmailclick();
    await tick();
    assert.equal(copied.length, beforeExpiry);
    assert.equal(window.location.href, beforeMail);
    assert.equal(elements.includeActivity.checked, false);
    assert.equal(elements.includeActivity.disabled, true);

    copied = [copied[0]];
    elements.includeSyncContext.checked = true;
    callbacks.includeSyncContextchange();

    // Definite validation rejection leaves the original attachment available.
    callbacks.reportSendclick();
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].include_sync_context, true);
    assert.ok(elements.reportSend.disabled);
    callbacks.reportSendclick();
    await tick();
    assert.equal(sent.length, 1);
    callbacks.reportCopyclick();
    await tick();
    assert.equal(copied[1], copied[0]);

    elements.includeSyncContext.checked = false;
    callbacks.includeSyncContextchange();
    assert.equal(elements.reportSend.disabled, false);
    callbacks.reportCopyclick();
    await tick();
    assert.ok(!copied[2].includes('--- Sync context ---'));
    assert.ok(copied[2].includes('(No description provided)'));
    response = {status: 502, outcome: 'unknown'};
    callbacks.reportSendclick();
    await tick();
    callbacks.reportSendclick();
    await tick();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].include_sync_context, false);
    assert.equal(sent[1].description, '(No description provided)');

    elements.includeSyncContext.checked = true;
    elements.kindFeature.checked = true;
    callbacks.kindFeaturechange();
    assert.equal(elements.includeSyncContext.checked, false);
    elements.kindFeature.checked = false;
    callbacks.kindProblemchange();
    assert.equal(elements.includeSyncContext.checked, false);

    elements.includeSyncContext.checked = true;
    active = false;
    callbacks.reportCopyclick();
    await tick();
    assert.equal(copied.length, 3);
    assert.equal(elements.includeSyncContext.checked, false);
    elements.reportDescription.value = 'é'.repeat(17000);
    callbacks.reportForminput();
    assert.ok(elements.reportSize.textContent.includes('too large'));
    callbacks.reportCopyclick();
    await tick();
    assert.ok(copied[3].includes(elements.reportDescription.value));
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
    source = tmp_path / "report-actions.js"
    source.write_text(
        f"const expected = {json.dumps(report.preview_text(context))};\n"
        f"const expectedActivity = {json.dumps(report.preview_text(frozen_activity))};\n"
        + setup + script + actions,
        encoding="utf-8",
    )
    result = subprocess.run([NODE, str(source)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr


# ---------------------------------------------------------------------------
# Tray
# ---------------------------------------------------------------------------


class _FakeMenu:
    SEPARATOR = object()

    def __init__(self, *items):
        self.items = items


class _FakeMenuItem:
    def __init__(self, text, action, **kwargs):
        self._text = text
        self.action = action
        self.kwargs = kwargs

    @property
    def text(self):
        return self._text(self) if callable(self._text) else self._text


def test_tray_report_item_opens_dashboard_report_page(monkeypatch, fresh_registry):
    monkeypatch.setattr(tray, "TRAY_AVAILABLE", True)
    monkeypatch.setattr(tray, "pystray", SimpleNamespace(Menu=_FakeMenu, MenuItem=_FakeMenuItem))
    monkeypatch.setattr(tray, "_get_accounts", lambda: [])
    monkeypatch.setattr(config, "LISTEN_ADDRESS", "127.0.0.1")
    monkeypatch.setattr(config, "LISTEN_PORT", 37358)
    monkeypatch.setattr(config, "SSL_ENABLED", False)
    open_browser = MagicMock()
    monkeypatch.setattr(tray.webbrowser, "open", open_browser)

    menu = tray.BridgeTray()._build_menu()
    item = next(i for i in menu.items if isinstance(i, _FakeMenuItem) and i.text == "Report a problem")
    item.action("icon", "item")
    open_browser.assert_called_once_with("http://127.0.0.1:37358/.web/report")
