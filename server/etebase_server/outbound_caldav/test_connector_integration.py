"""Opt-in Cal.diy interop across the real TLS, owner, DAV and native SDK routes."""

import json
import os
import re
import socket
import subprocess
import threading
import time
from collections import Counter
from pathlib import Path
from xml.etree import ElementTree as ET

import pytest

_REPOSITORY = Path(__file__).resolve().parents[3]
_DAV = "{DAV:}"
_CALDAV = "{urn:ietf:params:xml:ns:caldav}"
_REPORT = re.compile(rb"<(?:[\w.-]+:)?calendar-(multiget|query)(?=[\s>/])")
_MAX_TRACE = 128
_MAX_TRACE_BODY = 128 * 1024
_DAV_ERRORS = {
    _DAV + "need-privileges": "need-privileges",
    _CALDAV + "supported-calendar-data": "unsupported-calendar-data",
    _CALDAV + "supported-filter": "unsupported-filter",
    _CALDAV + "valid-calendar-data": "invalid-calendar-data",
    _CALDAV + "valid-calendar-object-resource": "invalid-calendar-object",
}


def _wire_status(element):
    match = re.match(r"HTTP/\S+ ([1-5]\d\d) ", element.text or "") if element is not None else None
    return int(match[1]) if match else "missing"


def _summarize_report(body):
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        return {"xml": "invalid"}
    if root.tag != _DAV + "multistatus":
        return {"xml": "unexpected-root"}
    rows = root.findall(_DAV + "response")
    row_statuses = Counter()
    prop_statuses = Counter()
    calendar_data_rows = 0
    for row in rows:
        row_statuses[_wire_status(row.find(_DAV + "status"))] += 1
        props = row.findall(_DAV + "propstat")
        for prop in props:
            prop_statuses[_wire_status(prop.find(_DAV + "status"))] += 1
        calendar_data_rows += any(
            _wire_status(prop.find(_DAV + "status")) == 200
            and prop.find(f"{_DAV}prop/{_CALDAV}calendar-data") is not None
            for prop in props
        )
    return {
        "rows": len(rows),
        "row_statuses": dict(row_statuses),
        "prop_statuses": dict(prop_statuses),
        "calendar_data_rows": calendar_data_rows,
    }


def _dav_target(path):
    if path == "/.well-known/caldav":
        return "well-known"
    parts = path.split("/")
    if parts[1:2] != ["outbound-caldav"]:
        return None
    if len(parts) >= 5 and parts[2] == "calendars":
        if parts[4] in ("full", "busy", "bookings"):
            return parts[4]
        if not parts[4]:
            return "home"
    return "principal" if parts[2:3] == ["principals"] else "discovery"


def _observe_dav(app, writes, trace):
    async def traced_app(scope, receive, send):
        method = scope.get("method")
        path = scope.get("path", "")
        target = _dav_target(path)
        if target is None or method not in ("OPTIONS", "PROPFIND", "REPORT", "HEAD", "GET", "PUT", "DELETE"):
            await app(scope, receive, send)
            return

        header_names = {name.lower() for name, _ in scope["headers"]}
        conditional = "match" if b"if-match" in header_names else (
            "none-match" if b"if-none-match" in header_names else "missing"
        )
        entry = {"method": method, "target": target, "status": "no-response"}
        if method in ("PUT", "DELETE"):
            entry["if_match"] = b"if-match" in header_names
            entry["if_none_match"] = b"if-none-match" in header_names
        if method == "PUT":
            entry["text_calendar"] = any(
                name.lower() == b"content-type" and value.split(b";", 1)[0].strip().lower() == b"text/calendar"
                for name, value in scope["headers"]
            )
        if len(trace) < _MAX_TRACE:
            trace.append(entry)
        request_prefix = bytearray()
        response_body = bytearray()
        response_overflow = False

        async def sample_request():
            message = await receive()
            if method == "REPORT":
                request_prefix.extend(message.get("body", b"")[: max(0, 512 - len(request_prefix))])
            return message

        async def sample_response(message):
            nonlocal response_overflow
            if message["type"] == "http.response.start":
                entry["status"] = message["status"]
                if message["status"] == 503:
                    entry["retry_after"] = any(name.lower() == b"retry-after" for name, _ in message["headers"])
                if method in ("PUT", "DELETE"):
                    parts = path.split("/")
                    if len(parts) == 6 and parts[1:3] == ["outbound-caldav", "calendars"]:
                        collection = target if target in ("full", "busy", "bookings") else "unexpected"
                        writes[(method, collection, conditional, message["status"])] += 1
            if (
                method == "REPORT" and entry["status"] == 207
                or method in ("REPORT", "PUT", "DELETE") and entry["status"] in (400, 403, 412, 415, 422)
            ) and message["type"] == "http.response.body":
                body = message.get("body", b"")
                if not response_overflow and len(response_body) + len(body) <= _MAX_TRACE_BODY:
                    response_body.extend(body)
                else:
                    response_overflow = True
            await send(message)

        try:
            await app(scope, sample_request, sample_response)
        finally:
            if method == "REPORT":
                report_kind = _REPORT.search(request_prefix)
                entry["report"] = report_kind[1].decode("ascii") if report_kind else "unknown"
                if entry["report"] == "multiget" and entry["status"] == 207:
                    entry["multistatus"] = (
                        {"xml": "over-limit"} if response_overflow else _summarize_report(response_body)
                    )
            if response_body and not response_overflow and entry["status"] in (400, 403, 412, 415, 422):
                try:
                    error = ET.fromstring(response_body)
                except ET.ParseError:
                    pass
                else:
                    if error.tag == _DAV + "error":
                        entry["reason"] = next(
                            (_DAV_ERRORS[child.tag] for child in error if child.tag in _DAV_ERRORS),
                            "other-dav-error",
                        )

    return traced_app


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
    trace = []

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        origin = f"https://127.0.0.1:{port}"
        settings.ALLOWED_HOSTS = ["127.0.0.1"]
        settings.ETEBASE_OUTBOUND_CALDAV_ENABLED = True
        settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
        settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = origin

        app = _observe_dav(create_application(), writes, trace)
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
            print("DAV trace", json.dumps(trace, separators=(",", ":")), flush=True)
            assert not thread.is_alive(), "Loopback TLS server failed to stop"

    # Record only methods, collection kinds, conditional header presence and statuses.
    # An adapter return value can conceal failed or entirely absent writes.
    assert writes == {
        ("PUT", "bookings", "none-match", 201): 1,
        ("PUT", "bookings", "match", 204): 1,
        ("DELETE", "bookings", "match", 204): 1,
        ("PUT", "busy", "none-match", 403): 2,
        ("PUT", "bookings", "none-match", 503): 2,
    }
