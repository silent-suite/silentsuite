"""Outbound TLS client authentication for the Bridge's Etebase SDK.

The SDK does not accept an SSL context. For an enrolled server only, give it a
private loopback URL with an unguessable path and forward the Etebase HTTP
requests over a verifying HTTPS connection. Saved sessions keep the real URL.
"""

from __future__ import annotations

import http.client
import os
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

from .tls import https_context

_LOCK = threading.Lock()
_transport = None
_MAX_BODY = 50 * 1024 * 1024
_HEADERS = ("Accept", "Authorization", "Content-Type", "User-Agent")


def _server_key(url):
    server = urlsplit(url)
    if (
        server.scheme != "https"
        or not server.hostname
        or server.username is not None
        or server.password is not None
        or server.port == 0
        or server.query
        or server.fragment
    ):
        return None
    return server.hostname, server.port or 443, server.path.rstrip("/")


def _relay_url(server_url):
    enrolled_url = os.environ.get("SILENTSUITE_BRIDGE_MTLS_SERVER_URL")
    if not enrolled_url:
        return None
    enrolled = _server_key(enrolled_url)
    if enrolled is None:
        raise ValueError("SILENTSUITE_BRIDGE_MTLS_SERVER_URL must be an HTTPS server URL")
    if _server_key(server_url) != enrolled:
        return None

    global _transport
    with _LOCK:
        if _transport is None:
            cert = os.environ.get("SILENTSUITE_BRIDGE_MTLS_CERT")
            key = os.environ.get("SILENTSUITE_BRIDGE_MTLS_KEY")
            if not cert or not key:
                raise ValueError("Set both SILENTSUITE_BRIDGE_MTLS_CERT and SILENTSUITE_BRIDGE_MTLS_KEY")
            # Reqwest resolves system proxies itself. Require an explicit bypass
            # so Etebase credentials and the relay path stay on this device.
            no_proxy_values = [os.environ[name] for name in ("NO_PROXY", "no_proxy") if name in os.environ]
            if not no_proxy_values or any(
                "127.0.0.1" not in {host.strip() for host in value.split(",")} for value in no_proxy_values
            ):
                raise ValueError("Add 127.0.0.1 to NO_PROXY for Bridge mTLS")
            tls = https_context()
            tls.load_cert_chain(cert, key)
            _, _transport = _start_relay(enrolled, tls)
        return _transport


def login(account_class, client_class, server_url, username, password):
    relay = _relay_url(server_url)
    account = account_class.login(client_class("silentsuite-bridge", relay or server_url), username, password)
    if relay is not None:
        account.force_server_url(server_url)
    return account


def restore(account_class, client_class, server_url, session):
    relay = _relay_url(server_url)
    account = account_class.restore(client_class("silentsuite-bridge", server_url), session, None)
    if relay is not None:
        account.force_server_url(relay)
    return account


def _start_relay(server, tls):
    hostname, port, base_path = server
    capability = secrets.token_urlsafe(32)

    class RelayHandler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(120)
            super().setup()

        def log_message(self, *_args):
            # The path is a capability and SDK requests carry account credentials.
            pass

        def _forward(self):
            try:
                request = urlsplit(self.path)
            except ValueError:
                self.send_error(400)
                return
            token, _, api_path = request.path[1:].partition("/")
            if (
                self.headers.get_all("Host") != [f"127.0.0.1:{self.server.server_port}"]
                or request.scheme
                or request.netloc
                or not secrets.compare_digest(token.encode(), capability.encode())
                or not api_path.startswith("api/v1/")
                or any(part in {".", ".."} or "/" in part or "\\" in part for part in map(unquote, api_path.split("/")))
            ):
                self.send_error(404)
                return

            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(lengths) > 1:
                self.send_error(400)
                return
            try:
                size = int(lengths[0]) if lengths else 0
            except ValueError:
                self.send_error(400)
                return
            if not 0 <= size <= _MAX_BODY:
                self.send_error(413)
                return

            path = f"{base_path}/{api_path}"
            if request.query:
                path += f"?{request.query}"
            headers = {name: self.headers[name] for name in _HEADERS if name in self.headers}
            upstream = http.client.HTTPSConnection(hostname, port, context=tls, timeout=120)
            try:
                body = self.rfile.read(size) if lengths else None
                if body is not None and len(body) != size:
                    self.send_error(400)
                    return
                upstream.request(self.command, path, body, headers)
                response = upstream.getresponse()
            except (OSError, ValueError, http.client.HTTPException):
                upstream.close()
                self.send_error(502, "Could not reach the mTLS server")
                return
            try:
                self.send_response(response.status)
                if content_type := response.getheader("Content-Type"):
                    self.send_header("Content-Type", content_type)
                if response.length is not None:
                    self.send_header("Content-Length", str(response.length))
                self.end_headers()
                while chunk := response.read(65536):
                    self.wfile.write(chunk)
            except (OSError, http.client.HTTPException):
                # The client sees a truncated response if the upstream closes early.
                self.close_connection = True
            finally:
                upstream.close()

        # Handler names are dispatched by BaseHTTPRequestHandler.
        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _forward  # noqa: N815

    listener = ThreadingHTTPServer(("127.0.0.1", 0), RelayHandler)
    threading.Thread(target=listener.serve_forever, name="etebase-mtls", daemon=True).start()
    return listener, f"http://127.0.0.1:{listener.server_port}/{capability}/"
