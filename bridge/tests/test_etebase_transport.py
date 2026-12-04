import http.client
import os
import ssl
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import msgpack
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from silentsuite_bridge import etebase_transport
from tests.test_listener_isolation import _generate_localhost_certificate, _has_openssl


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
def test_relay_presents_client_identity_and_verifies_upstream(tmp_path):
    server_dir = tmp_path / "server"
    client_dir = tmp_path / "client"
    server_dir.mkdir()
    client_dir.mkdir()
    server_cert, server_key = _generate_localhost_certificate(server_dir)
    client_cert, client_key = _generate_localhost_certificate(client_dir)

    class SyncServer(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.connection.getpeercert()
            assert self.path == "/sync/api/v1/collection/list_multi/?limit=3"
            assert self.headers["Authorization"] == "Token fixture"
            assert self.rfile.read(int(self.headers["Content-Length"])) == b"fixture"
            self.send_response(201)
            self.send_header("Content-Type", "application/msgpack")
            self.end_headers()
            self.wfile.write(b"reply")

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), SyncServer)
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(server_cert, server_key)
    server_tls.load_verify_locations(cafile=client_cert)
    server_tls.verify_mode = ssl.CERT_REQUIRED
    upstream.socket = server_tls.wrap_socket(upstream.socket, server_side=True)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    listeners = [upstream]

    def request(tls, *, valid_path=True):
        relay, (relay_url, _) = etebase_transport._bind_relay(("127.0.0.1", upstream.server_port, "/sync"), tls)
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        listeners.append(relay)
        address = urlsplit(relay_url)
        path = address.path if valid_path else "/other/"
        connection = http.client.HTTPConnection(address.hostname, address.port, timeout=5)
        try:
            connection.request(
                "POST",
                path + "api/v1/collection/list_multi/?limit=3",
                b"fixture",
                {"Authorization": "Token fixture", "Content-Type": "application/msgpack"},
            )
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    try:
        tls = ssl.create_default_context(cafile=server_cert)
        assert request(tls)[0] == 502
        tls.load_cert_chain(client_cert, client_key)
        assert request(tls, valid_path=False)[0] == 404
        assert request(tls) == (201, b"reply")
        unknown_server = ssl.create_default_context(cafile=client_cert)
        unknown_server.load_cert_chain(client_cert, client_key)
        assert request(unknown_server)[0] == 502
    finally:
        for listener in reversed(listeners):
            listener.shutdown()
            listener.server_close()


def test_restore_never_retargets_legacy_session(monkeypatch):
    enrolled = "https://sync.example.test/sync/"
    other = "https://other.example.test/"

    def unexpected_relay(_url):
        pytest.fail("A legacy session must not be sent to a relay")

    monkeypatch.setattr(etebase_transport, "_relay", unexpected_relay)

    class Account:
        @staticmethod
        def restore(client, session, key):
            assert client == enrolled
            assert key is None
            return session  # The native SDK retains the endpoint in its own session.

    assert etebase_transport.restore(Account, lambda _, url: url, enrolled, other) == other


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
def test_real_sdk_signs_in_with_mtls_and_syncs_after_bridge_restart(tmp_path):
    server_dir, client_dir, data_dir = (tmp_path / name for name in ("server", "client", "data"))
    for directory in (server_dir, client_dir, data_dir):
        directory.mkdir()
    server_cert, server_key = _generate_localhost_certificate(server_dir)
    client_cert, client_key = _generate_localhost_certificate(client_dir)
    user = {}
    events = []
    errors = []
    username, password = "fixture@example.test", "fixture-password"

    class SyncServer(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            try:
                self.handle_etebase_request()
            except Exception as exc:
                errors.append(exc)
                self.send_error(500)

        def reply(self, body, status=200):
            payload = msgpack.packb(body, use_bin_type=True)
            self.send_response(status)
            self.send_header("Content-Type", "application/msgpack")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def handle_etebase_request(self):
            assert self.connection.getpeercert(binary_form=True) == ssl.PEM_cert_to_DER_cert(client_cert.read_text())
            host = self.headers["Host"]
            assert host == f"localhost:{self.server.server_port}"
            request = urlsplit(self.path)
            assert request.path.startswith("/sync/api/v1/")
            endpoint = request.path.removeprefix("/sync/api/v1/")
            body = msgpack.unpackb(self.rfile.read(int(self.headers["Content-Length"])), raw=False)
            events.append(endpoint)
            if endpoint == "authentication/login_challenge/":
                assert body == {"username": username}
                if not user:
                    return self.reply({"detail": "User not properly init"}, 401)
                user["challenge"] = os.urandom(32)
                return self.reply({"salt": user["salt"], "challenge": user["challenge"], "version": 1})
            if endpoint == "authentication/signup/":
                user.update(body)
            elif endpoint == "authentication/login/":
                Ed25519PublicKey.from_public_bytes(user["loginPubkey"]).verify(body["signature"], body["response"])
                assert msgpack.unpackb(body["response"], raw=False) == {
                    "username": username, "challenge": user.pop("challenge"), "host": "localhost", "action": "login",
                }
            elif endpoint == "collection/list_multi/":
                assert self.headers["Authorization"] == "Token fixture"
                return self.reply({"data": [], "done": True, "stoken": "fixture-stoken"})
            else:
                raise AssertionError(f"Unexpected operation: {endpoint}")
            return self.reply({
                "token": "fixture",
                "user": {
                    "username": username, "email": username,
                    "pubkey": user["pubkey"], "encryptedContent": user["encryptedContent"],
                },
            })

    with ThreadingHTTPServer(("127.0.0.1", 0), SyncServer) as upstream:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(server_cert, server_key)
        tls.load_verify_locations(cafile=client_cert)
        tls.verify_mode = ssl.CERT_REQUIRED
        upstream.socket = tls.wrap_socket(upstream.socket, server_side=True)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        server_url = f"https://localhost:{upstream.server_port}/sync/"
        env = {
            **os.environ,
            "SILENTSUITE_DATA_DIR": str(data_dir),
            "SILENTSUITE_BRIDGE_MTLS_SERVER_URL": server_url,
            "SILENTSUITE_BRIDGE_MTLS_CERT": str(client_cert),
            "SILENTSUITE_BRIDGE_MTLS_KEY": str(client_key),
            "SSL_CERT_FILE": str(server_cert),
            "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1",
            "HTTP_PROXY": "http://127.0.0.1:1", "http_proxy": "http://127.0.0.1:1",
            "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring",
        }

        def bridge(code):
            # conftest mocks Etebase in pytest. Each independent Bridge process
            # imports the installed native package and has its own relay.
            result = subprocess.run(
                [sys.executable, "-c", code, server_url, username, password],
                env=env, capture_output=True, text=True, timeout=45,
            )
            assert result.returncode == 0, (result.stderr, errors)

        try:
            # This extra assertion exercises the Linux SDK's real TLS error
            # path. Other native TLS backends can hide the server alert.
            if sys.platform.startswith("linux"):
                bridge("""
import os
import sys
from silentsuite_bridge.auth_browser import AuthenticationError, authenticate_and_store_account

url, username, password = sys.argv[1:]
os.environ.pop("SILENTSUITE_BRIDGE_MTLS_SERVER_URL")
for key in ("NO_PROXY", "no_proxy"):
    os.environ[key] = "localhost,127.0.0.1"
try:
    authenticate_and_store_account(username, password, url)
except AuthenticationError as exc:
    assert str(exc).startswith("This server requires a client certificate"), str(exc)
else:
    raise AssertionError("Certificate-free login was accepted")
""")
            assert not events
            bridge("""
import sys
from silentsuite_bridge.auth_browser import authenticate_and_store_account

url, username, password = sys.argv[1:]
# Provision a synthetic fixture account via the SDK's uninitialized-user
# flow, then do an actual signed login before persisting the tested session.
for _ in range(2):
    authenticate_and_store_account(username, password, url)
""")
            assert events[:4] == [
                "authentication/login_challenge/", "authentication/signup/",
                "authentication/login_challenge/", "authentication/login/",
            ]
            for _ in range(2):
                bridge("""
import sys
from etebase import Account, Client
from silentsuite_bridge.etebase_transport import restore
from silentsuite_bridge.local_cache import Etebase
from silentsuite_bridge.radicale.creds import Credentials

url, username, _ = sys.argv[1:]
creds = Credentials()
assert creds.get_server_url(username) == url
session = creds.get_etebase(username)
for other in (url.replace("localhost", "127.0.0.1"), url.replace("/sync/", "/other/")):
    try:
        restore(Account, Client, other, session)
    except ValueError as exc:
        assert "different server" in str(exc)
    else:
        raise AssertionError("Repointed session was accepted")
service = Etebase(username, session, url)
service.sync()
assert service.user.stoken == "fixture-stoken"
""")
            assert events[4:] == ["collection/list_multi/", "collection/list_multi/"]
            assert not errors
        finally:
            upstream.shutdown()
            thread.join()


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
def test_certificate_probe_sends_no_http_to_server(tmp_path, monkeypatch):
    cert, key = _generate_localhost_certificate(tmp_path)
    monkeypatch.setenv("SSL_CERT_FILE", str(cert))
    monkeypatch.setenv("no_proxy", "localhost")
    requests = []

    class SyncServer(BaseHTTPRequestHandler):
        def do_HEAD(self):  # noqa: N802
            requests.append(self.path)
            self.send_response(200)
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), SyncServer) as server:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            assert etebase_transport._probe_client_certificate(f"https://localhost:{server.server_port}/sync/") is None
            assert not requests
        finally:
            server.shutdown()
            thread.join()


def test_certificate_alert_does_not_confuse_server_trust_or_generic_handshake():
    reason = ssl.SSLError("test alert")
    reason.reason = "SSLV3_ALERT_BAD_CERTIFICATE"
    assert etebase_transport._certificate_alert(reason) == etebase_transport._CERT_REJECTED

    generic = ssl.SSLError("test alert")
    generic.reason = "SSLV3_ALERT_HANDSHAKE_FAILURE"
    assert etebase_transport._certificate_alert(generic) is None

    invalid_server = ssl.SSLCertVerificationError("untrusted server")
    invalid_server.reason = "CERTIFICATE_VERIFY_FAILED"
    assert etebase_transport._certificate_alert(invalid_server) is None
