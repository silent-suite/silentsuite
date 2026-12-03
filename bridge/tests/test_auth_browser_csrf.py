"""Tests for browser-auth CSRF handling."""

import http.server
import json
import logging
import os
import socket
import threading
import urllib.error
import urllib.parse
import urllib.request
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from etebase import etebase_python

from silentsuite_bridge import auth_browser
from silentsuite_bridge.auth_browser import (
    AUTH_PAGE_HTML,
    AuthCallbackHandler,
    BoundedAuthHTTPServer,
    browser_login,
)


def _post_auth(server, fields):
    url = f"http://127.0.0.1:{server.server_address[1]}/auth"
    request = urllib.request.Request(
        url,
        data=urllib.parse.urlencode(fields).encode(),
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read())


def _get_auth_path(server, path):
    url = f"http://127.0.0.1:{server.server_address[1]}{path}"
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()


def _serve_one_auth_request(csrf_token="expected-token"):
    server = BoundedAuthHTTPServer(("127.0.0.1", 0), AuthCallbackHandler)
    server.csrf_token = csrf_token
    thread = threading.Thread(target=server.handle_request)
    thread.start()
    return server, thread


def test_auth_server_malformed_request_does_not_emit_traceback_or_header_value(
    caplog,
    capsys,
):
    private_value = "private-content-length-canary"
    server, thread = _serve_one_auth_request()
    try:
        with caplog.at_level(logging.ERROR, logger=auth_browser.logger.name):
            with socket.create_connection(server.server_address, timeout=5) as client:
                client.sendall(
                    (
                        "POST /auth HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{server.server_address[1]}\r\n"
                        f"Content-Length: {private_value}\r\n"
                        "Connection: close\r\n\r\n"
                    ).encode()
                )
                client.shutdown(socket.SHUT_WR)
                response = client.recv(4096)
    finally:
        server.server_close()
        thread.join(timeout=5)

    captured = capsys.readouterr()
    assert response.startswith(b"HTTP/1.0 400 ")
    assert private_value.encode() not in response
    assert private_value not in caplog.text
    assert private_value not in captured.out
    assert private_value not in captured.err
    assert "Traceback" not in captured.err


def _raw_request(server, method, path, headers, body=b""):
    lines = [f"{method} {path} HTTP/1.1"]
    lines += [f"{name}: {value}" for name, value in headers.items()]
    lines += [f"Content-Length: {len(body)}", "Connection: close", "", ""]
    with socket.create_connection(server.server_address, timeout=5) as client:
        client.sendall("\r\n".join(lines).encode() + body)
        response = b""
        while chunk := client.recv(4096):
            response += chunk
    status_line, _, rest = response.partition(b"\r\n")
    return int(status_line.split()[1]), rest.decode(errors="replace")


@pytest.mark.parametrize(
    "host",
    [
        "rebound.example.invalid:{port}",
        "localhost:{port}",
        "127.0.0.1",
        "127.0.0.1:1",
        None,
    ],
)
def test_auth_page_rejects_unexpected_host(host):
    server, thread = _serve_one_auth_request()
    port = server.server_address[1]
    headers = {} if host is None else {"Host": host.format(port=port)}
    try:
        status, body = _raw_request(server, "GET", "/", headers)
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 403
    assert "expected-token" not in body


def test_auth_page_served_for_exact_loopback_host():
    server, thread = _serve_one_auth_request()
    port = server.server_address[1]
    try:
        status, body = _raw_request(server, "GET", "/", {"Host": f"127.0.0.1:{port}"})
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 200
    assert "expected-token" in body


def test_sign_in_page_has_management_response_headers():
    server, thread = _serve_one_auth_request()
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{server.server_address[1]}/", timeout=5) as response:
            assert response.headers["Cache-Control"] == "no-store"
            assert response.headers["Content-Security-Policy"] == "frame-ancestors 'none'"
            assert response.headers["Referrer-Policy"] == "no-referrer"
    finally:
        server.server_close()
        thread.join(timeout=5)


def _auth_form_body():
    return urllib.parse.urlencode({
        "email": "alice@example.com",
        "password": "secret",
        "server_url": "https://server.silentsuite.io",
        "csrf_token": "expected-token",
    }).encode()


@pytest.mark.parametrize(
    "host, origin",
    [
        ("rebound.example.invalid:{port}", "http://rebound.example.invalid:{port}"),
        ("127.0.0.1:{port}", "http://rebound.example.invalid:{port}"),
        ("127.0.0.1:{port}", "http://localhost:{port}"),
        ("127.0.0.1:{port}", "null"),
    ],
)
def test_auth_post_rejects_unexpected_host_or_origin_before_login(host, origin):
    server, thread = _serve_one_auth_request()
    port = server.server_address[1]
    try:
        with patch("silentsuite_bridge.auth_browser.Account.login") as login:
            status, _ = _raw_request(
                server,
                "POST",
                "/auth",
                {
                    "Host": host.format(port=port),
                    "Origin": origin.format(port=port),
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                _auth_form_body(),
            )
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 403
    assert not login.called


def test_auth_post_with_matching_origin_reaches_login():
    server, thread = _serve_one_auth_request()
    port = server.server_address[1]
    try:
        with patch(
            "silentsuite_bridge.auth_browser.Account.login",
            side_effect=etebase_python.Error("Wrong password for user."),
        ) as login:
            status, body = _raw_request(
                server,
                "POST",
                "/auth",
                {
                    "Host": f"127.0.0.1:{port}",
                    "Origin": f"http://127.0.0.1:{port}",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                _auth_form_body(),
            )
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 401
    assert "Wrong email or password." in body
    assert login.called


def test_auth_post_shows_server_problem_instead_of_credentials_error():
    server, thread = _serve_one_auth_request()
    try:
        with patch(
            "silentsuite_bridge.auth_browser.Account.login",
            side_effect=etebase_python.Error(
                "error sending request for url "
                "(https://server.example.invalid/api/v1/authentication/login_challenge/)"
            ),
        ):
            status, payload = _post_auth(server, {
                "email": "alice@example.com",
                "password": "secret",
                "server_url": "https://server.example.invalid",
                "csrf_token": "expected-token",
            })
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 401
    assert payload == {"success": False, "error": auth_browser.UNREACHABLE_MESSAGE}
    assert "server.example.invalid" not in payload["error"]


# Texts as etebase 0.32 (libetebase 0.6.1, reqwest 0.11) and the SilentSuite
# server produce them for a login attempt.
@pytest.mark.parametrize(
    ("sdk_text", "expected"),
    [
        ("Wrong password for user.", auth_browser.WRONG_CREDENTIALS_MESSAGE),
        ("User not found", auth_browser.WRONG_CREDENTIALS_MESSAGE),
        ("Unauthorized", auth_browser.WRONG_CREDENTIALS_MESSAGE),
        (
            "error sending request for url "
            "(https://server.example.invalid/api/v1/authentication/login_challenge/): "
            "error trying to connect: dns error: failed to lookup address information",
            auth_browser.UNREACHABLE_MESSAGE,
        ),
        (
            "error sending request for url (https://127.0.0.1:1/api/v1/authentication/login_challenge/): "
            "error trying to connect: tcp connect error: Connection refused (os error 111)",
            auth_browser.UNREACHABLE_MESSAGE,
        ),
        ("request or response body error: operation timed out", auth_browser.UNREACHABLE_MESSAGE),
        ("Temporary server error", auth_browser.UNREACHABLE_MESSAGE),
        ("Server error", auth_browser.UNREACHABLE_MESSAGE),
        ("NotFound", auth_browser.NOT_SILENTSUITE_MESSAGE),
        ("Got a redirect - should never happen", auth_browser.NOT_SILENTSUITE_MESSAGE),
        ("HTTP error 405! Code: 'null'. Detail: 'null'", auth_browser.NOT_SILENTSUITE_MESSAGE),
        ("invalid type: integer `60`, expected struct LoginChallange", auth_browser.NOT_SILENTSUITE_MESSAGE),
        ("missing field `challenge`", auth_browser.NOT_SILENTSUITE_MESSAGE),
        # Details the SilentSuite server itself can send, and other unknown
        # failures, get the neutral text.
        ("Login challenge has expired", auth_browser.SIGN_IN_FAILED_MESSAGE),
        ("User not properly init", auth_browser.SIGN_IN_FAILED_MESSAGE),
        ("relative URL without a base", auth_browser.SIGN_IN_FAILED_MESSAGE),
    ],
)
def test_login_failure_maps_to_a_user_message(sdk_text, expected):
    with patch(
        "silentsuite_bridge.auth_browser.Account.login",
        side_effect=etebase_python.Error(sdk_text),
    ):
        with pytest.raises(auth_browser.AuthenticationError) as raised:
            auth_browser.authenticate_and_store_account(
                "alice@example.com",
                "secret",
                "https://server.example.invalid",
            )

    assert str(raised.value) == expected


def test_login_failure_outside_the_sdk_is_not_reported_as_wrong_password():
    with patch(
        "silentsuite_bridge.auth_browser.Account.login",
        side_effect=RuntimeError("Unauthorized"),
    ):
        with pytest.raises(auth_browser.AuthenticationError) as raised:
            auth_browser.authenticate_and_store_account("alice@example.com", "secret")

    assert str(raised.value) == auth_browser.SIGN_IN_FAILED_MESSAGE


def test_auth_page_contains_csrf_field():
    assert 'name="csrf_token"' in AUTH_PAGE_HTML
    assert 'value="CSRF_TOKEN"' in AUTH_PAGE_HTML


def test_auth_csrf_validation_requires_matching_token():
    assert AuthCallbackHandler._valid_csrf("expected", "expected") is True
    assert AuthCallbackHandler._valid_csrf("", "expected") is False
    assert AuthCallbackHandler._valid_csrf("wrong", "expected") is False
    assert AuthCallbackHandler._valid_csrf("expected", "") is False
    assert AuthCallbackHandler._valid_csrf("café", "expected") is False


def test_auth_request_logging_does_not_retain_request_target(caplog):
    private_target = "/auth?private.person@example.invalid"
    server, thread = _serve_one_auth_request()
    try:
        with caplog.at_level(logging.DEBUG, logger=auth_browser.logger.name):
            status, _ = _get_auth_path(server, private_target)
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 200
    assert private_target not in caplog.text
    assert "private.person@example.invalid" not in caplog.text
    assert "Auth server request completed (method=GET status=200)" in caplog.text


def test_auth_post_rejects_wrong_csrf_before_login():
    server, thread = _serve_one_auth_request()
    try:
        status, payload = _post_auth(server, {
            "email": "alice@example.com",
            "password": "secret",
            "server_url": "https://server.silentsuite.io",
            "csrf_token": "wrong-token",
        })
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 403
    assert payload == {"success": False, "error": "Invalid CSRF token."}


def test_auth_post_with_valid_csrf_reaches_login():
    server, thread = _serve_one_auth_request()
    try:
        with patch(
            "silentsuite_bridge.auth_browser.Account.login",
            side_effect=etebase_python.Error("Wrong password for user."),
        ) as login:
            status, payload = _post_auth(server, {
                "email": "alice@example.com",
                "password": "secret",
                "server_url": "https://server.silentsuite.io",
                "csrf_token": "expected-token",
            })
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 401
    assert payload == {"success": False, "error": "Wrong email or password."}
    assert login.called


def test_auth_post_does_not_distinguish_unknown_account_from_wrong_password():
    server, thread = _serve_one_auth_request()
    try:
        with patch(
            "silentsuite_bridge.auth_browser.Account.login",
            side_effect=etebase_python.Error("User not found"),
        ) as login:
            status, payload = _post_auth(server, {
                "email": "unknown@example.com",
                "password": "secret",
                "server_url": "https://server.silentsuite.io",
                "csrf_token": "expected-token",
            })
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 401
    assert payload == {"success": False, "error": "Wrong email or password."}
    assert login.called


def test_auth_post_completes_without_another_browser_request():
    server, thread = _serve_one_auth_request()
    server.auth_complete = threading.Event()
    etebase = MagicMock()
    etebase.save.return_value = "stored-session"
    try:
        with (
            patch("silentsuite_bridge.auth_browser.Account.login", return_value=etebase),
            patch(
                "silentsuite_bridge.auth_browser.store_authenticated_account",
                return_value=SimpleNamespace(username="alice@example.com", dav_password="generated-dav-password"),
            ) as store,
        ):
            status, payload = _post_auth(server, {
                "email": "alice@example.com",
                "password": "secret",
                "server_url": "https://server.silentsuite.io",
                "csrf_token": "expected-token",
            })
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 200
    assert payload["success"] is True
    assert payload["davPassword"] == "generated-dav-password"
    assert "Login successful" in payload["setupPage"]
    assert "generated-dav-password" not in payload["setupPage"]
    assert server.auth_complete.is_set()
    store.assert_called_once_with("alice@example.com", "stored-session", "https://server.silentsuite.io")


def test_auth_persistence_failure_does_not_retain_exception_values(
    caplog,
    capsys,
):
    private_value = "/private/person/credentials.json?token=secret"
    server, thread = _serve_one_auth_request()
    etebase = MagicMock()
    etebase.save.return_value = "stored-session"
    try:
        with (
            patch("silentsuite_bridge.auth_browser.Account.login", return_value=etebase),
            patch(
                "silentsuite_bridge.auth_browser.store_authenticated_account",
                side_effect=RuntimeError(private_value),
            ),
            caplog.at_level(logging.ERROR, logger=auth_browser.logger.name),
        ):
            status, payload = _post_auth(server, {
                "email": "alice@example.com",
                "password": "secret",
                "server_url": "https://server.silentsuite.io",
                "csrf_token": "expected-token",
            })
    finally:
        server.server_close()
        thread.join(timeout=5)

    captured = capsys.readouterr()
    assert status == 500
    assert payload == {
        "success": False,
        "error": "Authentication could not be completed.",
    }
    assert private_value not in caplog.text
    assert private_value not in captured.out
    assert private_value not in captured.err
    assert all(record.exc_info is None for record in caplog.records)


def test_success_page_requires_completed_authentication():
    server = http.server.HTTPServer(("127.0.0.1", 0), AuthCallbackHandler)
    server.csrf_token = "expected-token"
    server.authenticated_email = None
    thread = threading.Thread(target=server.handle_request)
    thread.start()
    try:
        status, body = _get_auth_path(server, "/success")
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 404
    assert "404" in body


def test_success_page_links_root_dashboard():
    server = http.server.HTTPServer(("127.0.0.1", 0), AuthCallbackHandler)
    server.csrf_token = "expected-token"
    server.authenticated_email = "alice@example.com"
    thread = threading.Thread(target=server.handle_request)
    thread.start()
    try:
        status, body = _get_auth_path(server, "/success")
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 200
    assert "http://127.0.0.1:37358/" in body
    assert "/.web/" not in body


def test_success_page_uses_https_bridge_urls_when_ssl_enabled():
    server = http.server.HTTPServer(("127.0.0.1", 0), AuthCallbackHandler)
    server.csrf_token = "expected-token"
    server.authenticated_email = "alice@example.com"
    thread = threading.Thread(target=server.handle_request)
    thread.start()
    try:
        with patch("silentsuite_bridge.auth_browser.config.SSL_ENABLED", True):
            status, body = _get_auth_path(server, "/success")
    finally:
        server.server_close()
        thread.join(timeout=5)

    assert status == 200
    assert "https://127.0.0.1:37358/" in body
    assert "https://127.0.0.1:37358/alice@example.com/" in body
    assert "http://127.0.0.1:37358/" not in body


def test_success_page_running_bridge_builds_bookmark_for_bound_url(fresh_registry):
    """Regression: when the bridge is running with a bound loopback listener,
    the success page must build the dashboard bookmark for the bound URL (not
    leave dashboard_bookmark unbound). This covers the normal running-bridge
    path, not only the standalone pre-start case."""
    from silentsuite_bridge import config

    with patch.object(config, "LISTEN_ADDRESS", "127.0.0.1"), \
         patch.object(config, "LISTEN_PORT", 37358), \
         patch.object(config, "SSL_ENABLED", False):
        fresh_registry.reset()
        fresh_registry.record_bound(("127.0.0.1", 37358), None, ssl=False)

        server = http.server.HTTPServer(("127.0.0.1", 0), AuthCallbackHandler)
        server.csrf_token = "expected-token"
        server.authenticated_email = "alice@example.com"
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        try:
            status, body = _get_auth_path(server, "/success")
        finally:
            server.server_close()
            thread.join(timeout=5)

    assert status == 200
    # The bound dashboard URL appears in the page.
    assert "http://127.0.0.1:37358/" in body
    # The bookmark box is rendered (not the "not bound" fallback).
    assert "bookmark-box" in body
    assert "Dashboard is not configured or not bound" not in body
    # The bound DAV URL is shown.
    assert "http://127.0.0.1:37358/alice@example.com/" in body


def test_browser_login_completion_does_not_print_account_or_server_values(capsys):
    server = MagicMock()
    event = MagicMock()

    def complete_auth(*_args, **_kwargs):
        server.authenticated_email = "alice@example.com"
        server.authenticated_server_url = "https://private-server.example.invalid"
        return True

    event.wait.side_effect = complete_auth
    with (
        # capsys stdout is not a terminal: the requested dashboard URL is
        # printed only with the explicit detail opt-in (bounded form is
        # covered in test_operator_output_policy.py).
        patch.dict(os.environ, {"SILENTSUITE_LISTENER_DETAIL": "1"}),
        patch("silentsuite_bridge.auth_browser.config.ensure_data_dir"),
        patch("silentsuite_bridge.auth_browser.config.SSL_ENABLED", True),
        patch("silentsuite_bridge.auth_browser.BoundedAuthHTTPServer", return_value=server),
        patch("silentsuite_bridge.auth_browser.threading.Event", return_value=event),
        patch("silentsuite_bridge.auth_browser.threading.Thread"),
        patch("silentsuite_bridge.auth_browser.webbrowser.open"),
        patch("silentsuite_bridge.auth_browser._find_free_port", return_value=43999),
    ):
        assert browser_login(running_bridge=True) == "alice@example.com"

        # Compute the expected URL while the SSL_ENABLED patch is still active:
        # listener_base_url() reads config.SSL_ENABLED at call time, so building
        # it after the patch exits would yield http:// while the output is https://.
        from silentsuite_bridge import config

        requested = config.requested_dashboard_listener()
        assert requested is not None
        assert requested["kind"] == "loopback"
        expected_url = config.listener_base_url(requested["host"], requested["port"]) + "/"

    output = capsys.readouterr().out

    assert expected_url.startswith(("https://127.0.0.1:", "https://[::1]:"))
    assert "private-server.example.invalid" not in expected_url
    # Not-yet-bound path: requested loopback URL, not the bound-listener line.
    assert (
        f"Dashboard will be available on the configured loopback listener: {expected_url}"
        in output
    )
    assert "Dashboard available on the loopback listener:" not in output
    assert "CalDAV/CardDAV account configured." in output
    assert "alice@example.com" not in output
    assert "https://private-server.example.invalid" not in output


def test_rejected_server_replacement_does_not_change_process_default(monkeypatch):
    monkeypatch.setattr(
        auth_browser.config,
        "ETEBASE_SERVER_URL",
        "https://existing-server.test",
    )
    account = MagicMock()
    account.save.return_value = "replacement-session"
    monkeypatch.setattr(auth_browser.Account, "login", lambda *_args: account)
    monkeypatch.setattr(
        auth_browser,
        "store_authenticated_account",
        MagicMock(side_effect=ValueError("different server")),
    )

    with pytest.raises(ValueError, match="different server"):
        auth_browser.authenticate_and_store_account(
            "account@example.com",
            "password",
            "https://rejected-server.test",
        )

    assert auth_browser.config.ETEBASE_SERVER_URL == "https://existing-server.test"
