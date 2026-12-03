import http.client
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import pytest
from etebase import Account as EtebaseAccount
from etebase import Client

from silentsuite_bridge import etebase_transport
from tests.test_listener_isolation import _generate_localhost_certificate, _has_openssl


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
def test_relay_presents_client_identity_and_verifies_upstream(tmp_path, monkeypatch):
    server_dir = tmp_path / "server"
    client_dir = tmp_path / "client"
    server_dir.mkdir()
    client_dir.mkdir()
    server_cert, server_key = _generate_localhost_certificate(server_dir)
    client_cert, client_key = _generate_localhost_certificate(client_dir)

    class SyncServer(BaseHTTPRequestHandler):
        def do_GET(self):
            assert self.connection.getpeercert()
            assert self.path == "/sync/api/v1/authentication/is_etebase/"
            self.send_response(200)
            self.end_headers()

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
        relay, relay_url = etebase_transport._start_relay(("127.0.0.1", upstream.server_port, "/sync"), tls)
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
        relay, relay_url = etebase_transport._start_relay(("127.0.0.1", upstream.server_port, "/sync"), tls)
        listeners.append(relay)
        monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
        monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
        monkeypatch.setenv("NO_PROXY", "127.0.0.1")
        monkeypatch.setenv("no_proxy", "127.0.0.1")
        assert EtebaseAccount.is_etebase_server(Client("test", relay_url))

        unknown_server = ssl.create_default_context(cafile=client_cert)
        unknown_server.load_cert_chain(client_cert, client_key)
        assert request(unknown_server)[0] == 502
    finally:
        for listener in reversed(listeners):
            listener.shutdown()
            listener.server_close()


def test_relay_does_not_replace_the_persisted_server_url(monkeypatch):
    enrolled = "https://sync.example.test/sync/"
    relay = "http://127.0.0.1:4321/capability/"
    monkeypatch.setattr(etebase_transport, "_relay_url", lambda url: relay if url == enrolled else None)

    class Account:
        def __init__(self, url):
            self.url = url

        @classmethod
        def login(cls, client, username, password):
            assert client == relay
            return cls(client)

        @classmethod
        def restore(cls, client, session, key):
            assert client == session
            return cls(session)

        def force_server_url(self, url):
            self.url = url

    def client(_agent, url):
        return url

    account = etebase_transport.login(Account, client, enrolled, "fixture", "fixture")
    assert account.url == enrolled
    assert etebase_transport.restore(Account, client, enrolled, account.url).url == relay
    other = "https://other.example.test/"
    assert etebase_transport.restore(Account, client, other, other).url == other
