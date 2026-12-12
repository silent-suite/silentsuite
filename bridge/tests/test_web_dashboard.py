"""Tests for the bridge dashboard renderer."""

import io
import json
import shutil
import subprocess
import threading
from unittest.mock import MagicMock

import pytest
from radicale.app import Application

import silentsuite_bridge.auth_browser as auth_browser
import silentsuite_bridge.web as web_module
from silentsuite_bridge import __main__ as bridge_main
from silentsuite_bridge import accounts, config
from silentsuite_bridge.accounts import AccountOperationResult
from silentsuite_bridge.auth_browser import AuthenticatedAccount, AuthenticationError
from silentsuite_bridge.local_cache.models import CollectionEntity, ItemEntity
from silentsuite_bridge.radicale import storage
from silentsuite_bridge.radicale.creds import Credentials
from silentsuite_bridge.web import (
    Web,
    _bridge_status,
    _dashboard_csrf_token,
    _render_dashboard,
    forget_account_status,
    update_status,
)
from tests.settings_lock_holder import hold_settings_lock

NODE = shutil.which("node")

# Default Host header matching a localhost variant so the SEC-R7.4 Host check
# accepts the request. Tests that exercise the rejection path set this explicitly.
_LOCAL_HOST = "localhost:37358"


def _stamped_environ(listener_host="127.0.0.1", listener_port=37358,
                     accepted_host="127.0.0.1", peer="127.0.0.1",
                     ssl=False, **extra):
    """Build a WSGI environ dict with trusted loopback evidence.

    accepted_local uses the same port as the bound listener (the request is
    accepted on the listener that bound it); the evidence gate requires the
    accepted-local port to equal the listener port.
    """
    from silentsuite_bridge.radicale.server import _ListenerEvidence

    evidence = _ListenerEvidence(
        listener=(listener_host, listener_port),
        accepted_local=(accepted_host, listener_port),
        peer=peer,
        ssl=ssl,
    )
    host_authority = f"[{listener_host}]" if ":" in listener_host else listener_host
    environ = {
        "HTTP_HOST": f"{host_authority}:{listener_port}",
        "REMOTE_ADDR": peer,
        "silentsuite_bridge.evidence": evidence,
    }
    environ.update(extra)
    return environ


def _get_environ(host=_LOCAL_HOST):
    environ = _stamped_environ()
    if host is None:
        environ.pop("HTTP_HOST", None)
    elif host != "127.0.0.1:37358":
        environ["HTTP_HOST"] = host
    return environ


def _post_environ(body=b"", csrf_token=None, host=_LOCAL_HOST):
    environ = _stamped_environ()
    environ["CONTENT_LENGTH"] = str(len(body))
    environ["wsgi.input"] = io.BytesIO(body)
    if host is None:
        environ.pop("HTTP_HOST", None)
    elif host != "127.0.0.1:37358":
        environ["HTTP_HOST"] = host
    if csrf_token is not None:
        environ["HTTP_X_SILENTSUITE_CSRF"] = csrf_token
    return environ


def _reset_status():
    _bridge_status.update({
        "state": "starting",
        "last_sync": None,
        "error": None,
        "collections": {"calendars": 0, "contacts": 0, "tasks": 0},
        "collections_by_account": {},
        "collections_scope": "all configured accounts",
    })


def _wsgi_response(app, method, path):
    captured = {}

    def start_response(status, headers):
        captured["status"] = status
        captured["headers"] = dict(headers)

    environ = {
        "REQUEST_METHOD": method,
        "PATH_INFO": path,
        "SCRIPT_NAME": "",
        # #720: dashboard requires loopback evidence in WSGI environ
        **{k: v for k, v in _stamped_environ(listener_host="127.0.0.1", listener_port=37358).items()},
        "SERVER_NAME": "127.0.0.1",
        "SERVER_PORT": "37358",
        "SERVER_PROTOCOL": "HTTP/1.1",
        "REMOTE_ADDR": "127.0.0.1",
        "wsgi.version": (1, 0),
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(b""),
        "wsgi.errors": io.StringIO(),
        "wsgi.multithread": False,
        "wsgi.multiprocess": False,
        "wsgi.run_once": False,
    }
    body = b"".join(app(environ, start_response))
    return captured["status"], captured["headers"], body


def test_render_dashboard_lists_each_configured_account(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(config, "LISTEN_ADDRESS", "127.0.0.1")
    monkeypatch.setattr(config, "LISTEN_PORT", 37358)
    monkeypatch.setattr(
        web_module,
        "_account_fingerprint",
        lambda _creds, username: f"fingerprint for {username}",
    )

    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.set_etebase("bob@example.com", "bob-session", "https://server-b.test")
    creds.save()

    update_status(
        "connected",
        collections={"calendars": 2, "contacts": 1, "tasks": 0},
        scope="all configured accounts",
    )

    html = _render_dashboard()

    assert "alice@example.com" in html
    assert "bob@example.com" in html
    assert "https://server-a.test" in html
    assert "https://server-b.test" in html
    assert "http://127.0.0.1:37358/alice@example.com/" in html
    assert "http://127.0.0.1:37358/bob@example.com/" in html
    assert "Collections (all configured accounts)" in html
    assert "2 calendars \u00b7 1 address book \u00b7 0 task lists" in html
    assert "window.SILENTSUITE_DASHBOARD_CSRF" in html
    assert "X-SilentSuite-CSRF" in html

    assert "Add / Re-authenticate Account" in html
    assert "Add or re-authenticate an account" in html
    assert 'class="login-panel hidden"' in html
    assert 'onclick="hideLoginPanel()">Cancel</button>' in html
    assert 'data-account="alice@example.com"' in html
    assert 'onclick="logoutAccount(this)"' in html
    assert 'onclick="removeAccount(this)"' in html
    assert 'data-fingerprint="fingerprint for alice@example.com"' in html
    assert "Hidden until revealed" in html
    assert "Compare this with Android and the web app" in html
    assert 'onclick="toggleFingerprint(\'accountFingerprint0\', this)"' in html
    assert 'data-copy-target="accountFingerprint0"' in html


def test_update_status_aggregates_background_sync_counts(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, _username: None)

    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.set_etebase("bob@example.com", "bob-session", "https://server-b.test")
    creds.save()

    update_status(
        "connected",
        collections={"calendars": 2, "contacts": 0, "tasks": 1},
        account="alice@example.com",
    )
    update_status(
        "connected",
        collections={"calendars": 1, "contacts": 3, "tasks": 0},
        account="bob@example.com",
    )

    assert _bridge_status["collections"] == {
        "calendars": 3,
        "contacts": 3,
        "tasks": 1,
    }
    assert _bridge_status["collections_scope"] == "all configured accounts"

    html = _render_dashboard()
    assert "3 calendars \u00b7 3 address books \u00b7 1 task list" in html


def test_successful_account_does_not_clear_another_account_failure():
    _reset_status()

    update_status("error", error="SyncFailure", account="failed@example.com")
    update_status(
        "connected",
        collections={"calendars": 1, "contacts": 0, "tasks": 0},
        account="healthy@example.com",
    )

    assert _bridge_status["state"] == "error"
    assert _bridge_status["error"] == "One or more configured accounts failed to sync"


def test_error_banner_links_to_problem_report(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setitem(_bridge_status, "account_states", {})
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, _username: None)
    creds = Credentials()
    creds.set_etebase("failed@example.com", "failed-session", "https://server.test")
    creds.save()
    update_status("error", error="SyncFailure", account="failed@example.com")

    html = _render_dashboard()

    assert (
        '<div class="error-banner">One or more configured accounts failed to sync '
        '<a href="/.web/report">Report this problem</a></div>'
    ) in html


def _account_card(page, username):
    start = page.index(f"<h4>{username}</h4>")
    return page[start:page.index('<div class="account-actions">', start)]


def test_reauth_required_account_shows_sign_in_again_notice(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setitem(_bridge_status, "account_states", {})
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, _username: None)
    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.set_etebase("bob@example.com", "bob-session", "https://server-b.test")
    creds.set_etebase("carol@example.com", "carol-session", "https://server-c.test")
    creds.save()
    notice = (
        "This account needs you to sign in again. If you changed your login email, "
        "sign in with the new email. Keep this account until you have checked that "
        "its changes are synced."
    )
    assert web_module.REAUTH_REQUIRED_TEXT == notice

    update_status("error", error=web_module.REAUTH_REQUIRED, account="alice@example.com")
    update_status("error", error="ConnectionError", account="bob@example.com")
    update_status(
        "connected",
        collections={"calendars": 1, "contacts": 0, "tasks": 0},
        account="carol@example.com",
    )
    page = _render_dashboard()

    assert page.count(notice) == 1
    assert notice in _account_card(page, "alice@example.com")
    assert notice not in _account_card(page, "bob@example.com")
    assert notice not in _account_card(page, "carol@example.com")
    assert _bridge_status["account_states"]["bob@example.com"]["error"] == "ConnectionError"
    assert _bridge_status["error"] == "One or more configured accounts failed to sync"

    update_status(
        "connected",
        collections={"calendars": 1, "contacts": 0, "tasks": 0},
        account="alice@example.com",
    )
    assert notice not in _render_dashboard()


def test_render_dashboard_uses_https_urls_when_ssl_enabled(tmp_path, monkeypatch):
    """AC 11: with SSL enabled, account DAV URLs use https://."""
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(config, "LISTEN_ADDRESS", "127.0.0.1")
    monkeypatch.setattr(config, "LISTEN_PORT", 37358)
    monkeypatch.setattr(config, "SSL_ENABLED", True)
    monkeypatch.setattr(
        web_module,
        "_account_fingerprint",
        lambda _creds, _username: None,
    )

    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.save()

    update_status(
        "connected",
        collections={"calendars": 2, "contacts": 1, "tasks": 0},
        scope="all configured accounts",
    )

    html = _render_dashboard()

    assert "https://127.0.0.1:37358/alice@example.com/" in html
    assert "http://127.0.0.1:37358/alice@example.com/" not in html
    assert "Advanced setup with SSL" in html


def test_render_dashboard_handles_no_accounts(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))

    html = _render_dashboard()

    assert "No accounts configured" in html
    assert "Set up your bridge account" in html
    assert 'data-required="true"' in html
    # The panel can't be hidden without an account, so first run has no Cancel.
    assert 'onclick="hideLoginPanel()"' not in html
    assert 'id="dashboardLoginForm"' in html
    assert 'name="password"' in html
    assert "Add / Re-authenticate Account" in html
    # First run leads with sign-in; network details sit below it, collapsed.
    network = html.index('<details class="url-section network-details">')
    assert html.index('id="dashboardLoginForm"') < network
    assert html.index("<summary>Advanced: network</summary>") > network
    assert html.index("CSRF token") > network


def test_render_dashboard_escapes_account_action_attributes(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, _username: None)

    username = "evil\"'<account@example.com"
    creds = Credentials()
    creds.set_etebase(username, "session", "https://server.test")
    creds.save()

    html = _render_dashboard()

    assert 'data-account="evil&quot;&#x27;&lt;account@example.com"' in html
    assert username not in html
    assert "logoutAccount('" not in html
    assert "removeAccount('" not in html


def test_add_account_button_bound_via_add_event_listener(tmp_path, monkeypatch):
    """#333: the Add/Re-authenticate button must not rely on an inline onclick
    resolving a global showLoginPanel function - bind via addEventListener."""
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))

    html = _render_dashboard()

    assert 'onclick="showLoginPanel()"' not in html
    assert "addEventListener('click', showLoginPanel)" in html
    # CSRF must be injected as a JSON string literal (no surrounding single quotes
    # in the template) so it is always valid JS.
    assert "window.SILENTSUITE_DASHBOARD_CSRF = {{CSRF_TOKEN}}" not in html


def test_dashboard_sync_script_checks_status_and_polls_request(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))

    html = _render_dashboard()

    assert "if (!r.ok)" in html
    assert "data.request_id" in html
    assert "encodeURIComponent(requestId)" in html
    assert "data.state === 'succeeded'" in html
    assert "data.state === 'failed' || data.state === 'timed_out'" in html


def test_forget_account_status_removes_one_accounts_counts():
    _reset_status()
    update_status(
        "connected",
        collections={"calendars": 2, "contacts": 0, "tasks": 1},
        account="alice@example.com",
    )
    update_status(
        "connected",
        collections={"calendars": 1, "contacts": 3, "tasks": 0},
        account="bob@example.com",
    )

    forget_account_status("alice@example.com")

    assert _bridge_status["collections"] == {
        "calendars": 1,
        "contacts": 3,
        "tasks": 0,
    }
    assert "alice@example.com" not in _bridge_status["collections_by_account"]


def test_dump_api_returns_404_when_disabled(monkeypatch):
    monkeypatch.setattr(config, "DASHBOARD_DUMP_ENABLED", False)
    web = Web.__new__(Web)

    status, headers, body = web.get(_get_environ(), "", "/.web/api/dump", None)

    assert status == 404
    assert headers == {}
    assert body == b"Not found"


def test_dump_api_requires_csrf_when_enabled(monkeypatch):
    monkeypatch.setattr(config, "DASHBOARD_DUMP_ENABLED", True)
    web = Web.__new__(Web)

    status, headers, body = web.get(_get_environ(), "", "/.web/api/dump", None)

    assert status == 403
    assert headers["Content-Type"] == "application/json"
    assert json.loads(body)["error"] == "Invalid dashboard CSRF token"


def test_dump_api_redacts_identifiers_and_remote_tokens(mem_db, user, monkeypatch):
    monkeypatch.setattr(config, "DASHBOARD_DUMP_ENABLED", True)
    collection = CollectionEntity.create(
        local_user=user,
        uid="private-address-book",
        stoken="private-remote-stoken",
        local_stoken="private-local-stoken",
        eb_col=b"collection-cache",
    )
    ItemEntity.create(
        collection=collection,
        uid="private-contact-uid",
        eb_item=b"item-cache",
        dirty=True,
    )
    environ = _get_environ()
    environ["HTTP_X_SILENTSUITE_CSRF"] = _dashboard_csrf_token
    web = Web.__new__(Web)

    status, _, body = web.get(environ, "", "/.web/api/dump", None)

    assert status == 200
    text = body.decode()
    assert "private-address-book" not in text
    assert "private-contact-uid" not in text
    assert "private-remote-stoken" not in text
    assert "private-local-stoken" not in text
    assert '"uid"' not in text
    assert '"stoken"' not in text
    assert '"local_stoken"' not in text


def test_root_route_serves_dashboard(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    web = Web.__new__(Web)

    status, headers, body = web.get(_get_environ(), "", "/", None)

    assert status == 200
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert b"SilentSuite Bridge" in body
    assert b"dashboardLoginForm" in body


@pytest.mark.parametrize("path", ["/.web/", "/.web"])
def test_web_compat_route_serves_dashboard(path, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    web = Web.__new__(Web)

    status, headers, body = web.get(_get_environ(), "", path, None)

    assert status == 200
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert b"SilentSuite Bridge" in body
    assert b"dashboardLoginForm" in body


@pytest.mark.parametrize("path", ["/", "/.web", "/.web/api/status"])
def test_dashboard_get_rejects_non_local_host(path, tmp_path, monkeypatch):
    # SEC-R7.4: a non-local Host header (DNS-rebinding / cross-origin) is
    # rejected before any dashboard processing. Denial returns a plain 404
    # matching Radicale's disabled-web-module response, not a JSON 403.
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    web = Web.__new__(Web)

    status, headers, body = web.get(
        _get_environ(host="evil.example.com"), "", path, None
    )

    assert status == 404
    assert headers == {}
    assert body == b"Not found"


def test_dashboard_post_rejects_non_local_host():
    # SEC-R7.4: non-local Host headers are rejected on mutating endpoints
    # before CSRF validation or body parsing. Denial is a plain 404.
    web = Web.__new__(Web)

    status, headers, body = web.post(
        _post_environ(csrf_token=_dashboard_csrf_token, host="evil.example.com"),
        "",
        "/.web/api/sync",
        None,
    )

    assert status == 404
    assert headers == {}
    assert body == b"Not found"


def test_radicale_root_redirect_terminates_at_dashboard(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(config, "DATABASE_FILE", str(tmp_path / "bridge_data.db"))
    monkeypatch.setattr(config, "SETTINGS_FILE", str(tmp_path / "settings.json"))
    monkeypatch.setattr(config, "LISTEN_ADDRESS", "127.0.0.1")
    monkeypatch.setattr(config, "SERVER_HOSTS", "127.0.0.1:37358")
    monkeypatch.setattr(config, "is_dashboard_enabled", lambda: True)
    app = Application(bridge_main.build_radicale_configuration())

    status, headers, body = _wsgi_response(app, "GET", "/")

    assert status == "302 Found"
    assert headers["Location"] == "/.web"
    assert body == b"Redirected to /.web"

    status, headers, body = _wsgi_response(app, "GET", "/.web")

    assert status == "200 OK"
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert b"SilentSuite Bridge" in body

    status, headers, body = _wsgi_response(app, "HEAD", "/.web")

    assert status == "200 OK"
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert body == b""


def test_dashboard_post_requires_csrf_token():
    web = Web.__new__(Web)

    status, headers, body = web.post(_post_environ(), "", "/.web/api/sync", None)

    assert status == 403
    assert headers["Content-Type"] == "application/json"
    assert json.loads(body)["error"] == "Invalid dashboard CSRF token"


def test_dashboard_sync_post_returns_request_id_without_waiting(monkeypatch):
    web_module._sync_requests.clear()
    monkeypatch.setattr(accounts, "list_accounts", lambda: ["account@example.com"])
    thread = MagicMock()
    thread.is_alive.return_value = True
    thread.force_sync.return_value = 7
    thread.generation_status.return_value = {
        "generation": 7,
        "state": "pending",
        "started_at": None,
        "completed_at": None,
        "error_code": None,
    }
    monkeypatch.setattr(storage, "_sync_threads", {"account@example.com": thread})
    web = Web.__new__(Web)

    status, headers, body = web.post(
        _post_environ(csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/sync",
        None,
    )

    assert status == 202
    assert headers["Content-Type"] == "application/json"
    payload = json.loads(body)
    assert payload["ok"] is True
    assert payload["state"] == "pending"
    assert payload["request_id"]
    thread.force_sync.assert_called_once()
    assert thread.force_sync.call_args.kwargs["deadline"] == payload["deadline"]
    thread.wait_for_sync.assert_not_called()


def test_dashboard_sync_post_fails_when_no_live_worker(monkeypatch):
    web_module._sync_requests.clear()
    monkeypatch.setattr(accounts, "list_accounts", lambda: ["account@example.com"])
    thread = MagicMock()
    thread.is_alive.return_value = False
    monkeypatch.setattr(storage, "_sync_threads", {"account@example.com": thread})
    web = Web.__new__(Web)

    status, headers, body = web.post(
        _post_environ(csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/sync",
        None,
    )

    assert status == 503
    assert headers["Content-Type"] == "application/json"
    assert json.loads(body) == {
        "ok": False,
        "error": "Sync isn't running yet. Try again in a moment, or restart the bridge.",
    }


def test_dashboard_sync_post_without_account_says_to_sign_in(monkeypatch):
    web_module._sync_requests.clear()
    monkeypatch.setattr(accounts, "list_accounts", lambda: [])
    monkeypatch.setattr(storage, "_sync_threads", {})

    status, _, body = Web.__new__(Web).post(
        _post_environ(csrf_token=_dashboard_csrf_token), "", "/.web/api/sync", None,
    )

    assert status == 503
    assert json.loads(body) == {"ok": False, "error": "Sign in to an account first."}


def test_dashboard_disables_sync_now_until_an_account_is_configured(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, _username: None)

    html = _render_dashboard()
    assert 'onclick="triggerSync()" disabled>Sync Now</button>' in html
    assert 'color:#888;">Sign in to an account first.</span>' in html

    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.save()

    html = _render_dashboard()
    assert 'onclick="triggerSync()">Sync Now</button>' in html
    assert 'Sign in to an account first.' not in html


def test_dashboard_sync_request_reports_generation_completion(monkeypatch):
    web_module._sync_requests.clear()
    monkeypatch.setattr(accounts, "list_accounts", lambda: ["account@example.com"])
    thread = MagicMock()
    thread.is_alive.return_value = True
    thread.force_sync.return_value = 7
    thread.generation_status.return_value = {
        "generation": 7,
        "state": "succeeded",
        "started_at": 100.0,
        "completed_at": 101.0,
        "error_code": None,
    }
    monkeypatch.setattr(storage, "_sync_threads", {"account@example.com": thread})
    web = Web.__new__(Web)
    _, _, post_body = web.post(
        _post_environ(csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/sync",
        None,
    )
    request_id = json.loads(post_body)["request_id"]

    status, headers, body = web.get(
        _get_environ(),
        "",
        f"/.web/api/sync/{request_id}",
        None,
    )

    assert status == 200
    assert headers["Content-Type"] == "application/json"
    payload = json.loads(body)
    assert payload["request_id"] == request_id
    assert payload["state"] == "succeeded"
    assert payload["accounts"] == {
        "total": 1,
        "pending": 0,
        "running": 0,
        "succeeded": 1,
        "failed": 0,
        "timed_out": 0,
    }
    assert "account@example.com" not in body.decode()


@pytest.mark.parametrize(
    "error_code, expected_flag",
    [("ReauthRequired", True), ("ConnectionError", False), ("SyncTimeout", False)],
)
def test_dashboard_sync_request_flags_refused_session(
    monkeypatch, error_code, expected_flag
):
    web_module._sync_requests.clear()
    monkeypatch.setattr(
        accounts, "list_accounts", lambda: ["refused@example.com", "fine@example.com"]
    )
    refused = MagicMock()
    refused.is_alive.return_value = True
    refused.force_sync.return_value = 3
    refused.generation_status.return_value = {
        "generation": 3,
        "state": "failed",
        "started_at": 100.0,
        "completed_at": 101.0,
        "error_code": error_code,
    }
    fine = MagicMock()
    fine.is_alive.return_value = True
    fine.force_sync.return_value = 4
    fine.generation_status.return_value = {
        "generation": 4,
        "state": "succeeded",
        "started_at": 100.0,
        "completed_at": 101.0,
        "error_code": None,
    }
    monkeypatch.setattr(
        storage,
        "_sync_threads",
        {"refused@example.com": refused, "fine@example.com": fine},
    )
    web = Web.__new__(Web)
    _, _, post_body = web.post(
        _post_environ(csrf_token=_dashboard_csrf_token), "", "/.web/api/sync", None
    )
    request_id = json.loads(post_body)["request_id"]

    status, _, body = web.get(_get_environ(), "", f"/.web/api/sync/{request_id}", None)

    assert status == 200
    payload = json.loads(body)
    assert payload["state"] == "partial_failure"
    assert payload["reauth_required"] is expected_flag
    assert "refused@example.com" not in body.decode()
    # The terminal result is kept, flag included, for later polls.
    _, _, again = web.get(_get_environ(), "", f"/.web/api/sync/{request_id}", None)
    assert json.loads(again)["reauth_required"] is expected_flag


def test_dashboard_sync_waits_for_all_configured_accounts(monkeypatch):
    web_module._sync_requests.clear()
    monkeypatch.setattr(
        accounts,
        "list_accounts",
        lambda: ["live@example.com", "missing@example.com"],
    )
    thread = MagicMock()
    thread.is_alive.return_value = True
    thread.force_sync.return_value = 4
    thread.generation_status.return_value = {
        "generation": 4,
        "state": "running",
        "started_at": 100.0,
        "completed_at": None,
        "error_code": None,
    }
    monkeypatch.setattr(storage, "_sync_threads", {"live@example.com": thread})
    web = Web.__new__(Web)

    _, _, first_body = web.post(
        _post_environ(csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/sync",
        None,
    )
    first = json.loads(first_body)
    assert first["state"] == "running"
    assert first["accounts"]["failed"] == 1

    _, _, duplicate_body = web.post(
        _post_environ(csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/sync",
        None,
    )
    assert json.loads(duplicate_body)["request_id"] == first["request_id"]

    thread.generation_status.return_value = {
        "generation": 4,
        "state": "succeeded",
        "started_at": 100.0,
        "completed_at": 101.0,
        "error_code": None,
    }
    _, _, final_body = web.get(
        _get_environ(),
        "",
        f"/.web/api/sync/{first['request_id']}",
        None,
    )
    final = json.loads(final_body)
    assert final["state"] == "partial_failure"
    assert final["accounts"]["succeeded"] == 1
    assert final["accounts"]["failed"] == 1


def test_abandoned_completed_request_survives_generation_history_pruning():
    web_module._sync_requests.clear()
    thread = storage.SyncThread("account@example.com")
    generation = thread.force_sync(deadline=1000.0)
    handle = thread.generation_handle(generation)
    request_id = "request-id"
    web_module._sync_requests[request_id] = {
        "requested_at": 900.0,
        "deadline": 1000.0,
        "targets": [{
            "thread": thread,
            "generation": generation,
            "status_handle": handle,
        }],
        "signature": ((id(thread), generation),),
        "terminal_result": None,
        "terminal_at": None,
    }
    thread._complete_generation(generation, "succeeded", 950.0)

    for _ in range(105):
        later_generation = thread.force_sync()
        thread._begin_generation()
        thread._complete_generation(later_generation, "succeeded", 951.0)
    assert thread.generation_status(generation) is None

    web_module._prune_sync_requests(1001.0)

    result = web_module._sync_requests[request_id]["terminal_result"]
    assert result["state"] == "succeeded"
    assert result["accounts"]["succeeded"] == 1


def test_concurrent_poll_cannot_regress_or_evict_published_terminal_result(monkeypatch):
    web_module._sync_requests.clear()
    thread = MagicMock()
    thread.is_alive.return_value = True
    request_id = "request-id"
    terminal = {
        "request_id": request_id,
        "state": "succeeded",
        "requested_at": 1.0,
        "deadline": 31.0,
        "accounts": {
            "total": 1,
            "pending": 0,
            "running": 0,
            "succeeded": 1,
            "failed": 0,
            "timed_out": 0,
        },
    }
    web_module._sync_requests[request_id] = {
        "requested_at": 1.0,
        "deadline": 31.0,
        "targets": [{
            "thread": thread,
            "generation": 1,
            "status_handle": None,
        }],
        "signature": ((id(thread), 1),),
        "terminal_result": None,
        "terminal_at": None,
    }

    def publish_terminal_during_poll(_generation):
        web_module._sync_requests[request_id]["terminal_result"] = terminal
        web_module._sync_requests[request_id]["terminal_at"] = 2.0
        monkeypatch.setattr(web_module, "_sync_request_retention", 0)
        web_module._prune_sync_requests(3.0)
        return {"state": "pending"}

    thread.generation_status.side_effect = publish_terminal_during_poll

    assert web_module._sync_request_status(request_id) == terminal
    assert request_id in web_module._sync_requests
    assert web_module._sync_request_status(request_id) == terminal


def test_expired_poll_lease_reinserts_terminal_result():
    web_module._sync_requests.clear()
    thread = MagicMock()
    thread.is_alive.return_value = True
    request_id = "expired-lease-request"
    web_module._sync_requests[request_id] = {
        "requested_at": 1.0,
        "deadline": 31.0,
        "targets": [{
            "thread": thread,
            "generation": 1,
            "status_handle": None,
        }],
        "signature": ((id(thread), 1),),
        "terminal_result": None,
        "terminal_at": None,
    }

    def expire_during_poll(_generation):
        web_module._sync_requests.pop(request_id, None)
        return {"state": "succeeded"}

    thread.generation_status.side_effect = expire_during_poll

    result = web_module._sync_request_status(request_id)
    assert result["state"] == "succeeded"
    assert request_id in web_module._sync_requests
    assert web_module._sync_request_status(request_id)["state"] == "succeeded"


def test_dashboard_sync_post_rejects_wrong_csrf_token():
    web = Web.__new__(Web)

    status, headers, body = web.post(
        _post_environ(csrf_token="not-the-token"),
        "",
        "/.web/api/sync",
        None,
    )

    assert status == 403
    assert headers["Content-Type"] == "application/json"
    assert json.loads(body)["error"] == "Invalid dashboard CSRF token"


def test_dashboard_account_login_requires_csrf_before_reading_body(monkeypatch):
    def fail_login(environ):
        raise AssertionError("login body should not be read without CSRF")

    monkeypatch.setattr(web_module, "_handle_account_login", fail_login)
    web = Web.__new__(Web)
    body = json.dumps({"email": "alice@example.com", "password": "secret"}).encode()

    status, _, _ = web.post(_post_environ(body=body), "", "/.web/api/accounts/login", None)

    assert status == 403


def test_dashboard_account_login_rejects_invalid_json():
    web = Web.__new__(Web)

    status, headers, response_body = web.post(
        _post_environ(body=b"{", csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/login",
        None,
    )

    assert status == 400
    assert headers["Content-Type"] == "application/json"
    assert json.loads(response_body)["error"] == "Invalid JSON"


def test_dashboard_cannot_reset_dav_password(tmp_path, monkeypatch):
    # Any loopback caller can reach the dashboard, so reset is CLI-only.
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server.test")
    creds.set_dav_password("alice@example.com", "salt", "verifier")
    creds.save()
    before = Credentials().content["users"]["alice@example.com"]
    web = Web.__new__(Web)
    body = json.dumps({"username": "alice@example.com"}).encode()

    status, _, response = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/dav-password",
        None,
    )

    assert (status, response) == (404, b"Not found")
    assert Credentials().content["users"]["alice@example.com"] == before


@pytest.mark.parametrize("payload", [{"email": "", "password": "secret"}, {"email": "alice@example.com"}])
def test_dashboard_account_login_requires_email_and_password(payload):
    web = Web.__new__(Web)
    body = json.dumps(payload).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/login",
        None,
    )

    assert status == 400
    assert headers["Content-Type"] == "application/json"
    assert json.loads(response_body)["error"] == "Email and password are required"


def test_dashboard_account_login_returns_user_safe_auth_error(monkeypatch):
    def fail_auth(email, password, server_url=None):
        raise AuthenticationError("Invalid email or password.")

    monkeypatch.setattr(auth_browser, "authenticate_and_store_account", fail_auth)
    web = Web.__new__(Web)
    body = json.dumps({"email": "alice@example.com", "password": "wrong"}).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/login",
        None,
    )

    assert status == 401
    assert headers["Content-Type"] == "application/json"
    assert json.loads(response_body)["error"] == "Invalid email or password."


def test_dashboard_account_login_authenticates_and_refreshes_sync(monkeypatch):
    auth_calls = []
    refresh_calls = []

    def fake_auth(email, password, server_url=None):
        auth_calls.append((email, password, server_url))
        return AuthenticatedAccount("bob@example.com", "https://server.test", "generated-dav-password")

    monkeypatch.setattr(auth_browser, "authenticate_and_store_account", fake_auth)
    monkeypatch.setattr(storage, "refresh_sync_thread", refresh_calls.append)
    web = Web.__new__(Web)
    body = json.dumps({
        "email": " bob@example.com ",
        "password": "secret",
        "serverUrl": "https://server.test",
    }).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/login",
        None,
    )

    payload = json.loads(response_body)
    assert status == 200
    assert headers["Content-Type"] == "application/json"
    assert headers["Cache-Control"] == "no-store"
    assert payload["ok"] is True
    assert payload["username"] == "bob@example.com"
    assert payload["serverUrl"] == "https://server.test"
    assert payload["syncStarted"] is True
    assert payload["davPassword"] == "generated-dav-password"
    assert "secret" not in response_body.decode()
    assert auth_calls == [("bob@example.com", "secret", "https://server.test")]
    assert refresh_calls == ["bob@example.com"]


def test_dashboard_account_login_reports_sync_refresh_failure_after_auth(monkeypatch):
    def fake_auth(email, password, server_url=None):
        return AuthenticatedAccount(username="bob@example.com", server_url="https://server.test")

    def fail_refresh(username):
        raise RuntimeError("thread failed")

    monkeypatch.setattr(auth_browser, "authenticate_and_store_account", fake_auth)
    monkeypatch.setattr(storage, "refresh_sync_thread", fail_refresh)
    web = Web.__new__(Web)
    body = json.dumps({"email": "bob@example.com", "password": "secret"}).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/login",
        None,
    )

    payload = json.loads(response_body)
    assert status == 200
    assert headers["Content-Type"] == "application/json"
    assert payload["ok"] is True
    assert payload["username"] == "bob@example.com"
    assert payload["syncStarted"] is False
    assert "sync could not start automatically" in payload["message"]
    assert "password" not in payload


@pytest.mark.parametrize(
    ("path", "helper_name"),
    [
        ("/.web/api/accounts/logout", "logout_account"),
        ("/.web/api/accounts/remove", "remove_account"),
    ],
)
def test_dashboard_account_mutation_requires_csrf_before_calling_helpers(monkeypatch, path, helper_name):
    def fail_helper(username):
        raise AssertionError("account helper should not run without CSRF")

    monkeypatch.setattr(accounts, helper_name, fail_helper)
    web = Web.__new__(Web)
    body = json.dumps({"username": "alice@example.com"}).encode()

    status, headers, response_body = web.post(_post_environ(body=body), "", path, None)

    assert status == 403
    assert headers["Content-Type"] == "application/json"
    assert json.loads(response_body)["error"] == "Invalid dashboard CSRF token"


@pytest.mark.parametrize(
    "path",
    ["/.web/api/accounts/logout", "/.web/api/accounts/remove"],
)
def test_dashboard_account_mutation_rejects_invalid_json(path):
    web = Web.__new__(Web)

    status, headers, body = web.post(
        _post_environ(body=b"{", csrf_token=_dashboard_csrf_token),
        "",
        path,
        None,
    )

    assert status == 400
    assert headers["Content-Type"] == "application/json"
    assert json.loads(body)["error"] == "Invalid JSON"


@pytest.mark.parametrize(
    "path",
    ["/.web/api/accounts/logout", "/.web/api/accounts/remove"],
)
def test_dashboard_account_mutation_requires_username(path):
    web = Web.__new__(Web)
    body = json.dumps({"username": "  "}).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        path,
        None,
    )

    assert status == 400
    assert headers["Content-Type"] == "application/json"
    assert json.loads(response_body)["error"] == "Account username is required"


def test_dashboard_account_logout_calls_account_helper(monkeypatch):
    calls = []

    def fake_logout(username):
        calls.append(username)
        return AccountOperationResult(username=username, existed=True, sync_stopped=True)

    monkeypatch.setattr(accounts, "logout_account", fake_logout)
    web = Web.__new__(Web)
    body = json.dumps({"username": "alice@example.com"}).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/logout",
        None,
    )

    payload = json.loads(response_body)
    assert status == 200
    assert headers["Content-Type"] == "application/json"
    assert calls == ["alice@example.com"]
    assert payload["ok"] is True
    assert payload["existed"] is True
    assert payload["syncStopped"] is True
    assert "Local bridge cache was kept" in payload["message"]


def test_dashboard_account_remove_calls_account_helper(monkeypatch):
    calls = []

    def fake_remove(username):
        calls.append(username)
        return AccountOperationResult(
            username=username,
            existed=True,
            sync_stopped=True,
            cache_cleared=True,
        )

    monkeypatch.setattr(accounts, "remove_account", fake_remove)
    web = Web.__new__(Web)
    body = json.dumps({"username": "alice@example.com"}).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/accounts/remove",
        None,
    )

    payload = json.loads(response_body)
    assert status == 200
    assert headers["Content-Type"] == "application/json"
    assert calls == ["alice@example.com"]
    assert payload["ok"] is True
    assert payload["existed"] is True
    assert payload["cacheCleared"] is True
    assert "Local bridge cache for this account was deleted" in payload["message"]


@pytest.mark.parametrize(
    ("path", "helper_name"),
    [
        ("/.web/api/accounts/logout", "logout_account"),
        ("/.web/api/accounts/remove", "remove_account"),
    ],
)
def test_dashboard_account_mutation_unknown_account_is_noop(monkeypatch, path, helper_name):
    def fake_helper(username):
        return AccountOperationResult(username=username, existed=False)

    monkeypatch.setattr(accounts, helper_name, fake_helper)
    web = Web.__new__(Web)
    body = json.dumps({"username": "ghost@example.com"}).encode()

    status, _, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        path,
        None,
    )

    payload = json.loads(response_body)
    assert status == 200
    assert payload["ok"] is True
    assert payload["existed"] is False
    assert "nothing changed" in payload["message"]


@pytest.mark.parametrize("enabled", [True, False])
def test_dashboard_lock_setting_saves_reloads_and_renders(tmp_path, monkeypatch, enabled):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    settings_file.write_text(json.dumps({"syncInterval": 900}), encoding="utf-8")
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", not enabled)
    body = json.dumps({"e2eeLockPrefix": enabled}).encode()
    web = Web.__new__(Web)

    status, _, response = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token), "", "/.web/api/settings", None,
    )

    assert status == 200
    assert json.loads(response)["e2eeLockPrefix"] is enabled
    assert config.E2EE_LOCK_PREFIX is enabled
    assert json.loads(settings_file.read_text(encoding="utf-8")) == {
        "syncInterval": 900, "e2eeLockPrefix": enabled,
    }
    config.E2EE_LOCK_PREFIX = not enabled
    config.load_settings()
    assert config.E2EE_LOCK_PREFIX is enabled
    status, _, response = web.get(_get_environ(), "", "/.web/api/settings", None)
    assert status == 200
    assert json.loads(response)["e2eeLockPrefix"] is enabled
    html = _render_dashboard()
    checked = " checked" if enabled else ""
    assert f'id="e2eeLockPrefix" onchange="updateE2eeLockPrefix(this)"{checked}>' in html
    assert "Apps update as items change or after a re-sync." in html


@pytest.mark.parametrize("bad_value", ["false", 0, None])
def test_dashboard_lock_setting_rejects_invalid_values_before_any_write(tmp_path, monkeypatch, bad_value):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", True)
    body = json.dumps({"e2eeLockPrefix": bad_value, "syncInterval": 60}).encode()
    status, _, _ = Web.__new__(Web).post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token), "", "/.web/api/settings", None,
    )
    assert status == 400
    assert not settings_file.exists()
    assert config.SYNC_INTERVAL == 900
    assert config.E2EE_LOCK_PREFIX is True


def test_dashboard_lock_setting_requires_csrf(tmp_path, monkeypatch):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", True)
    status, _, _ = Web.__new__(Web).post(
        _post_environ(body=b'{"e2eeLockPrefix":false}'), "", "/.web/api/settings", None,
    )
    assert status == 403
    assert not settings_file.exists()
    assert config.E2EE_LOCK_PREFIX is True


def test_dashboard_external_sharing_setting_defaults_off_and_saves(tmp_path, monkeypatch):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    original = {"network": {"listenPort": 45123}}
    settings_file.write_text(json.dumps(original), encoding="utf-8")
    key = config.OUTBOUND_SHARING_SETTING
    web = Web.__new__(Web)
    route = "/.web/api/settings"

    def post(body, csrf=None):
        return web.post(_post_environ(body=json.dumps(body).encode(), csrf_token=csrf), "", route, None)

    status, _, response = web.get(_get_environ(), "", route, None)
    assert status == 200 and json.loads(response)[key] is False
    assert json.loads(response)["outboundSharingStatus"] == {"shareCount": 0, "lastSuccessfulUpdateAt": None}
    assert post({key: True})[0] == 403
    assert post({key: "true"}, _dashboard_csrf_token)[0] == 400
    assert json.loads(settings_file.read_text(encoding="utf-8")) == original

    for wanted in (True, False):
        status, _, response = post({key: wanted}, _dashboard_csrf_token)
        assert status == 200 and json.loads(response)[key] is wanted
        assert json.loads(settings_file.read_text(encoding="utf-8")) == {**original, key: wanted}
        assert config.outbound_sharing_enabled() is wanted


@pytest.mark.parametrize("enabled", [False, True])
def test_dashboard_external_sharing_card_renders_the_saved_setting(tmp_path, monkeypatch, enabled):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    if enabled:
        settings_file.write_text(json.dumps({config.OUTBOUND_SHARING_SETTING: True}), encoding="utf-8")
    html = _render_dashboard()
    checked = " checked" if enabled else ""
    assert (
        f'<input type="checkbox" id="outboundSharingEnabled" onchange="updateOutboundSharing(this)"{checked}>'
        " Keep my shares up to date from this computer</label>"
    ) in html
    assert ">Experimental</h3>" in html
    assert ">External sharing</h4>" in html
    assert (
        "While the Bridge runs, it publishes the collections you've shared and saves changes from apps and"
        " agents, so no browser tab needs to stay open. It only affects collections you've already shared in"
        " the web app."
    ) in html
    assert '<div id="outboundSharingStatus" role="status"' in html


def _run_sharing_card_js(harness):
    html = _render_dashboard()
    functions = "\n".join(_extract_js_function(html, name) for name in (
        "handleJsonResponse", "outboundSharingStatusText", "showOutboundSharingStatus", "updateOutboundSharing",
    ))
    prelude = r"""
const assert = require('node:assert/strict');
var outboundSharingReads = 0;
const elements = {
    outboundSharingEnabled: {checked: true, disabled: false},
    outboundSharingSaveStatus: {textContent: '', style: {}},
    outboundSharingStatus: {textContent: ''},
};
global.document = {getElementById: (id) => elements[id]};
global.window = {SILENTSUITE_DASHBOARD_CSRF: 'csrf-test'};
const status = (enabled, shareCount, lastSuccessfulUpdateAt) => ({
    outboundSharingEnabled: enabled, outboundSharingStatus: {shareCount, lastSuccessfulUpdateAt},
});
const reply = (ok, body) => ({ok, status: ok ? 200 : 500, json: async () => body});
"""
    result = subprocess.run(
        [NODE, "-e", functions + prelude + harness], capture_output=True, text=True, timeout=30, env={"TZ": "UTC"},
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_dashboard_external_sharing_status_text(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    _run_sharing_card_js(r"""
assert.equal(outboundSharingStatusText(status(false, 0, null)), '');
assert.equal(outboundSharingStatusText(status(true, 0, null)), 'Publishing 0 shares');
assert.equal(outboundSharingStatusText(status(true, 1, '2026-12-12T08:05:00+00:00')),
    'Publishing 1 share \u00b7 last update 08:05');
assert.equal(outboundSharingStatusText(status(true, 3, '2026-12-12T17:42:09+00:00')),
    'Publishing 3 shares \u00b7 last update 17:42');
""")


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_dashboard_external_sharing_status_refreshes_while_on(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    timer = _extract_js_function(_render_dashboard(), "pollDashboard")
    _run_sharing_card_js("var outboundSharingTicks = 0;\n" + timer + r"""
let progress = 0;
global.pollProgress = () => { progress += 1; };
const counts = [1];
let reads = 0;
global.fetch = async (url) => {
    assert.equal(url, '/.web/api/settings');
    reads += 1;
    return reply(true, status(true, counts[0], '2026-12-12T09:30:00+00:00'));
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
(async () => {
    // The publisher started after the page loaded with "Publishing 0 shares".
    elements.outboundSharingStatus.textContent = 'Publishing 0 shares';
    for (let tick = 0; tick < 4; tick++) pollDashboard();
    await flush();
    assert.equal(reads, 0);
    pollDashboard();
    await flush();
    assert.equal(progress, 5);
    assert.equal(reads, 1);
    assert.equal(elements.outboundSharingStatus.textContent, 'Publishing 1 share \u00b7 last update 09:30');
    // Nothing is read while the setting is off.
    elements.outboundSharingEnabled.checked = false;
    for (let tick = 0; tick < 10; tick++) pollDashboard();
    await flush();
    assert.equal(reads, 1);
})().catch(error => { console.error(error); process.exitCode = 1; });
""")


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_dashboard_external_sharing_ignores_a_status_read_older_than_a_save(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    timer = _extract_js_function(_render_dashboard(), "pollDashboard")
    _run_sharing_card_js("var outboundSharingTicks = 0;\n" + timer + r"""
global.pollProgress = () => {};
const flush = () => new Promise((resolve) => setImmediate(resolve));
let release;
let enabled = true;
global.fetch = (url, options) => {
    if (options) {
        enabled = JSON.parse(options.body).outboundSharingEnabled;
        return Promise.resolve(reply(true, {ok: true, outboundSharingEnabled: enabled}));
    }
    const answer = reply(true, status(enabled, 2, '2026-12-12T09:30:00+00:00'));
    // Hold the first (timer) read until after the save below.
    if (!release) return new Promise((resolve) => { release = () => resolve(answer); });
    return Promise.resolve(answer);
};
(async () => {
    const box = elements.outboundSharingEnabled;
    for (let tick = 0; tick < 5; tick++) pollDashboard();
    assert.ok(release);
    box.checked = false;
    await updateOutboundSharing(box);
    assert.equal(elements.outboundSharingStatus.textContent, '');
    release();
    await flush();
    assert.equal(box.checked, false);
    assert.equal(elements.outboundSharingSaveStatus.textContent, 'Saved');
    assert.equal(elements.outboundSharingStatus.textContent, '');
})().catch(error => { console.error(error); process.exitCode = 1; });
""")


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_dashboard_external_sharing_follows_a_change_from_another_dashboard(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    focus = _extract_js_function(_render_dashboard(), "readOutboundSharingOnFocus")
    _run_sharing_card_js(focus + r"""
let saved = true;
let reads = 0;
global.fetch = async (url, options) => {
    assert.equal(url, '/.web/api/settings');
    assert.equal(options, undefined);
    reads += 1;
    return reply(true, status(saved, 1, null));
};
(async () => {
    const box = elements.outboundSharingEnabled;
    // This page shows the setting off; another page turned it on.
    box.checked = false;
    readOutboundSharingOnFocus();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 1);
    assert.equal(box.checked, true);
    assert.equal(elements.outboundSharingStatus.textContent, 'Publishing 1 share');
    // Turned off elsewhere: the next read unchecks this page too.
    saved = false;
    await showOutboundSharingStatus();
    assert.equal(box.checked, false);
    assert.equal(elements.outboundSharingStatus.textContent, '');
    // A page that is saving keeps the user's choice until the save answers.
    box.disabled = true;
    box.checked = true;
    readOutboundSharingOnFocus();
    await showOutboundSharingStatus();
    assert.equal(box.checked, true);
    assert.equal(reads, 3);
})().catch(error => { console.error(error); process.exitCode = 1; });
""")


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_dashboard_external_sharing_save_shows_a_later_save_from_another_dashboard(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    _run_sharing_card_js(r"""
(async () => {
    const box = elements.outboundSharingEnabled;
    global.fetch = async (url, options) => {
        // This page turns sharing off; another page turns it on before the read-back.
        if (options) return reply(true, {ok: true, outboundSharingEnabled: false});
        return reply(true, status(true, 1, null));
    };
    box.checked = false;
    await updateOutboundSharing(box);
    assert.equal(box.checked, true);
    assert.equal(box.disabled, false);
    assert.equal(elements.outboundSharingSaveStatus.textContent, 'Saved');
    assert.equal(elements.outboundSharingStatus.textContent, 'Publishing 1 share');
})().catch(error => { console.error(error); process.exitCode = 1; });
""")


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
@pytest.mark.parametrize("post,read_back,checked,message,shown", [
    # Saved and confirmed.
    ("ok", "on", True, "Saved", "Publishing 2 shares \u00b7 last update 09:30"),
    # Written but not confirmed durable (HTTP 500 after the file is visible).
    ("durability", "on", True, "Changed, but not confirmed: not confirmed durable",
     "Publishing 2 shares \u00b7 last update 09:30"),
    # The response was lost after the Bridge saved the change.
    ("lost", "on", True, "Changed, but not confirmed: network down", "Publishing 2 shares \u00b7 last update 09:30"),
    # Refused and unchanged.
    ("locked", "off", False, "Not saved: busy", ""),
    # Neither the save nor the read-back answered.
    ("lost", "unreadable", True, "Not sure if saved: network down. Reload the page to check.", "unchanged"),
])
def test_dashboard_external_sharing_toggle_reconciles_with_read_back(
    tmp_path, monkeypatch, post, read_back, checked, message, shown,
):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    _run_sharing_card_js(f"""
const post = {json.dumps(post)}, readBack = {json.dumps(read_back)};
elements.outboundSharingStatus.textContent = 'unchanged';
(async () => {{
    const box = elements.outboundSharingEnabled;
    const requests = [];
    global.fetch = async (url, options) => {{
        assert.equal(url, '/.web/api/settings');
        requests.push(options ? options.method : 'GET');
        if (!options) {{
            if (readBack === 'unreadable') throw new Error('network down');
            return reply(true, status(readBack === 'on', 2, '2026-12-12T09:30:00+00:00'));
        }}
        assert.equal(options.headers['X-SilentSuite-CSRF'], 'csrf-test');
        assert.deepEqual(JSON.parse(options.body), {{outboundSharingEnabled: true}});
        if (post === 'lost') throw new Error('network down');
        if (post === 'durability') return reply(false, {{error: 'not confirmed durable'}});
        if (post === 'locked') return reply(false, {{error: 'busy'}});
        return reply(true, {{ok: true, outboundSharingEnabled: true}});
    }};
    await updateOutboundSharing(box);
    assert.deepEqual(requests, ['POST', 'GET']);
    assert.equal(box.checked, {json.dumps(checked)});
    assert.equal(box.disabled, false);
    assert.equal(elements.outboundSharingSaveStatus.textContent, {json.dumps(message)});
    assert.equal(elements.outboundSharingStatus.textContent, {json.dumps(shown)});
}})().catch(error => {{ console.error(error); process.exitCode = 1; }});
""")


@pytest.mark.parametrize("error,status_code", [
    ("SettingsDurabilityError", 500), ("SettingsLockError", 503), ("OSError", 500),
])
def test_dashboard_lock_setting_reports_save_failure(tmp_path, monkeypatch, error, status_code):
    _isolated_settings(tmp_path, monkeypatch)
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", True)

    def refuse_save(_settings):
        error_type = OSError if error == "OSError" else getattr(config, error)
        raise error_type("synthetic failure")

    monkeypatch.setattr(config, "save_settings", refuse_save)
    status, _, response = Web.__new__(Web).post(
        _post_environ(body=b'{"e2eeLockPrefix":false}', csrf_token=_dashboard_csrf_token),
        "", "/.web/api/settings", None,
    )
    assert status == status_code
    assert "error" in json.loads(response)
    assert config.E2EE_LOCK_PREFIX is True


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_dashboard_lock_toggle_handles_success_and_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    html = _render_dashboard()
    functions = "\n".join(_extract_js_function(html, name) for name in (
        "handleJsonResponse", "updateE2eeLockPrefix",
    ))
    harness = r"""
const assert = require('node:assert/strict');
const status = {textContent: '', style: {}};
global.document = {getElementById: () => status};
global.window = {SILENTSUITE_DASHBOARD_CSRF: 'csrf-test'};
(async () => {
    for (const ok of [true, false]) {
        const box = {checked: false, disabled: false};
        global.fetch = async (url, options) => {
            assert.equal(url, '/.web/api/settings');
            assert.equal(options.headers['X-SilentSuite-CSRF'], 'csrf-test');
            assert.deepEqual(JSON.parse(options.body), {e2eeLockPrefix: false});
            return {ok, status: ok ? 200 : 500,
                json: async () => ok ? {e2eeLockPrefix: false} : {error: 'write failed'}};
        };
        await updateE2eeLockPrefix(box);
        assert.equal(box.checked, !ok);
        assert.equal(box.disabled, false);
        assert.equal(status.textContent, ok ? 'Saved' : 'Not saved: write failed');
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
    result = subprocess.run([NODE, "-e", functions + harness], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_open_dashboard_reloads_after_sync_attempt_with_refused_session(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    html = _render_dashboard()
    functions = _extract_js_function(html, "pollSyncRequest")
    harness = r"""
const assert = require('node:assert/strict');
const cases = [
    [{state: 'failed', reauth_required: true}, 'Sync failed', 1],
    [{state: 'partial_failure', reauth_required: true}, 'Partially failed', 1],
    [{state: 'failed', reauth_required: false}, 'Sync failed', 0],
    [{state: 'partial_failure'}, 'Partially failed', 0],
    [{state: 'timed_out', reauth_required: false}, 'Timed out', 0],
];
(async () => {
    for (const [data, label, reloads] of cases) {
        let reloaded = 0;
        global.location = {reload: () => { reloaded += 1; }};
        global.document = {
            getElementById: () => ({replaceChildren: (errors, separator, report) => {
                assert.equal(errors.textContent, 'See account sync errors');
                assert.equal(separator, ' \u00b7 ');
                assert.equal(report.textContent, 'Report this problem');
                assert.equal(report.href, '/.web/report');
            }}),
            createElement: () => ({addEventListener: () => {}}),
        };
        global.setTimeout = (fn) => { fn(); };
        global.fetch = async (url) => {
            assert.equal(url, '/.web/api/sync/request-1');
            return {ok: true, json: async () => data};
        };
        const btn = {textContent: '', disabled: true};
        pollSyncRequest('request-1', btn);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(btn.textContent, label);
        assert.equal(btn.disabled, false);
        assert.equal(reloaded, reloads, JSON.stringify(data));
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
    result = subprocess.run([NODE, "-e", functions + harness], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_sync_now_shows_the_bridge_reason_when_sync_cannot_start(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    html = _render_dashboard()
    functions = "\n".join(_extract_js_function(html, name) for name in (
        "syncNowFailed", "triggerSync",
    ))
    harness = r"""
const assert = require('node:assert/strict');
const reason = "Sync isn't running yet. Try again in a moment, or restart the bridge.";
const offline = "Couldn't reach the bridge. Check that it is still running.";
const cases = [
    [async () => ({ok: false, status: 503, json: async () => ({ok: false, error: reason})}), reason],
    [async () => ({ok: false, status: 502, json: async () => { throw new SyntaxError('not json'); }}), offline],
    [async () => { throw new TypeError('Failed to fetch'); }, offline],
];
global.window = {SILENTSUITE_DASHBOARD_CSRF: 'csrf-test'};
(async () => {
    for (const [respond, expected] of cases) {
        const btn = {textContent: 'Sync Now', disabled: false};
        const status = {textContent: 'old message', style: {}};
        global.document = {getElementById: (id) => id === 'syncNowBtn' ? btn : status};
        global.fetch = async (url, options) => {
            assert.equal(url, '/.web/api/sync');
            assert.equal(options.headers['X-SilentSuite-CSRF'], 'csrf-test');
            return respond();
        };
        triggerSync();
        assert.equal(btn.disabled, true);
        assert.equal(status.textContent, '');
        for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(btn.textContent, 'Sync Now');
        assert.equal(btn.disabled, false);
        assert.equal(status.textContent, expected);
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
    result = subprocess.run([NODE, "-e", functions + harness], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr


def test_dashboard_settings_post_requires_csrf_before_writing(tmp_path, monkeypatch):
    settings_file = tmp_path / "settings.json"
    monkeypatch.setattr(config, "SETTINGS_FILE", str(settings_file))
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    web = Web.__new__(Web)
    body = json.dumps({"syncInterval": 60}).encode()

    status, _, _ = web.post(_post_environ(body=body), "", "/.web/api/settings", None)

    assert status == 403
    assert not settings_file.exists()


def test_dashboard_settings_post_rejects_wrong_csrf_before_writing(tmp_path, monkeypatch):
    settings_file = tmp_path / "settings.json"
    monkeypatch.setattr(config, "SETTINGS_FILE", str(settings_file))
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    web = Web.__new__(Web)
    body = json.dumps({"syncInterval": 60}).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token="not-the-token"),
        "",
        "/.web/api/settings",
        None,
    )

    assert status == 403
    assert headers["Content-Type"] == "application/json"
    assert json.loads(response_body)["error"] == "Invalid dashboard CSRF token"
    assert not settings_file.exists()


def test_dashboard_settings_post_accepts_valid_csrf(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "SETTINGS_FILE", str(tmp_path / "settings.json"))
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(config, "SYNC_INTERVAL", config.SYNC_INTERVAL)
    events = []
    monkeypatch.setattr(web_module, "log_sync_event", lambda kind, message: events.append(message))
    web = Web.__new__(Web)
    body = json.dumps({"syncInterval": 60}).encode()

    status, headers, response_body = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/settings",
        None,
    )

    assert status == 200
    assert headers["Content-Type"] == "application/json"
    assert json.loads(response_body) == {"ok": True, "syncInterval": 60}
    # Logged in the dashboard's wording, not raw seconds.
    assert events == ["Sync interval changed to 1 min"]


@pytest.mark.parametrize(
    ("seconds", "logged"),
    [(60, "1 min"), (900, "15 min"), (3600, "1 hr"), (90, "90 s"), (5400, "90 min"), (45, "45 s")],
)
def test_dashboard_settings_logs_the_exact_interval(tmp_path, monkeypatch, seconds, logged):
    monkeypatch.setattr(config, "SETTINGS_FILE", str(tmp_path / "settings.json"))
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(config, "SYNC_INTERVAL", config.SYNC_INTERVAL)
    events = []
    monkeypatch.setattr(web_module, "log_sync_event", lambda kind, message: events.append(message))
    web = Web.__new__(Web)

    status, _headers, _body = web.post(
        _post_environ(body=json.dumps({"syncInterval": seconds}).encode(), csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/settings",
        None,
    )

    assert status == 200
    assert events == [f"Sync interval changed to {logged}"]


# --- Settings failures must never look like success (#658) ------------------


def _isolated_settings(tmp_path, monkeypatch, current_interval=900):
    settings_file = tmp_path / "settings.json"
    monkeypatch.setattr(config, "SETTINGS_FILE", str(settings_file))
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(config, "SYNC_INTERVAL", current_interval)
    return settings_file


def _post_interval(seconds):
    body = json.dumps({"syncInterval": seconds}).encode()
    return Web.__new__(Web).post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token),
        "",
        "/.web/api/settings",
        None,
    )


def test_dashboard_settings_post_reports_unconfirmed_durability_as_failure(tmp_path, monkeypatch):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    settings_file.write_text(json.dumps({"network": {"listenPort": 45123}}), encoding="utf-8")

    def refuse_directory_sync(directory):
        raise OSError("EIO")

    monkeypatch.setattr(config, "_fsync_directory", refuse_directory_sync)

    status, headers, response_body = _post_interval(60)

    assert status == 500
    assert headers["Content-Type"] == "application/json"
    error = json.loads(response_body)["error"]
    assert "not confirmed durable" in error
    assert "retry" in error
    # The replace completed (content visible, profile intact) but the running
    # interval was not switched on an unconfirmed write.
    assert json.loads(settings_file.read_text(encoding="utf-8")) == {
        "network": {"listenPort": 45123},
        "syncInterval": 60,
    }
    assert config.SYNC_INTERVAL == 900


def test_dashboard_settings_post_reports_write_failure_and_keeps_interval(tmp_path, monkeypatch):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    settings_file.write_text(json.dumps({"network": {"listenPort": 45123}}), encoding="utf-8")
    original = settings_file.read_text(encoding="utf-8")

    def refuse_replace(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(config.os, "replace", refuse_replace)

    status, _, response_body = _post_interval(60)

    assert status == 500
    assert "was not changed" in json.loads(response_body)["error"]
    assert settings_file.read_text(encoding="utf-8") == original
    assert config.SYNC_INTERVAL == 900


def test_dashboard_settings_post_waits_for_a_concurrent_install_and_keeps_its_profile(tmp_path, monkeypatch):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    settings_file.write_text(json.dumps({"syncInterval": 900}), encoding="utf-8")
    outcome = {}

    def post():
        try:
            outcome["response"] = _post_interval(60)
        except BaseException as exc:  # reported by the main thread
            outcome["error"] = exc

    # --install-autostart in another process has read settings.json and holds
    # the lock; the dashboard's write must wait for it rather than interleave.
    with hold_settings_lock(tmp_path, {"network": {"listenPort": 45123}}) as installer:
        assert installer.snapshot == {"syncInterval": 900}

        request = threading.Thread(target=post)
        request.start()
        request.join(timeout=1.0)

        assert request.is_alive(), outcome
        assert json.loads(settings_file.read_text(encoding="utf-8")) == {"syncInterval": 900}
        assert config.SYNC_INTERVAL == 900

        assert installer.written == {"syncInterval": 900, "network": {"listenPort": 45123}}

    request.join(timeout=config.SETTINGS_LOCK_TIMEOUT + 5)
    assert not request.is_alive()
    assert "error" not in outcome, outcome
    status, _, response_body = outcome["response"]
    assert status == 200
    assert json.loads(response_body) == {"ok": True, "syncInterval": 60}
    assert config.SYNC_INTERVAL == 60
    # The dashboard merged over the completed install: the profile survived.
    assert json.loads(settings_file.read_text(encoding="utf-8")) == {
        "syncInterval": 60,
        "network": {"listenPort": 45123},
    }


def test_dashboard_settings_post_reports_lock_contention_without_changing_interval(tmp_path, monkeypatch):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    settings_file.write_text(json.dumps({"syncInterval": 900}), encoding="utf-8")
    original = settings_file.read_text(encoding="utf-8")
    monkeypatch.setattr(config, "SETTINGS_LOCK_TIMEOUT", 0.2)

    with hold_settings_lock(tmp_path, {"network": {"listenPort": 45123}}) as installer:
        status, headers, response_body = _post_interval(60)

        assert status == 503
        assert headers["Content-Type"] == "application/json"
        error = json.loads(response_body)["error"]
        assert "Another bridge process is updating settings.json" in error
        assert "was not changed" in error
        assert settings_file.read_text(encoding="utf-8") == original
        assert config.SYNC_INTERVAL == 900

        assert installer.written == {"syncInterval": 900, "network": {"listenPort": 45123}}

    assert json.loads(settings_file.read_text(encoding="utf-8")) == {
        "syncInterval": 900,
        "network": {"listenPort": 45123},
    }


def _extract_js_function(html, name):
    """Return the source of top-level ``function name(...) {...}`` from the dashboard script."""
    start = html.index(f"function {name}(")
    depth = 0
    for index in range(html.index("{", start), len(html)):
        if html[index] == "{":
            depth += 1
        elif html[index] == "}":
            depth -= 1
            if depth == 0:
                return html[start:index + 1]
    raise AssertionError(f"unterminated function {name}")


def _rendered_scripts(html):
    """Every complete <script> block of the rendered dashboard, in document order."""
    scripts = []
    position = 0
    while True:
        start = html.find("<script>", position)
        if start == -1:
            return scripts
        end = html.index("</script>", start)
        scripts.append(html[start + len("<script>"):end])
        position = end


def test_rendered_dashboard_scripts_keep_javascript_escapes_through_the_python_template(tmp_path, monkeypatch):
    """The template is a Python string: a lone backslash escape is consumed by
    Python and reaches the browser unescaped, which breaks the whole script
    block (and with it every handler in it, including the interval save)."""
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))

    html = _render_dashboard()
    scripts = _rendered_scripts(html)

    assert len(scripts) == 3
    remove_prompt = [s for s in scripts if "function removeAccount(" in s][0]
    assert "that account\\'s local decrypted bridge cache" in remove_prompt
    assert "that account's local" not in remove_prompt


@pytest.mark.skipif(NODE is None, reason="node is required to parse the rendered dashboard scripts")
def test_rendered_dashboard_scripts_parse_completely(tmp_path, monkeypatch):
    """Parse each complete rendered <script> block with node, not extracted functions."""
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, username: f"fingerprint for {username}")
    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.save()

    html = _render_dashboard()
    scripts = _rendered_scripts(html)
    assert len(scripts) == 3

    for index, script in enumerate(scripts):
        path = tmp_path / f"dashboard-script-{index}.js"
        path.write_text(script, encoding="utf-8")
        check = subprocess.run([NODE, "--check", str(path)], capture_output=True, text=True, timeout=60)
        assert check.returncode == 0, f"script block {index} does not parse:\n{check.stderr}"


def _interval_script(html):
    """The dashboard's interval-save code: its script-level state plus the two functions it uses."""
    state_start = html.index("var intervalSave = {")
    state = html[state_start:html.index("};", state_start) + 2]
    functions = (_extract_js_function(html, name) for name in ("handleJsonResponse", "updateInterval"))
    return "\n".join([state, *functions])


def test_dashboard_interval_script_checks_the_http_status_before_reporting_saved(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))

    html = _render_dashboard()
    source = _extract_js_function(html, "updateInterval")

    assert ".then(handleJsonResponse)" in source
    assert "return r.json()" not in source
    assert "'Saved'" in source.split(".then(handleJsonResponse)", 1)[1]
    assert "sel.setAttribute('data-saved', sel.value)" in html
    # Serialized saves: in-flight guard, disabled selector, cancelled clear timer.
    assert "if (intervalSave.pending)" in source
    assert "select.disabled = true;" in source
    assert "clearTimeout(intervalSave.clearTimer)" in source


DURABILITY_ERROR = "settings.json was replaced but not confirmed durable; retry to confirm the sync interval"
WRITE_ERROR = "Could not write settings.json; the sync interval was not changed"
LOCK_ERROR = "Another bridge process is updating settings.json; the sync interval was not changed, retry shortly"

UPDATE_INTERVAL_SCENARIOS = [
    {"id": "ok", "status": 200, "body": {"ok": True, "syncInterval": 300}},
    {"id": "durability-unconfirmed", "status": 500, "body": {"error": DURABILITY_ERROR}},
    {"id": "write-failed", "status": 500, "body": {"error": WRITE_ERROR}},
    {"id": "lock-held", "status": 503, "body": {"error": LOCK_ERROR}},
    {"id": "csrf-rejected", "status": 403, "body": {"error": "Invalid dashboard CSRF token"}},
    {"id": "non-json-error-page", "status": 502, "body": None},
    {"id": "transport-failure", "status": 0, "body": None, "transportError": True},
]

# Runs the extracted dashboard functions in a bare V8 context with a fake
# document/fetch: the same code path a browser executes, minus the DOM.
UPDATE_INTERVAL_HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const source = fs.readFileSync(process.argv[2], 'utf8');
const scenarios = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));

function element(value) {
    const attributes = {};
    return {
        value: value,
        textContent: '',
        style: {},
        getAttribute: function(name) {
            return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
        },
        setAttribute: function(name, v) { attributes[name] = String(v); }
    };
}

function response(spec) {
    if (spec.transportError) return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve({
        ok: spec.status >= 200 && spec.status < 300,
        status: spec.status,
        json: function() {
            if (spec.body === null) return Promise.reject(new SyntaxError('Unexpected token < in JSON'));
            return Promise.resolve(spec.body);
        }
    });
}

async function flush() {
    for (let i = 0; i < 20; i++) await new Promise(function(r) { setImmediate(r); });
}

// Page state shared by both modes: fake select/status elements, a fetch that
// either answers immediately (single-request mode) or hands out deferreds the
// scenario settles explicitly (step mode), and timers that are only fired on
// request so stale-timer cancellation is observable.
function page(scenario) {
    const select = element('300');
    select.disabled = false;
    select.setAttribute('data-saved', '900');
    const status = element('');
    // The status card's "Sync interval" value, rendered for the saved 900.
    const card = element('');
    card.textContent = '15 min';
    const requests = [];
    const deferreds = [];
    const timers = [];
    const sandbox = {
        window: { SILENTSUITE_DASHBOARD_CSRF: 'csrf-token' },
        document: {
            getElementById: function(id) {
                if (id === 'syncInterval') return select;
                if (id === 'syncIntervalStatus') return status;
                if (id === 'syncIntervalValue') return card;
                return null;
            }
        },
        fetch: function(url, init) {
            requests.push({ url: url, method: init.method, csrf: init.headers['X-SilentSuite-CSRF'], body: init.body });
            if (!scenario.steps) return response(scenario);
            let settle;
            const promise = new Promise(function(resolve) { settle = resolve; });
            deferreds.push(function(spec) { settle(response(spec)); });
            return promise;
        },
        setTimeout: function(fn, delay) {
            timers.push({ fn: fn, delay: delay, cleared: false, fired: false });
            return timers.length - 1;
        },
        clearTimeout: function(id) { if (timers[id]) timers[id].cleared = true; }
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(source, context);
    return { select: select, status: status, card: card, requests: requests, deferreds: deferreds, timers: timers, context: context };
}

function snapshot(p) {
    return {
        status: p.status.textContent,
        color: p.status.style.color,
        selected: p.select.value,
        saved: p.select.getAttribute('data-saved'),
        disabled: p.select.disabled,
        card: p.card.textContent,
        requests: p.requests.map(function(r) { return r.body; }),
        timers: p.timers.map(function(t) { return { delay: t.delay, cleared: t.cleared, fired: t.fired }; })
    };
}

async function run(scenario) {
    const p = page(scenario);
    let result = vm.runInContext('updateInterval()', p.context);
    try { await result; } catch (e) {}
    await flush();
    const state = snapshot(p);
    return {
        id: scenario.id,
        status: state.status,
        color: state.color,
        selected: state.selected,
        saved: state.saved,
        disabled: state.disabled,
        card: state.card,
        requests: p.requests,
        timers: p.timers.map(function(t) { return t.delay; })
    };
}

// Step mode: each step sets the dropdown and calls updateInterval(), settles a
// pending request out of order, fires live timers, or records a snapshot.
async function runSteps(scenario) {
    const p = page(scenario);
    const calls = [];
    const snapshots = {};
    for (const step of scenario.steps) {
        if (step.set !== undefined) {
            p.select.value = step.set;
            const promise = vm.runInContext('updateInterval()', p.context);
            calls.push({ sameAsFirst: calls.length > 0 && promise === calls[0].promise, promise: promise });
        } else if (step.settle !== undefined) {
            if (!p.deferreds[step.settle]) throw new Error('no request #' + step.settle + ' to settle in ' + scenario.id);
            p.deferreds[step.settle](step);
        } else if (step.fireTimers) {
            for (const t of p.timers) { if (!t.cleared && !t.fired) { t.fired = true; t.fn(); } }
        } else if (step.snapshot) {
            snapshots[step.snapshot] = snapshot(p);
        }
        await flush();
    }
    for (const call of calls) { try { await call.promise; } catch (e) {} }
    await flush();
    snapshots.final = snapshot(p);
    return { id: scenario.id, snapshots: snapshots, calls: calls.map(function(c) { return { sameAsFirst: c.sameAsFirst }; }) };
}

(async function() {
    const results = [];
    for (const scenario of scenarios) results.push(scenario.steps ? await runSteps(scenario) : await run(scenario));
    process.stdout.write(JSON.stringify(results));
})().catch(function(err) { console.error(err && err.stack || err); process.exit(1); });
"""


@pytest.mark.skipif(NODE is None, reason="node is required to execute the dashboard script")
def test_dashboard_update_interval_never_shows_saved_on_http_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    html = _render_dashboard()
    script = tmp_path / "dashboard-interval.js"
    script.write_text(_interval_script(html), encoding="utf-8")
    scenarios = tmp_path / "scenarios.json"
    scenarios.write_text(json.dumps(UPDATE_INTERVAL_SCENARIOS), encoding="utf-8")
    harness = tmp_path / "harness.js"
    harness.write_text(UPDATE_INTERVAL_HARNESS, encoding="utf-8")

    run = subprocess.run(
        [NODE, str(harness), str(script), str(scenarios)],
        capture_output=True,
        text=True,
        timeout=120,
    )

    assert run.returncode == 0, run.stderr
    results = {result["id"]: result for result in json.loads(run.stdout)}
    assert set(results) == {scenario["id"] for scenario in UPDATE_INTERVAL_SCENARIOS}

    ok = results["ok"]
    assert ok["status"] == "Saved"
    assert ok["selected"] == "300"
    assert ok["saved"] == "300"
    assert ok["disabled"] is False
    assert ok["card"] == "5 min"
    assert ok["timers"] == [2000]
    assert ok["requests"] == [
        {"url": "/.web/api/settings", "method": "POST", "csrf": "csrf-token", "body": '{"syncInterval":300}'}
    ]

    for scenario in UPDATE_INTERVAL_SCENARIOS:
        if scenario["id"] == "ok":
            continue
        failed = results[scenario["id"]]
        assert failed["status"] != "Saved", scenario["id"]
        assert failed["status"].startswith("Not saved: "), scenario["id"]
        assert failed["color"] == "#ff8a8a", scenario["id"]
        # The dropdown goes back to the last confirmed value and the error stays visible.
        assert failed["selected"] == "900", scenario["id"]
        assert failed["saved"] == "900", scenario["id"]
        assert failed["disabled"] is False, scenario["id"]
        assert failed["card"] == "15 min", scenario["id"]
        assert failed["timers"] == [], scenario["id"]
        assert len(failed["requests"]) == 1, scenario["id"]
        if scenario["body"] and "error" in scenario["body"]:
            assert failed["status"] == "Not saved: " + scenario["body"]["error"], scenario["id"]
    assert results["transport-failure"]["status"] == "Not saved: Failed to fetch"


# Overlapping programmatic saves. Each step either changes the dropdown and
# calls updateInterval(), settles a specific outstanding request (any order),
# fires the timers still alive, or records a snapshot of the page state.
OVERLAP_SCENARIOS = [
    {
        # The review case: 300 then 60 while 300 is in flight; the newer save
        # fails after the older one succeeded. The dropdown must end on the
        # acknowledged 300, the error must stay visible, and no stale
        # "Saved" clear timer may wipe it.
        "id": "later-failure-after-earlier-success",
        "steps": [
            {"set": "300"},
            {"snapshot": "first-sent"},
            {"set": "60"},
            {"snapshot": "second-queued"},
            {"settle": 0, "status": 200, "body": {"ok": True, "syncInterval": 300}},
            {"snapshot": "first-acknowledged"},
            {"settle": 1, "status": 500, "body": {"error": WRITE_ERROR}},
            {"snapshot": "second-failed"},
            {"fireTimers": True},
        ],
    },
    {
        "id": "both-succeed-in-order",
        "steps": [
            {"set": "300"},
            {"set": "60"},
            {"settle": 0, "status": 200, "body": {"ok": True, "syncInterval": 300}},
            {"snapshot": "first-acknowledged"},
            {"settle": 1, "status": 200, "body": {"ok": True, "syncInterval": 60}},
            {"snapshot": "second-acknowledged"},
            {"fireTimers": True},
        ],
    },
    {
        "id": "acknowledged-value-wins",
        "steps": [
            {"set": "300"},
            {"settle": 0, "status": 200, "body": {"ok": True, "syncInterval": 60}},
        ],
    },
    {
        "id": "repeat-of-acknowledged-value-is-not-resent",
        "steps": [
            {"set": "300"},
            {"set": "300"},
            {"settle": 0, "status": 200, "body": {"ok": True, "syncInterval": 300}},
        ],
    },
]


@pytest.mark.skipif(NODE is None, reason="node is required to execute the dashboard script")
def test_dashboard_update_interval_serializes_overlapping_saves_and_cancels_stale_timers(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    html = _render_dashboard()
    script = tmp_path / "dashboard-interval.js"
    script.write_text(_interval_script(html), encoding="utf-8")
    scenarios = tmp_path / "scenarios.json"
    scenarios.write_text(json.dumps(OVERLAP_SCENARIOS), encoding="utf-8")
    harness = tmp_path / "harness.js"
    harness.write_text(UPDATE_INTERVAL_HARNESS, encoding="utf-8")

    run = subprocess.run(
        [NODE, str(harness), str(script), str(scenarios)],
        capture_output=True,
        text=True,
        timeout=120,
    )

    assert run.returncode == 0, run.stderr
    results = {result["id"]: result for result in json.loads(run.stdout)}
    assert set(results) == {scenario["id"] for scenario in OVERLAP_SCENARIOS}

    review_case = results["later-failure-after-earlier-success"]
    snaps = review_case["snapshots"]
    first_sent = snaps["first-sent"]
    assert first_sent["requests"] == ['{"syncInterval":300}']
    assert first_sent["disabled"] is True
    assert first_sent["status"] == "Saving..."
    # The second call while one is in flight sends nothing and shares the pending promise.
    queued = snaps["second-queued"]
    assert queued["requests"] == ['{"syncInterval":300}']
    assert queued["disabled"] is True
    assert review_case["calls"][1]["sameAsFirst"] is True
    # Once 300 is acknowledged the queued 60 goes out immediately, still
    # serialized: the selector stays disabled and the "Saved" clear timer from
    # the first save is cancelled before it can touch the second save's status.
    acknowledged = snaps["first-acknowledged"]
    assert acknowledged["status"] == "Saving..."
    assert acknowledged["saved"] == "300"
    assert acknowledged["requests"] == ['{"syncInterval":300}', '{"syncInterval":60}']
    assert acknowledged["disabled"] is True
    assert acknowledged["timers"] == [{"delay": 2000, "cleared": True, "fired": False}]
    # The failure of 60 reverts to the acknowledged 300 (not the original 900),
    # re-enables the selector and schedules nothing that could hide the error.
    failed = snaps["second-failed"]
    assert failed["status"] == "Not saved: " + WRITE_ERROR
    assert failed["selected"] == "300"
    assert failed["saved"] == "300"
    assert failed["disabled"] is False
    assert failed["card"] == "5 min"
    assert failed["timers"] == [{"delay": 2000, "cleared": True, "fired": False}]
    # Firing whatever timers are still alive leaves the error visible.
    assert snaps["final"]["status"] == "Not saved: " + WRITE_ERROR
    assert snaps["final"]["selected"] == "300"

    ordered = results["both-succeed-in-order"]["snapshots"]
    assert ordered["first-acknowledged"]["saved"] == "300"
    assert ordered["second-acknowledged"]["status"] == "Saved"
    assert ordered["second-acknowledged"]["selected"] == "60"
    assert ordered["second-acknowledged"]["saved"] == "60"
    assert ordered["second-acknowledged"]["disabled"] is False
    assert [t["cleared"] for t in ordered["second-acknowledged"]["timers"]] == [True, False]
    # Only the live timer clears the "Saved" text.
    assert ordered["final"]["status"] == ""
    assert [t["fired"] for t in ordered["final"]["timers"]] == [False, True]

    reconciled = results["acknowledged-value-wins"]["snapshots"]["final"]
    assert reconciled["status"] == "Saved"
    assert reconciled["selected"] == "60"
    assert reconciled["saved"] == "60"
    assert reconciled["disabled"] is False
    assert reconciled["card"] == "1 min"

    repeated = results["repeat-of-acknowledged-value-is-not-resent"]
    assert repeated["calls"][1]["sameAsFirst"] is True
    assert repeated["snapshots"]["final"]["requests"] == ['{"syncInterval":300}']
    assert repeated["snapshots"]["final"]["status"] == "Saved"
    assert repeated["snapshots"]["final"]["disabled"] is False


# ---------------------------------------------------------------------------
# Evidence-gate tests for #720
# ---------------------------------------------------------------------------


class TestEvidenceGate:
    """Unit tests for the evidence gate in _check_dashboard_access."""

    def test_missing_evidence_denies_on_loopback_config(self, monkeypatch):
        """No evidence object → 404 even with valid Host."""
        monkeypatch.setattr(config, "SERVER_HOSTS", "127.0.0.1:37358")
        from silentsuite_bridge.web import _check_dashboard_access

        environ = {"HTTP_HOST": "127.0.0.1:37358", "REMOTE_ADDR": "127.0.0.1"}
        result = _check_dashboard_access(environ)
        assert result is not None
        assert result[0] == 404

    def test_trusted_loopback_evidence_passes(self, monkeypatch):
        """Valid evidence + loopback Host + matching port → None (access granted)."""
        monkeypatch.setattr(config, "SERVER_HOSTS", "127.0.0.1:37358")
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        result = _check_dashboard_access(environ)
        assert result is None

    def test_wildcard_listener_evidence_denies(self, monkeypatch):
        """Listener address is 0.0.0.0 → denied even with loopback peer."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(listener_host="0.0.0.0")
        result = _check_dashboard_access(environ)
        assert result is not None
        assert result[0] == 404

    def test_remote_listener_evidence_denies(self, monkeypatch):
        """Listener address is remote → denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(listener_host="192.0.2.10")
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_non_loopback_peer_denies(self, monkeypatch):
        """Peer is not loopback → denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(peer="192.168.1.1")
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_peer_remot_addr_mismatch_denies(self, monkeypatch):
        """Peer != REMOTE_ADDR → denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        environ["REMOTE_ADDR"] = "127.0.0.2"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_ipv4_mapped_loopback_denied(self, monkeypatch):
        """IPv4-mapped IPv6 loopback rejected by Host authority."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        environ["HTTP_HOST"] = "[::ffff:127.0.0.1]:37358"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_non_loopback_host_denied(self, monkeypatch):
        """Non-loopback Host literal denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        environ["HTTP_HOST"] = "192.168.1.1:37358"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_port_mismatch_denied(self, monkeypatch):
        """Host port != listener port → denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(listener_port=37358)
        environ["HTTP_HOST"] = "127.0.0.1:37359"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_comma_in_host_denied(self, monkeypatch):
        """Comma-smuggled host denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        environ["HTTP_HOST"] = "localhost,evil:37358"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_zone_id_denied(self, monkeypatch):
        """Zone id in host denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        environ["HTTP_HOST"] = "[::1%eth0]:37358"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_bracketed_ipv4_denied(self, monkeypatch):
        """Bracketed IPv4 denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        environ["HTTP_HOST"] = "[127.0.0.1]:37358"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_127_0_0_0_accepted(self, monkeypatch):
        """127.0.0.0 is a valid 127/8 loopback literal and is accepted."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(listener_host="127.0.0.0")
        environ["HTTP_HOST"] = "127.0.0.0:37358"
        result = _check_dashboard_access(environ)
        assert result is None

    def test_localhost_without_port_denied_on_non_80(self, monkeypatch):
        """localhost without port is denied when listener port is not 80."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(listener_port=37358)
        environ["HTTP_HOST"] = "localhost"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_ipv6_loopback_bracketed_accepted(self, monkeypatch):
        """[::1]:P is a valid IPv6 loopback Host and is accepted."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(listener_host="::1", listener_port=37358)
        environ["HTTP_HOST"] = "[::1]:37358"
        result = _check_dashboard_access(environ)
        assert result is None

    def test_ipv6_bracketed_junk_after_host_denied(self, monkeypatch):
        """[::1]junk:P is denied (junk after closing bracket)."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(listener_host="::1", listener_port=37358)
        environ["HTTP_HOST"] = "[::1]junk:37358"
        result = _check_dashboard_access(environ)
        assert result is not None

    def test_127_1_short_form_denied(self, monkeypatch):
        """127.1 is not a valid IP literal and is denied."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ()
        environ["HTTP_HOST"] = "127.1:37358"
        result = _check_dashboard_access(environ)
        assert result is not None

    @pytest.mark.parametrize(
        "host",
        [
            " 127.0.0.1:37358",
            "127.0.0.1:37358 ",
            "127.0.0.1 :37358",
            "127.0.0.1: 37358",
            "localhost\t:37358",
            "[::1] :37358",
            "\t[::1]:37358",
        ],
    )
    def test_whitespace_in_host_authority_denied_not_stripped(self, host):
        """Whitespace anywhere in the Host authority is rejected outright;
        the parser must never strip it into a valid authority."""
        from silentsuite_bridge.web import _check_dashboard_access, _parse_host_authority

        assert _parse_host_authority(host) == (None, None)
        environ = _stamped_environ(listener_host="::1" if "::1" in host else "127.0.0.1")
        environ["HTTP_HOST"] = host
        result = _check_dashboard_access(environ)
        assert result is not None
        assert result[0] == 404

    def test_localhost_must_be_exact_lowercase(self):
        """Only the exact ``localhost`` token is accepted; case variants are
        not normalised into it."""
        from silentsuite_bridge.web import _parse_host_authority

        assert _parse_host_authority("localhost:37358") == ("localhost", 37358)
        assert _parse_host_authority("LOCALHOST:37358") == (None, None)
        assert _parse_host_authority("Localhost:37358") == (None, None)

    def test_lookalike_evidence_object_denied(self, monkeypatch):
        """A duck-typed lookalike object is rejected by the type check."""
        from silentsuite_bridge.web import _check_dashboard_access

        lookalike = type("Fake", (), {})()
        lookalike.listener = ("127.0.0.1", 37358)
        lookalike.accepted_local = ("127.0.0.1", 0)
        lookalike.peer = "127.0.0.1"
        lookalike.ssl = False
        environ = {
            "HTTP_HOST": "127.0.0.1:37358",
            "REMOTE_ADDR": "127.0.0.1",
            "silentsuite_bridge.evidence": lookalike,
        }
        result = _check_dashboard_access(environ)
        assert result is not None
        assert result[0] == 404

    def test_malformed_evidence_tuple_denied(self, monkeypatch):
        """A real _ListenerEvidence with a malformed listener tuple is denied."""
        from silentsuite_bridge.radicale.server import _ListenerEvidence
        from silentsuite_bridge.web import _check_dashboard_access

        bad = _ListenerEvidence(
            listener=("127.0.0.1",),  # 1-tuple, not 2
            accepted_local=("127.0.0.1", 0),
            peer="127.0.0.1",
            ssl=False,
        )
        environ = {
            "HTTP_HOST": "127.0.0.1:37358",
            "REMOTE_ADDR": "127.0.0.1",
            "silentsuite_bridge.evidence": bad,
        }
        result = _check_dashboard_access(environ)
        assert result is not None
        assert result[0] == 404

    def test_evidence_is_immutable(self, monkeypatch):
        """_ListenerEvidence fields cannot be reassigned after construction."""
        from silentsuite_bridge.radicale.server import _ListenerEvidence

        ev = _ListenerEvidence(
            listener=("127.0.0.1", 37358),
            accepted_local=("127.0.0.1", 0),
            peer="127.0.0.1",
            ssl=False,
        )
        with pytest.raises(AttributeError):
            ev.peer = "10.0.0.1"
        with pytest.raises(AttributeError):
            del ev.peer

    def test_valid_csrf_from_denied_source_never_reaches_handler(self, monkeypatch):
        """Even with valid CSRF token, denied evidence prevents handler access."""
        monkeypatch.setattr(config, "SERVER_HOSTS", "127.0.0.1:37358")
        from silentsuite_bridge.web import Web as WebClass

        from radicale.config import DEFAULT_CONFIG_SCHEMA, Configuration

        cfg = Configuration(DEFAULT_CONFIG_SCHEMA)
        web = WebClass(cfg)

        # Build environ with valid CSRF but NO evidence
        environ = {
            "HTTP_HOST": "127.0.0.1:37358",
            "REMOTE_ADDR": "127.0.0.1",
            "HTTP_X_SILENTSUITE_CSRF": _dashboard_csrf_token,
            "CONTENT_LENGTH": "2",
            "wsgi.input": io.BytesIO(b"{}"),
        }
        status, headers, body = web.post(environ, "", "/.web/api/sync", None)
        assert status == 404, f"Expected 404 denial, got {status}"

    def test_forwarded_header_ignored(self, monkeypatch):
        """X-Forwarded-For is ignored; REMOTE_ADDR must match evidence peer."""
        from silentsuite_bridge.web import _check_dashboard_access

        environ = _stamped_environ(peer="127.0.0.1")
        environ["HTTP_X_FORWARDED_FOR"] = "127.0.0.1"
        environ["REMOTE_ADDR"] = "10.0.0.1"  # mismatched to evidence
        result = _check_dashboard_access(environ)
        assert result is not None


class TestEvidenceShapeContract:
    """Validate the evidence gate's full shape contract: str addresses,
    integer non-bool ports in range, bool ssl, accepted-local port equals
    listener port, and rejection of malformed/uninitialized evidence without
    crashes."""

    def test_valid_loopback_evidence_accepted(self):
        from silentsuite_bridge.web import _trusted_loopback_evidence

        environ = _stamped_environ(listener_port=37358)
        assert _trusted_loopback_evidence(environ) is True

    def test_accepted_port_must_equal_listener_port(self):
        from silentsuite_bridge.web import _trusted_loopback_evidence
        from silentsuite_bridge.radicale.server import _ListenerEvidence

        # Accepted on a different port than the listener bound.
        evidence = _ListenerEvidence(
            listener=("127.0.0.1", 37358),
            accepted_local=("127.0.0.1", 9999),
            peer="127.0.0.1",
            ssl=False,
        )
        environ = {"REMOTE_ADDR": "127.0.0.1", "silentsuite_bridge.evidence": evidence}
        assert _trusted_loopback_evidence(environ) is False

    def test_bool_port_rejected(self):
        from silentsuite_bridge.web import _trusted_loopback_evidence
        from silentsuite_bridge.radicale.server import _ListenerEvidence

        # bool is a subclass of int but must be rejected as a port.
        evidence = _ListenerEvidence(
            listener=("127.0.0.1", True),
            accepted_local=("127.0.0.1", True),
            peer="127.0.0.1",
            ssl=False,
        )
        environ = {"REMOTE_ADDR": "127.0.0.1", "silentsuite_bridge.evidence": evidence}
        assert _trusted_loopback_evidence(environ) is False

    def test_out_of_range_port_rejected(self):
        from silentsuite_bridge.web import _trusted_loopback_evidence
        from silentsuite_bridge.radicale.server import _ListenerEvidence

        evidence = _ListenerEvidence(
            listener=("127.0.0.1", 0),
            accepted_local=("127.0.0.1", 0),
            peer="127.0.0.1",
            ssl=False,
        )
        environ = {"REMOTE_ADDR": "127.0.0.1", "silentsuite_bridge.evidence": evidence}
        assert _trusted_loopback_evidence(environ) is False

    def test_non_bool_ssl_rejected(self):
        from silentsuite_bridge.web import _trusted_loopback_evidence
        from silentsuite_bridge.radicale.server import _ListenerEvidence

        evidence = _ListenerEvidence(
            listener=("127.0.0.1", 37358),
            accepted_local=("127.0.0.1", 37358),
            peer="127.0.0.1",
            ssl="yes",  # not a bool
        )
        environ = {"REMOTE_ADDR": "127.0.0.1", "silentsuite_bridge.evidence": evidence}
        assert _trusted_loopback_evidence(environ) is False

    def test_non_str_host_rejected(self):
        from silentsuite_bridge.web import _trusted_loopback_evidence
        from silentsuite_bridge.radicale.server import _ListenerEvidence

        evidence = _ListenerEvidence(
            listener=(127001, 37358),  # int host, not str
            accepted_local=("127.0.0.1", 37358),
            peer="127.0.0.1",
            ssl=False,
        )
        environ = {"REMOTE_ADDR": "127.0.0.1", "silentsuite_bridge.evidence": evidence}
        assert _trusted_loopback_evidence(environ) is False

    def test_uninitialized_evidence_via_object_new_rejected(self):
        """An evidence object created via object.__new__ that bypasses
        __init__ has unset slots; the gate must reject it without crashing."""
        from silentsuite_bridge.web import _trusted_loopback_evidence
        from silentsuite_bridge.radicale.server import _ListenerEvidence

        evidence = object.__new__(_ListenerEvidence)
        environ = {"REMOTE_ADDR": "127.0.0.1", "silentsuite_bridge.evidence": evidence}
        assert _trusted_loopback_evidence(environ) is False

    def test_lookalike_object_rejected(self):
        from silentsuite_bridge.web import _trusted_loopback_evidence

        class FakeEvidence:
            listener = ("127.0.0.1", 37358)
            accepted_local = ("127.0.0.1", 37358)
            peer = "127.0.0.1"
            ssl = False

        environ = {
            "REMOTE_ADDR": "127.0.0.1",
            "silentsuite_bridge.evidence": FakeEvidence(),
        }
        assert _trusted_loopback_evidence(environ) is False


class TestNetworkCard:
    """Requested vs bound rendering, per-listener client endpoints, and the
    status API ``network`` object."""

    def _partial_failure(self, monkeypatch, fresh_registry):
        # Requested: loopback + remote + wildcard. Bound: loopback + wildcard.
        # The remote entry failed to bind.
        monkeypatch.setattr(
            config, "SERVER_HOSTS", "127.0.0.1:45123,192.0.2.10:45123,0.0.0.0:45124",
        )
        monkeypatch.setattr(config, "SSL_ENABLED", False)
        fresh_registry.reset()
        fresh_registry.record_bound(("127.0.0.1", 45123), None, ssl=False)
        fresh_registry.record_failed()
        fresh_registry.record_bound(("0.0.0.0", 45124), None, ssl=False)

    def test_card_shows_requested_and_bound_separately_on_partial_failure(
        self, monkeypatch, fresh_registry,
    ):
        self._partial_failure(monkeypatch, fresh_registry)

        card = web_module._render_network_card()

        assert "Requested listeners:" in card
        assert "Bound listeners:" in card
        # The failed remote entry stays visible as requested, never as bound.
        assert "192.0.2.10:45123 (remote" in card
        assert "http://192.0.2.10" not in card
        # Bound loopback literal gets a dialable scheme URL.
        assert "http://127.0.0.1:45123/" in card
        # Wildcard bind is bind-only: no dialable URL for 0.0.0.0.
        assert "http://0.0.0.0" not in card
        assert "not a client URL" in card
        assert "1 listener(s) failed to bind" in card
        # Source rule names all three facts plus the Host and CSRF gates.
        for phrase in ("bound loopback listener", "accepted", "peer", "Host", "CSRF"):
            assert phrase in card

    def test_status_api_network_has_scheme_urls_and_null_for_wildcard(
        self, monkeypatch, fresh_registry,
    ):
        self._partial_failure(monkeypatch, fresh_registry)

        data = web_module._network_card()

        assert data["requested"] == [
            {"host": "127.0.0.1", "port": 45123, "kind": "loopback"},
            {"host": "192.0.2.10", "port": 45123, "kind": "remote"},
            {"host": "0.0.0.0", "port": 45124, "kind": "wildcard"},
        ]
        bound = {(b["host"], b["port"]): b for b in data["bound"]}
        assert set(bound) == {("127.0.0.1", 45123), ("0.0.0.0", 45124)}
        assert bound[("127.0.0.1", 45123)]["url"] == "http://127.0.0.1:45123/"
        assert bound[("127.0.0.1", 45123)]["role"] == "DAV and dashboard"
        assert bound[("0.0.0.0", 45124)]["url"] is None
        assert data["failed_count"] == 1
        assert data["dashboard_url"] == "http://127.0.0.1:45123/"
        assert data["account_path_pattern"] == "/<email>/"
        assert "CSRF" in data["rule"]

    def test_bound_remote_tls_listener_has_https_url_and_no_dashboard(
        self, monkeypatch, fresh_registry,
    ):
        """Loopback failed, remote bound with TLS: the remote endpoint is a
        usable https URL for DAV clients, the dashboard URL is None."""
        monkeypatch.setattr(config, "SERVER_HOSTS", "127.0.0.1:45123,192.0.2.10:45200")
        monkeypatch.setattr(config, "SSL_ENABLED", True)
        fresh_registry.reset()
        fresh_registry.record_failed()
        fresh_registry.record_bound(("192.0.2.10", 45200), None, ssl=True)

        data = web_module._network_card()

        assert data["dashboard_url"] is None
        assert data["bound"] == [
            {
                "host": "192.0.2.10",
                "port": 45200,
                "ssl": True,
                "role": "DAV only (remote)",
                "url": "https://192.0.2.10:45200/",
            }
        ]
        card = web_module._render_network_card()
        assert "https://192.0.2.10:45200/" in card
        assert "(TLS)" in card

    def test_ipv6_loopback_endpoint_is_bracketed(self, monkeypatch, fresh_registry):
        monkeypatch.setattr(config, "SERVER_HOSTS", "[::1]:45123")
        monkeypatch.setattr(config, "SSL_ENABLED", False)
        fresh_registry.reset()
        fresh_registry.record_bound(("::1", 45123, 0, 0), None, ssl=False)

        data = web_module._network_card()
        assert data["bound"][0]["url"] == "http://[::1]:45123/"
        assert data["dashboard_url"] == "http://[::1]:45123/"
        card = web_module._render_network_card()
        assert "[::1]:45123" in card
        assert "http://[::1]:45123/" in card

    def test_status_endpoint_includes_network(self, monkeypatch, fresh_registry):
        self._partial_failure(monkeypatch, fresh_registry)
        web = Web.__new__(Web)

        status, headers, body = web.get(_get_environ(), "", "/.web/api/status", None)

        assert status == 200
        payload = json.loads(body)
        assert payload["network"]["failed_count"] == 1
        assert payload["network"]["dashboard_url"] == "http://127.0.0.1:45123/"
        assert [b["url"] for b in payload["network"]["bound"]] == [
            "http://127.0.0.1:45123/", None,
        ]

    def test_account_dav_url_uses_bound_listener_and_is_unavailable_after_stop(
        self, tmp_path, monkeypatch, fresh_registry,
    ):
        """Account cards pair the path pattern with the bound listener, and
        stop advertising an address once serving ended with nothing bound."""
        monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
        monkeypatch.setattr(config, "LISTEN_ADDRESS", "127.0.0.1")
        monkeypatch.setattr(config, "LISTEN_PORT", 37358)
        monkeypatch.setattr(config, "SERVER_HOSTS", "127.0.0.1:45123")
        monkeypatch.setattr(config, "SSL_ENABLED", False)
        monkeypatch.setattr(web_module, "_account_fingerprint", lambda _c, _u: None)
        creds = Credentials()
        creds.set_etebase("alice@example.com", "alice-session", "https://server.test")
        creds.save()

        fresh_registry.reset()
        fresh_registry.record_bound(("127.0.0.1", 45123), None, ssl=False)
        page = _render_dashboard()
        assert "http://127.0.0.1:45123/alice@example.com/" in page
        assert "http://127.0.0.1:37358/alice@example.com/" not in page
        assert 'id="davUrl0"' in page

        fresh_registry.mark_stopped()
        page = _render_dashboard()
        assert "DAV URL unavailable" in page
        assert "/alice@example.com/" not in page
        assert 'id="davUrl0"' not in page


def test_render_dashboard_keeps_signed_out_account_with_remove_local_data(
    tmp_path, monkeypatch, mem_db,
):
    from silentsuite_bridge.local_cache.models import User

    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(
        web_module,
        "_account_fingerprint",
        lambda _creds, username: f"fingerprint for {username}",
    )
    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.save()
    User.create(username="alice@example.com")
    User.create(username="bob@example.com")

    html = _render_dashboard()

    assert html.count("Signed out, local copy kept") == 1
    assert (
        '<h4>bob@example.com</h4>'
        '<div class="account-meta">Signed out, local copy kept</div>'
        '<div class="account-actions">'
        '<button class="account-action-btn danger" data-account="bob@example.com" '
        'onclick="removeAccount(this)">Remove local data</button>'
    ) in html
    assert html.count('onclick="removeAccount(this)"') == 2


def test_render_dashboard_shows_signed_out_account_when_none_configured(
    tmp_path, monkeypatch, mem_db,
):
    from silentsuite_bridge.local_cache.models import User

    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    User.create(username="bob@example.com")

    html = _render_dashboard()

    assert "Signed out, local copy kept" in html
    assert 'data-account="bob@example.com"' in html
    assert "Remove local data" in html


def test_render_dashboard_survives_signed_out_listing_failure(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))

    def boom(**_kwargs):
        raise RuntimeError("cache unavailable")

    monkeypatch.setattr(accounts, "list_signed_out_accounts", boom)

    html = _render_dashboard()

    assert "No accounts configured yet" in html
    assert "Signed out, local copy kept" not in html


@pytest.mark.parametrize(
    "page",
    [web_module.REPORT_HTML, auth_browser.AUTH_PAGE_HTML, auth_browser.SUCCESS_PAGE_HTML],
)
def test_report_and_sign_in_pages_use_the_dashboard_secondary_grey(page):
    import re

    text_colours = re.findall(r"(?<![-\w])color:\s*(#[0-9a-fA-F]{3,6})", page)
    assert "#888" in text_colours
    assert not {"#555", "#666", "#777"} & set(text_colours)


@pytest.mark.parametrize(("length", "status"), [("-1", 400), ("invalid", 400), ("65537", 413), ("9", 400)])
def test_dashboard_account_login_validates_request_body_length(length, status):
    environ = _post_environ(body=b"{}", csrf_token=_dashboard_csrf_token)
    environ["CONTENT_LENGTH"] = length

    response, _, _ = Web.__new__(Web).post(environ, "", "/.web/api/accounts/login", None)

    assert response == status


def test_dashboard_rejects_non_ascii_csrf_header():
    environ = _post_environ(body=b"{}", csrf_token="café")

    status, _, _ = Web.__new__(Web).post(environ, "", "/.web/api/accounts/login", None)

    assert status == 403


# ---------------------------------------------------------------------------
# Birthdays calendar: a Settings card with one checkbox per configured account
# ---------------------------------------------------------------------------


def _two_account_dashboard(tmp_path, monkeypatch, users=("alice@example.com", "bob@example.com")):
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, username: f"fingerprint for {username}")
    creds = Credentials()
    for user in users:
        creds.set_etebase(user, f"{user}-session", "https://server.test")
    creds.save()
    return _render_dashboard()


def _birthdays_card(html):
    start = html.index('<div class="status-card" id="birthdaysSettings">')
    return html[start:html.index('<script>', start)]


def test_dashboard_birthdays_settings_card_has_one_checkbox_per_account(tmp_path, monkeypatch):
    html = _two_account_dashboard(tmp_path, monkeypatch)

    card = _birthdays_card(html)
    assert ">Birthdays calendar</h3>" in card
    assert card.count('<input type="checkbox"') == 2
    for index, user in enumerate(("alice@example.com", "bob@example.com")):
        # Unticked and disabled until the page has read the account's state from the server.
        assert (f'<input type="checkbox" id="birthdaysCalendar{index}" data-birthdays-account="{user}" '
                f'data-birthdays-status="birthdaysCalendarStatus{index}" '
                f'onchange="setBirthdaysCalendar(this)" disabled> {user}</label>') in card
        assert f'<span id="birthdaysCalendarStatus{index}" role="status"' in card
    # No helper text, no Experimental label on Birthdays, no old global checkbox.
    # (The External sharing card has its own Experimental heading.)
    assert "fingerprint-help" not in card
    assert "Experimental" not in card
    assert "experimentalBirthdays" not in html
    assert "updateExperimentalBirthdays" not in html


def test_dashboard_account_cards_have_no_birthdays_controls(tmp_path, monkeypatch):
    html = _two_account_dashboard(tmp_path, monkeypatch)

    assert not hasattr(web_module, "BIRTHDAYS_BUTTONS_HELP_TEXT")
    assert "Turn on Birthdays calendar" not in html
    assert "Turn off Birthdays calendar" not in html
    assert "data-birthdays-action" not in html
    assert "setBirthdays(" not in html
    assert "confirm('Turn off the Birthdays calendar" not in html
    assert "Birthdays calendar turned" not in html
    # Each account card ends right after its Log out / Remove account actions.
    assert html.count('Remove account</button></div></div>') == 2
    # The only Birthdays controls are the two Settings checkboxes.
    assert html.count("data-birthdays-account=") == _birthdays_card(html).count("data-birthdays-account=") == 2


def test_dashboard_birthdays_card_escapes_account_names(tmp_path, monkeypatch):
    username = "evil\"'<account@example.com"
    html = _two_account_dashboard(tmp_path, monkeypatch, users=(username,))

    card = _birthdays_card(html)
    assert 'data-birthdays-account="evil&quot;&#x27;&lt;account@example.com"' in card
    assert "disabled> evil&quot;&#x27;&lt;account@example.com</label>" in card
    assert username not in html


def test_dashboard_without_accounts_has_no_birthdays_card(tmp_path, monkeypatch):
    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))

    html = _render_dashboard()

    assert 'id="birthdaysSettings"' not in html
    assert "{{BIRTHDAYS_SETTINGS}}" not in html


def _birthdays_state_get(query, csrf=True, host=_LOCAL_HOST):
    environ = _get_environ(host=host)
    environ["QUERY_STRING"] = query
    if csrf:
        environ["HTTP_X_SILENTSUITE_CSRF"] = _dashboard_csrf_token
    return Web.__new__(Web).get(environ, "", "/.web/api/accounts/birthdays", None)


@pytest.mark.parametrize("state, shown", [("on", "on"), ("off", "off"), ("unknown", "unknown"),
                                          ("pending", "unknown"), (None, "unknown")])
def test_birthdays_state_route_reports_on_off_or_unknown(monkeypatch, state, shown):
    from silentsuite_bridge import birthdays

    calls = []
    monkeypatch.setattr(birthdays, "birthdays_state", lambda username: calls.append(username) or state)

    status, _headers, body = _birthdays_state_get("username=alice%40example.com")

    assert status == 200
    assert json.loads(body) == {"state": shown}
    assert calls == ["alice@example.com"]


def test_birthdays_state_route_failure_is_unknown_without_details(monkeypatch):
    from silentsuite_bridge import birthdays

    def boom(username):
        raise RuntimeError("private detail " + username)

    monkeypatch.setattr(birthdays, "birthdays_state", boom)

    status, _headers, body = _birthdays_state_get("username=alice%40example.com")

    assert status == 200
    assert json.loads(body) == {"state": "unknown"}
    assert b"alice" not in body


@pytest.mark.parametrize("query", ["", "username=", "username=%20", "username=a%40x&username=b%40x"])
def test_birthdays_state_route_needs_exactly_one_username(monkeypatch, query):
    from silentsuite_bridge import birthdays

    calls = []
    monkeypatch.setattr(birthdays, "birthdays_state", lambda username: calls.append(username) or "on")

    status, _headers, _body = _birthdays_state_get(query)

    assert status == 400
    assert calls == []


def test_birthdays_state_route_requires_csrf_and_local_access(monkeypatch):
    from silentsuite_bridge import birthdays

    calls = []
    monkeypatch.setattr(birthdays, "birthdays_state", lambda username: calls.append(username) or "on")

    status, _headers, body = _birthdays_state_get("username=alice%40example.com", csrf=False)
    assert status == 403
    assert json.loads(body)["error"] == "Invalid dashboard CSRF token"

    status, _headers, _body = _birthdays_state_get("username=alice%40example.com", host="evil.example.com")
    assert status == 404
    assert calls == []


def test_birthdays_state_route_reads_under_the_exclusive_account_session(monkeypatch):
    """The real state read: same exclusive per-account session as turn on/off, no writes."""
    from tests.test_birthdays import USERNAME, _account, _configured_account

    calendar, account = _account()
    service, calls = _configured_account(monkeypatch, account)

    status, _headers, body = _birthdays_state_get("username=" + USERNAME.replace("@", "%40"))

    assert status == 200
    assert json.loads(body) == {"state": "on"}
    assert calls == [{"user": USERNAME, "exclusive": True, "read_only": True}]
    account.col_mgr.transaction.assert_not_called()
    account.col_mgr.create.assert_not_called()
    service.sync_collection_list.assert_not_called()


def test_birthdays_post_works_without_any_birthdays_setting(monkeypatch):
    """The old global switch is gone: the route no longer answers 404, and CSRF still comes first."""
    from silentsuite_bridge import birthdays

    calls = []
    monkeypatch.setattr(birthdays, "set_dashboard_birthdays",
                        lambda username, act: calls.append((username, act)) or {"status": "done"})
    body = json.dumps({"username": "alice@example.com", "action": "on"}).encode()

    status, _headers, response = Web.__new__(Web).post(
        _post_environ(body=body), "", "/.web/api/accounts/birthdays", None)
    assert status == 403
    assert calls == []

    status, _headers, response = Web.__new__(Web).post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token), "", "/.web/api/accounts/birthdays", None)
    assert status == 200
    assert json.loads(response) == {"ok": True, "status": "done"}
    assert calls == [("alice@example.com", "on")]


@pytest.mark.parametrize("value", [True, False, "yes"])
def test_settings_route_neither_accepts_nor_returns_experimental_birthdays(tmp_path, monkeypatch, value):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    body = json.dumps({"experimentalBirthdays": value}).encode()
    web = Web.__new__(Web)

    status, _headers, response = web.post(
        _post_environ(body=body, csrf_token=_dashboard_csrf_token), "", "/.web/api/settings", None)

    assert status == 200
    assert "experimentalBirthdays" not in json.loads(response)
    assert not settings_file.exists()
    assert not hasattr(config, "EXPERIMENTAL_BIRTHDAYS")
    status, _headers, response = web.get(_get_environ(), "", "/.web/api/settings", None)
    assert status == 200
    assert "experimentalBirthdays" not in json.loads(response)


def test_old_experimental_birthdays_value_is_ignored_and_preserved(tmp_path, monkeypatch):
    settings_file = _isolated_settings(tmp_path, monkeypatch)
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", config.E2EE_LOCK_PREFIX)
    settings_file.write_text(json.dumps({"syncInterval": 300, "experimentalBirthdays": True}), encoding="utf-8")
    before = settings_file.read_bytes()

    config.load_settings()

    # No migration write, and no global Birthdays switch comes back from the old value.
    assert settings_file.read_bytes() == before
    assert not hasattr(config, "EXPERIMENTAL_BIRTHDAYS")
    status, _headers, response = Web.__new__(Web).get(_get_environ(), "", "/.web/api/settings", None)
    assert "experimentalBirthdays" not in json.loads(response)
    html = _render_dashboard()
    # No global Birthdays switch; the only Experimental heading is External sharing's.
    assert "experimentalBirthdays" not in html
    assert "updateExperimentalBirthdays" not in html
    assert html.count("Experimental") == html.count(">Experimental</h3>") == 1

    status, _headers, _response = _post_interval(60)
    assert status == 200
    assert json.loads(settings_file.read_text(encoding="utf-8")) == {"syncInterval": 60, "experimentalBirthdays": True}
