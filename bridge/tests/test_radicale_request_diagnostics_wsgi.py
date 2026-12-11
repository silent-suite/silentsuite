"""Request and local-auth diagnostics at the real Radicale WSGI boundary.

Requests run through the bridge ``Application`` so every record is produced by
the pinned Radicale code itself and reaches the sink through the production
logger filter.
"""

import base64
import hashlib
import io
import logging
import sys
import time
from collections import OrderedDict
from unittest.mock import MagicMock

import pytest

from silentsuite_bridge import __main__ as bridge_main
from silentsuite_bridge import activity, config
from silentsuite_bridge.radicale import application as bridge_application
from silentsuite_bridge.radicale import storage as bridge_storage
from silentsuite_bridge.radicale.application import Application
from silentsuite_bridge.radicale.creds import Credentials

USER = "alice@example.test"
PASSWORD = "correct-test-password"
WRONG_PASSWORD = "wrong-marker-password"
PRINCIPAL_PATH = f"/principals/{USER}/"
REMOTE_ADDRESS = "198.51.100.77"
FORWARDED_FOR = "203.0.113.9"
USER_AGENT = "MarkerAgent/9.9 (MarkerDevice)"
COOKIE = "session=marker-cookie"
FAILURE_TEXT = "marker-failure for /marker-collection/marker-item.ics"
PROPFIND_FIELDS = "method=PROPFIND target=principal_alias level=0 client=other"
PROPFIND_RECEIVED = f"INFO DAV request received ({PROPFIND_FIELDS})"
PROPFIND_OK = f"INFO DAV request completed ({PROPFIND_FIELDS} body=empty responses=1 duration=under_1s status=207)"
PROPFIND_UNAUTHORIZED = f"INFO DAV request completed ({PROPFIND_FIELDS} duration=under_1s drain=none status=401)"


def _basic_auth(password):
    return "Basic " + base64.b64encode(f"{USER}:{password}".encode()).decode()


FORBIDDEN_FRAGMENTS = (
    USER,
    "alice",
    "example.test",
    PASSWORD,
    WRONG_PASSWORD,
    _basic_auth(PASSWORD).split(" ", 1)[1],
    _basic_auth(WRONG_PASSWORD).split(" ", 1)[1],
    "Basic",
    "principals",
    REMOTE_ADDRESS,
    FORWARDED_FOR,
    "MarkerAgent",
    "MarkerDevice",
    "marker",
    "depth",
    "seconds",
    "Traceback",
    "RuntimeError",
)


class _Sink(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records = []
        self.lines = []
        self.setFormatter(logging.Formatter("%(levelname)s %(message)s"))

    def emit(self, record):
        self.records.append(record)
        self.lines.extend(self.format(record).splitlines())


@pytest.fixture
def sink():
    loggers = [logging.getLogger(name) for name in ("radicale", "silentsuite-bridge.dav")]
    previous_levels = [logger.level for logger in loggers]
    handler = _Sink()
    for logger in loggers:
        logger.addHandler(handler)
        logger.setLevel(logging.DEBUG)
    try:
        yield handler
    finally:
        for logger, level in zip(loggers, previous_levels):
            logger.setLevel(level)
            logger.removeHandler(handler)


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setattr(activity, "_rows", OrderedDict())
    monkeypatch.setattr(activity, "_dropped_hour", None)
    credentials_file = str(tmp_path / "credentials.json")
    monkeypatch.setattr(config, "CREDS_FILE", credentials_file)
    monkeypatch.setattr(config, "DATABASE_FILE", str(tmp_path / "bridge.sqlite"))
    monkeypatch.setattr(config, "SETTINGS_FILE", str(tmp_path / "settings.json"))
    monkeypatch.setattr(config, "SERVER_HOSTS", "127.0.0.1:37358")
    monkeypatch.setattr(config, "SSL_ENABLED", False)
    monkeypatch.setattr(bridge_storage, "start_sync_thread", MagicMock())
    monkeypatch.setattr(bridge_storage, "etesync_for_user", MagicMock())
    monkeypatch.setattr(bridge_application, "monotonic", lambda: 10.0)
    credentials = Credentials(filename=credentials_file)
    credentials.set_etebase(USER, "fake-session", "https://server.test")
    credentials.set_password_hash(USER, hashlib.sha256(PASSWORD.encode()).hexdigest())
    credentials.save()
    return Application(bridge_main.build_radicale_configuration())


def _request(
    app, method="PROPFIND", authorization=None, path=PRINCIPAL_PATH, *,
    body=b"", depth="0", expect=None, content_length=None,
):
    captured = {}

    def start_response(status, headers):
        captured["status"] = status

    errors = io.StringIO()
    environ = {
        "REQUEST_METHOD": method,
        "PATH_INFO": path,
        "QUERY_STRING": "",
        "SCRIPT_NAME": "",
        "HTTP_HOST": "127.0.0.1:37358",
        "SERVER_NAME": "127.0.0.1",
        "SERVER_PORT": "37358",
        "SERVER_PROTOCOL": "HTTP/1.1",
        "REMOTE_ADDR": REMOTE_ADDRESS,
        "CONTENT_LENGTH": str(len(body) if content_length is None else content_length),
        "CONTENT_TYPE": "application/xml; charset=utf-8",
        "HTTP_USER_AGENT": USER_AGENT,
        "HTTP_X_FORWARDED_FOR": FORWARDED_FOR,
        "HTTP_COOKIE": COOKIE,
        "wsgi.version": (1, 0),
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(body),
        "wsgi.errors": errors,
        "wsgi.multithread": False,
        "wsgi.multiprocess": False,
        "wsgi.run_once": False,
    }
    if authorization is not None:
        environ["HTTP_AUTHORIZATION"] = authorization
    if depth is not None:
        environ["HTTP_DEPTH"] = depth
    if expect is not None:
        environ["HTTP_EXPECT"] = expect
    b"".join(app(environ, start_response))
    return captured["status"], errors.getvalue()


def _assert_private_values_absent(sink, errors):
    output = "\n".join(sink.lines) + "\n" + errors
    for fragment in FORBIDDEN_FRAGMENTS:
        assert fragment not in output
    for record in sink.records:
        assert record.args == ()
        assert record.exc_info is None
        assert record.exc_text is None
        assert record.stack_info is None


def _assert_in_order(lines, expected):
    position = 0
    for line in lines:
        if position < len(expected) and line == expected[position]:
            position += 1
    assert position == len(expected), lines


def test_authenticated_request_reports_arrival_auth_and_outcome(app, sink):
    status, errors = _request(app, authorization=_basic_auth(PASSWORD))

    assert status == "207 Multi-Status"
    _assert_in_order(
        sink.lines,
        [
            PROPFIND_RECEIVED,
            "INFO Local authentication succeeded",
            PROPFIND_OK,
        ],
    )
    _assert_private_values_absent(sink, errors)


def test_rejected_password_reports_fixed_failure_and_status(app, sink):
    status, errors = _request(app, authorization=_basic_auth(WRONG_PASSWORD))

    assert status == "401 Unauthorized"
    _assert_in_order(
        sink.lines,
        [
            PROPFIND_RECEIVED,
            "WARNING Local authentication failed",
            PROPFIND_UNAUTHORIZED,
        ],
    )
    assert "INFO Local authentication succeeded" not in sink.lines
    _assert_private_values_absent(sink, errors)


def test_anonymous_request_reports_no_auth_result(app, sink):
    status, errors = _request(app)

    assert status == "401 Unauthorized"
    _assert_in_order(sink.lines, [PROPFIND_RECEIVED, PROPFIND_UNAUTHORIZED])
    assert not [line for line in sink.lines if "Local authentication" in line]
    _assert_private_values_absent(sink, errors)


def test_same_process_auth_journey_reports_one_bounded_result_per_request(app, sink):
    # One application keeps the shipped Auth and its credential store across
    # requests, including the legacy-hash upgrade on the first valid login.
    journey = (
        (None, "401", None),
        (_basic_auth(PASSWORD), "207", "INFO Local authentication succeeded"),
        (_basic_auth(PASSWORD), "207", "INFO Local authentication succeeded"),
        (_basic_auth(WRONG_PASSWORD), "401", "WARNING Local authentication failed"),
        (_basic_auth(PASSWORD), "207", "INFO Local authentication succeeded"),
    )
    expected = []
    errors = ""
    for authorization, status_code, auth_line in journey:
        status, request_errors = _request(app, authorization=authorization)
        errors += request_errors
        assert status.split(" ", 1)[0] == status_code
        expected.append(PROPFIND_RECEIVED)
        if auth_line is not None:
            expected.append(auth_line)
        expected.append(PROPFIND_OK if status_code == "207" else PROPFIND_UNAUTHORIZED)

    assert [
        line
        for line in sink.lines
        if "DAV request" in line or "Local authentication" in line
    ] == expected
    _assert_private_values_absent(sink, errors)


@pytest.mark.parametrize("legacy", [False, True])
def test_dav_activity_from_a_request_cannot_follow_a_replaced_account(app, sink, monkeypatch, legacy):
    creds = Credentials()
    if legacy:
        creds.content["users"][USER].pop("reportGeneration")
        creds.save()
    before = creds.report_generation(USER)
    original = Application.do_PROPFIND

    def replace_before_reply(self, *args, **kwargs):
        evidence = activity.dav_request.get()
        assert evidence.owner == before
        assert evidence.legacy_owner is legacy
        replacement = Credentials()
        replacement.set_etebase(USER, "fake-session", "https://server.test")
        replacement.save()
        return original(self, *args, **kwargs)

    monkeypatch.setattr(Application, "do_PROPFIND", replace_before_reply)
    status, errors = _request(app, authorization=_basic_auth(PASSWORD))
    assert status == "207 Multi-Status"
    assert activity.snapshot(time.time(), "test") is None
    if before:
        assert before not in "\n".join(sink.lines) + errors
    _assert_private_values_absent(sink, errors)


def test_activity_dav_sign_in_uses_credentials_and_ignores_challenges(app):
    assert _request(app)[0] == "401 Unauthorized"
    assert activity.snapshot(time.time(), "test") is None
    empty = "Basic " + base64.b64encode(f"{USER}:".encode()).decode()
    assert _request(app, authorization=empty)[0] == "401 Unauthorized"
    assert activity.snapshot(time.time(), "test") is None
    assert _request(app, authorization=_basic_auth(WRONG_PASSWORD))[0] == "401 Unauthorized"
    assert _request(app, authorization=_basic_auth(PASSWORD))[0] == "207 Multi-Status"
    frozen = activity.snapshot(time.time(), "test")
    assert {row["code"] for row in frozen.payload["entries"]} == {
        "dav_sign_in_succeeded", "dav_sign_in_failed", "dav_other_discovery_responded",
    }


def test_dav_activity_tracks_an_encoded_principals_account(app):
    username = "private/team@example.test"
    creds = Credentials()
    creds.set_etebase(username, "fake-session", "https://server.test")
    creds.set_password_hash(username, hashlib.sha256(PASSWORD.encode()).hexdigest())
    creds.save()
    authorization = "Basic " + base64.b64encode(f"{username}:{PASSWORD}".encode()).decode()
    path = f"/principals/{config.dav_principal(username)}/"
    assert _request(app, authorization=authorization, path=path)[0] == "207 Multi-Status"
    frozen = activity.snapshot(time.time(), "test")
    assert frozen.owners == {creds.report_generation(username)}
    assert {row["code"] for row in frozen.payload["entries"]} == {
        "dav_sign_in_succeeded", "dav_other_discovery_responded",
    }


def test_dashboard_page_load_is_reported_as_a_dashboard_request(app, sink):
    status, errors = _request(app, method="GET", path="/.web/")

    status_code = status.split(" ", 1)[0]
    fields = "method=GET target=other level=0 client=other"
    _assert_in_order(
        sink.lines,
        [
            f"INFO Dashboard request received ({fields})",
            f"INFO Dashboard request completed ({fields} duration=under_1s status={status_code})",
        ],
    )
    assert not [line for line in sink.lines if "DAV request" in line]
    _request(app, method="GET", path="/")
    assert activity.snapshot(time.time(), "test") is None
    _assert_private_values_absent(sink, errors)


def test_unlisted_method_is_reported_without_its_name(app, sink):
    status, errors = _request(
        app, method="MARKERMETHOD", authorization=_basic_auth(PASSWORD)
    )

    assert status.split(" ", 1)[0] == "405"
    fields = "method=OTHER target=principal_alias level=0 client=other"
    _assert_in_order(
        sink.lines,
        [
            f"INFO DAV request received ({fields})",
            f"INFO DAV request completed ({fields} duration=under_1s status=405)",
        ],
    )
    _assert_private_values_absent(sink, errors)
    assert "MARKERMETHOD" not in "\n".join(sink.lines) + errors


def test_request_failure_reports_method_without_exception_text(
    app, sink, monkeypatch, caplog
):
    def fail(_path, _user):
        raise RuntimeError(FAILURE_TEXT)

    monkeypatch.setattr(bridge_application, "canonical_principal_alias_path", fail)
    clock = iter((10.0, 30.0))
    monkeypatch.setattr(bridge_application, "monotonic", clock.__next__)

    status, errors = _request(app, authorization=_basic_auth(PASSWORD))

    assert status.split(" ", 1)[0] == "500"
    _assert_in_order(
        sink.lines,
        [
            PROPFIND_RECEIVED,
            "INFO Local authentication succeeded",
            f"ERROR DAV request failed ({PROPFIND_FIELDS} duration=under_30s)",
        ],
    )
    _assert_private_values_absent(sink, errors)
    assert FAILURE_TEXT not in caplog.text
    assert "Traceback" not in caplog.text
    frozen = activity.snapshot(time.time(), "test")
    assert {row["code"] for row in frozen.payload["entries"]} == {
        "dav_other_discovery_failed", "dav_sign_in_succeeded",
    }


@pytest.mark.parametrize(
    ("path", "depth", "child", "target", "level", "form"),
    [
        ("/", "0", b"<d:prop><d:resourcetype/></d:prop>", "root", "0", "prop"),
        ("//./principals//", "1", b"<d:allprop/>", "principal_collection", "1", "allprop"),
        ("/principals/", None, b"<d:propname/>", "principal_collection", "none", "propname"),
        ("/principals/", "infinity", b"", "principal_collection", "all", "empty"),
        ("/principals/", "marker-level", b"<marker-element/>", "principal_collection", "other", "other"),
        (f"/{USER}/marker-collection/", "0", b"", "collection", "0", None),
        (f"/{USER}/marker-collection/marker-item.vcf", "0", b"", "item", "0", None),
    ],
)
def test_request_categories_use_only_fixed_values(app, sink, path, depth, child, target, level, form):
    body = b'<d:propfind xmlns:d="DAV:">' + child + b"</d:propfind>" if child else b""
    authorization = _basic_auth(PASSWORD) if form is not None else None
    _, errors = _request(app, path=path, depth=depth, body=body, authorization=authorization)

    fields = f"method=PROPFIND target={target} level={level} client=other"
    assert f"INFO DAV request received ({fields})" in sink.lines
    if form is not None:
        assert any(line.startswith(f"INFO DAV request completed ({fields} body={form} ") for line in sink.lines)
    _assert_private_values_absent(sink, errors)


@pytest.mark.parametrize(
    ("expect", "length_delta", "limit", "outcome"),
    [
        (None, 0, 100, "drained"),
        ("100-continue", 0, 100, "skipped_continue"),
        (None, 0, 1, "skipped_large"),
        (None, 1, 100, "none"),
    ],
)
def test_unauthorized_body_drain_reports_outcome(app, sink, monkeypatch, expect, length_delta, limit, outcome):
    body = b'<d:propfind xmlns:d="DAV:"><marker-element/></d:propfind>'
    monkeypatch.setattr(bridge_application, "_UNAUTHORIZED_BODY_DRAIN_LIMIT", limit)

    status, errors = _request(app, body=body, content_length=len(body) + length_delta, expect=expect)

    assert status == "401 Unauthorized"
    fields = f"{PROPFIND_FIELDS} duration=under_1s drain={outcome} status=401"
    assert f"INFO DAV request completed ({fields})" in sink.lines
    _assert_private_values_absent(sink, errors)


def test_exception_stack_and_extra_fields_never_reach_a_sink(sink):
    logger = logging.getLogger("radicale")
    try:
        raise RuntimeError(FAILURE_TEXT)
    except RuntimeError as error:
        logger.warning(
            "An exception occurred: %s",
            error,
            exc_info=sys.exc_info(),
            stack_info=True,
            extra={"marker_field": FAILURE_TEXT, "dav_path": PRINCIPAL_PATH},
        )
    logger.info(
        "%s request for %r%s received from %s%s",
        "GET",
        PRINCIPAL_PATH,
        "",
        REMOTE_ADDRESS,
        "",
        stack_info=True,
        extra={"marker_field": FAILURE_TEXT},
    )

    assert sink.lines == [
        "WARNING Radicale failure",
        "DEBUG Radicale diagnostic suppressed",
    ]
    for record in sink.records:
        assert not hasattr(record, "marker_field")
        assert not hasattr(record, "dav_path")
    _assert_private_values_absent(sink, "")
