"""Opt-in Cal.diy interop across the real TLS, owner, DAV and native SDK routes."""

import os
import socket
import subprocess
import threading
import time
from collections import Counter
from pathlib import Path

import pytest

_REPOSITORY = Path(__file__).resolve().parents[3]


@pytest.mark.skipif(
    os.environ.get("ETEBASE_RUN_CALDAV_CONNECTOR") != "1",
    reason="requires the isolated outbound CalDAV interop job",
)
def test_pinned_caldiy_scheduler(transactional_db, settings):
    import uvicorn

    from etebase_server.fastapi.main import create_application

    prepared = Path(os.environ["CALDAV_CONNECTOR_PREPARED"])
    certificate = Path(os.environ["CALDAV_CONNECTOR_CERTIFICATE"])
    private_key = Path(os.environ["CALDAV_CONNECTOR_KEY"])

    writes = Counter()

    def observe_writes(app):
        async def traced_app(scope, receive, send):
            method = scope.get("method")
            parts = scope.get("path", "").split("/")
            if method not in ("PUT", "DELETE") or len(parts) != 6 or parts[1:3] != ["outbound-caldav", "calendars"]:
                await app(scope, receive, send)
                return

            collection = parts[4] if parts[4] in ("full", "busy", "bookings") else "unexpected"

            async def trace(send_message):
                if send_message["type"] == "http.response.start":
                    header_names = {name.lower() for name, _ in scope["headers"]}
                    conditional = "match" if b"if-match" in header_names else (
                        "none-match" if b"if-none-match" in header_names else "missing"
                    )
                    writes[(method, collection, conditional, send_message["status"])] += 1
                await send(send_message)

            await app(scope, receive, trace)

        return traced_app

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        origin = f"https://127.0.0.1:{port}"
        settings.ALLOWED_HOSTS = ["127.0.0.1"]
        settings.ETEBASE_OUTBOUND_CALDAV_ENABLED = True
        settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
        settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = origin

        app = observe_writes(create_application())
        server = uvicorn.Server(
            uvicorn.Config(
                app,
                host="127.0.0.1",
                port=port,
                ssl_certfile=str(certificate),
                ssl_keyfile=str(private_key),
                proxy_headers=False,
                access_log=False,
                timeout_graceful_shutdown=3,
            )
        )
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 10
            while not server.started and thread.is_alive() and time.monotonic() < deadline:
                time.sleep(0.01)
            assert server.started, "Loopback TLS server failed to start"
            result = subprocess.run(
                [
                    "node",
                    "--enable-source-maps",
                    str(prepared / "run-adapter.mjs"),
                    str(_REPOSITORY),
                    str(prepared / "caldiy"),
                    origin,
                ],
                check=False,
                timeout=110,
                env={
                    "PATH": os.environ["PATH"],
                    "NODE_EXTRA_CA_CERTS": str(certificate),
                    "TZ": "UTC",
                },
            )
            assert result.returncode == 0, "Pinned Cal.diy scenario failed"
        finally:
            server.should_exit = True
            thread.join(timeout=8)
            assert not thread.is_alive(), "Loopback TLS server failed to stop"

    # Record only methods, collection kinds, conditional header presence and statuses.
    # An adapter return value can conceal failed or entirely absent writes.
    assert writes == {
        ("PUT", "bookings", "none-match", 201): 4,
        ("PUT", "bookings", "match", 204): 2,
        ("DELETE", "bookings", "match", 204): 3,
        ("PUT", "busy", "none-match", 403): 2,
        ("PUT", "bookings", "none-match", 409): 2,
        ("PUT", "bookings", "none-match", 503): 1,
    }
