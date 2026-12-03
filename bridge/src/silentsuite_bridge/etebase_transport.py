"""Outbound TLS client authentication for the Bridge's Etebase SDK.

The native SDK signs its URL hostname during login and may hold the GIL
during I/O. Use a single-origin HTTPS relay in a separate process. Only the
short-lived login process uses it as an HTTP proxy, so the SDK signs the
upstream hostname without making an unencrypted connection to that host.
"""

from __future__ import annotations

import http.client
import json
import multiprocessing
import os
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit, urlunsplit

from .tls import https_context

_LOCK = threading.Lock()
_transport = None
_MAX_BODY = 50 * 1024 * 1024
_TIMEOUT = 120
_HEADERS = ("Accept", "Authorization", "Content-Type", "User-Agent")
_SESSION_PREFIX = "bridge-mtls-v1:"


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


def _start_worker(target, *args):
    ctx = multiprocessing.get_context("spawn")
    receive, send = ctx.Pipe(duplex=False)
    process = ctx.Process(target=target, args=(send, *args), daemon=True)
    try:
        process.start()
    except BaseException:
        receive.close()
        raise
    finally:
        send.close()
    return process, receive


def _receive_worker(receive, timeout):
    with receive:
        if receive.poll(timeout):
            try:
                return receive.recv()
            except EOFError:
                pass
    raise ConnectionError("Bridge mTLS worker did not respond")


def _stop_worker(process):
    if process.is_alive():
        process.terminate()
    process.join()
    process.close()


def _relay(server_url):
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
        if _transport is not None:
            server, process, address = _transport
            if server == enrolled and process.is_alive():
                return address
            _stop_worker(process)
            _transport = None

        cert = os.environ.get("SILENTSUITE_BRIDGE_MTLS_CERT")
        key = os.environ.get("SILENTSUITE_BRIDGE_MTLS_KEY")
        if not cert or not key:
            raise ValueError("Set both SILENTSUITE_BRIDGE_MTLS_CERT and SILENTSUITE_BRIDGE_MTLS_KEY")
        # Require the SDK's regular requests to the local sync relay to bypass
        # system proxies. The isolated login worker sets its own proxy instead.
        no_proxy_values = [os.environ[name] for name in ("NO_PROXY", "no_proxy") if name in os.environ]
        if not no_proxy_values or any(
            "127.0.0.1" not in {host.strip() for host in value.split(",")} for value in no_proxy_values
        ):
            raise ValueError("Add 127.0.0.1 to NO_PROXY for Bridge mTLS")
        process, pipe = _start_worker(_relay_worker, enrolled, cert, key)
        try:
            address = _receive_worker(pipe, 15)
            if address is None:
                raise ValueError("Could not load the Bridge mTLS certificate and key or start the relay")
        except BaseException:
            _stop_worker(process)
            raise
        _transport = enrolled, process, address
        return address


def _relay_worker(send, enrolled, cert, key):
    with send:
        try:
            tls = https_context()
            tls.load_cert_chain(cert, key)
            listener, address = _bind_relay(enrolled, tls)
        except (OSError, ValueError):
            send.send(None)
            return
        send.send(address)
    with listener:
        listener.serve_forever()


def _login_worker(send, proxy, url, server_url, username, password):
    from etebase import Account, Client, etebase_python

    with send:
        # The URL is HTTP only between this SDK worker and its explicit local
        # proxy. The proxy checks the exact request target and uses verified mTLS.
        for key in list(os.environ):
            if key.lower() in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}:
                del os.environ[key]
        os.environ["HTTP_PROXY"] = proxy
        try:
            account = Account.login(Client("silentsuite-bridge", url), username, password)
            account.force_server_url(server_url)
            send.send(("ok", account.save(None)))
        except etebase_python.Error as exc:
            detail = str(exc)
            # Do not let SDK URLs, relay capabilities, or arbitrary remote
            # error text escape the isolated worker.
            if detail not in {"User not found", "Wrong password for user.", "Unauthorized", "NotFound"}:
                detail = "Temporary server error" if detail.startswith("error sending request") else "Sign-in failed"
            send.send(("error", detail))


def login_session(account_class, client_class, server_url, username, password):
    relay = _relay(server_url)
    if relay is None:
        return account_class.login(client_class("silentsuite-bridge", server_url), username, password).save(None)

    sync_url, login_url = relay
    proxy = urlunsplit(("http", urlsplit(sync_url).netloc, "", "", ""))
    process, pipe = _start_worker(_login_worker, proxy, login_url, server_url, username, password)
    try:
        result, session = _receive_worker(pipe, _TIMEOUT)
    finally:
        _stop_worker(process)
    if result != "ok":
        from etebase import etebase_python

        raise etebase_python.Error(session)

    # This provenance marker is written only after real SDK login and stores
    # its original server independently of the mutable account URL setting.
    return _SESSION_PREFIX + json.dumps([server_url, session], separators=(",", ":"))


def restore(account_class, client_class, server_url, session, *, offline=False):
    if not session.startswith(_SESSION_PREFIX):
        # The native SDK uses the URL embedded in older blobs; never redirect
        # those blobs to a certificate-enrolled server on the basis of metadata.
        return account_class.restore(client_class("silentsuite-bridge", server_url), session, None)

    original_url, sdk_session = json.loads(session[len(_SESSION_PREFIX):])
    if not _server_key(original_url) or _server_key(original_url) != _server_key(server_url):
        raise ValueError("The Bridge mTLS session belongs to a different server; sign in again")
    if offline:
        # Computing an invitation fingerprint is a local SDK operation.
        return account_class.restore(client_class("silentsuite-bridge", original_url), sdk_session, None)
    relay = _relay(original_url)
    if relay is None:
        raise ValueError("The original Bridge mTLS server is no longer enrolled; sign in again")
    account = account_class.restore(client_class("silentsuite-bridge", original_url), sdk_session, None)
    account.force_server_url(relay[0])
    return account


def _bind_relay(server, tls):
    hostname, port, base_path = server
    capability = secrets.token_urlsafe(32)
    login_capability = secrets.token_urlsafe(32)
    authority_host = f"[{hostname}]" if ":" in hostname else hostname.encode("idna").decode("ascii")
    login_authority = f"{authority_host}:{port}" if port != 80 else authority_host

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
            host = self.headers.get_all("Host")
            is_sync = (
                not request.scheme and not request.netloc
                and host == [f"127.0.0.1:{self.server.server_port}"]
                and secrets.compare_digest(token.encode(), capability.encode())
            )
            is_login = (
                request.scheme == "http" and request.netloc == login_authority
                and host == [login_authority]
                and secrets.compare_digest(token.encode(), login_capability.encode())
            )
            if (
                not (is_sync or is_login)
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
    return listener, (
        f"http://127.0.0.1:{listener.server_port}/{capability}/",
        f"http://{login_authority}/{login_capability}/",
    )
