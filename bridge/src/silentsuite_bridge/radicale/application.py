"""Narrow Radicale application compatibility adapters."""

import logging
import re
import sqlite3
from contextvars import ContextVar
from functools import wraps
from http import HTTPStatus
from time import monotonic
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET

import peewee as pw

from radicale.app import Application as RadicaleApplication
from radicale import httputils, pathutils

from .. import activity, config, external_dav
from ..local_cache import DoesNotExist, resolve_dav_collection_uid
from ..privacy_logging import bounded_exception_class, bounded_identifier
from .etesync_cache import etesync_for_user
from .storage import CollectionDeleteNotAllowed

_MAX_DIAGNOSTIC_LENGTH = 320
_BUSY_MESSAGE = "Local cache is busy; retry the request.\n"
_request_logger = logging.getLogger("silentsuite-bridge.dav")
_request_diagnostics: ContextVar[dict[str, str] | None] = ContextVar(
    "bridge_dav_request_diagnostics", default=None
)
_HIDDEN_DISCOVERY_PROPERTIES = frozenset({
    "{http://radicale.org/ns/}version",
    "{urn:ietf:params:xml:ns:caldav}max-resource-size",
})


def _sqlite_busy(error):
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        code = getattr(error, "sqlite_errorcode", None)
        if isinstance(code, int) and code & 255 in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
            return True
        error = error.__cause__ or error.__context__
    return False


def _busy_response(environ):
    body = _BUSY_MESSAGE.encode()
    return (
        "503 Service Unavailable",
        [("Content-Type", "text/plain; charset=utf-8"),
         ("Content-Length", str(len(body))), ("Retry-After", "1")],
        [] if environ.get("REQUEST_METHOD") == "HEAD" else [body],
    )


def _with_dav_error_response(handler):
    # Radicale catches exceptions from DAV method handlers before returning
    # to the WSGI adapter. Translate contention inside that dispatch boundary.
    @wraps(handler)
    def handle(*args, **kwargs):
        try:
            return handler(*args, **kwargs)
        except external_dav.DavResult as result:
            return HTTPStatus(result.status), {}, None, None
        except (pw.OperationalError, sqlite3.OperationalError) as exc:
            if not _sqlite_busy(exc):
                raise
            return (
                HTTPStatus.SERVICE_UNAVAILABLE,
                {"Content-Type": "text/plain; charset=utf-8", "Retry-After": "1"},
                _BUSY_MESSAGE,
                None,
            )
    return handle


def _safe_exception_diagnostic(exc_info):
    """Return an exception class and product-owned frame without private values."""
    if not exc_info or not exc_info[0]:
        return "Radicale server request failed"

    exception = exc_info[1] if len(exc_info) > 1 else None
    exception_class = (
        bounded_exception_class(exception)
        if exception is not None
        else bounded_identifier(getattr(exc_info[0], "__name__", None))
    )

    product_origin = None
    traceback = exc_info[2]
    while traceback is not None:
        filename = str(traceback.tb_frame.f_code.co_filename).replace("\\", "/")
        marker = "silentsuite_bridge/"
        if marker in filename:
            relative_path = filename.rsplit(marker, 1)[1]
            function = traceback.tb_frame.f_code.co_name
            if (
                len(relative_path) <= 160
                and len(function) <= 64
                and re.fullmatch(r"[A-Za-z0-9_./-]+", relative_path)
                and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", function)
            ):
                product_origin = (
                    f"{relative_path}:{traceback.tb_lineno} in {function}"
                )
        traceback = traceback.tb_next

    if product_origin:
        diagnostic = (
            "Radicale server request failed "
            f"({exception_class} at {product_origin})"
        )
        if len(diagnostic) <= _MAX_DIAGNOSTIC_LENGTH:
            return diagnostic
    return f"Radicale server request failed ({exception_class})"


def _safe_put_diagnostic(template, exc_info):
    """Classify a fixed Radicale PUT stage without retaining request values."""
    stage = "processing"
    for candidate in (
        "read_request_body",
        "read_components",
        "prepare",
        "create_collection",
        "upload",
    ):
        if f"({candidate})" in template:
            stage = candidate
            break
    exception_diagnostic = _safe_exception_diagnostic(exc_info)
    suffix = exception_diagnostic.removeprefix("Radicale server request failed")
    diagnostic = f"Radicale PUT rejected during {stage}{suffix}"
    if len(diagnostic) <= _MAX_DIAGNOSTIC_LENGTH:
        return diagnostic
    return f"Radicale PUT rejected during {stage}"


# Only recognized Radicale request templates can produce diagnostic events.
_REQUEST_LOG_ORIGIN = "/radicale/app/__init__.py"
_REQUEST_ARRIVAL = "%s request for %r%s received from %s%s"
_REQUEST_OUTCOME = "%s response status for %r%s in %.3f seconds: %s"
_REQUEST_FAILURE = "An exception occurred during %s request on %r: %s"
_LOGIN_SUCCEEDED = "Successful login: %r"
_LOGIN_SUCCEEDED_MAPPED = "Successful login: %r -> %r"
_LOGIN_FAILED = "Failed login attempt from %s: %r"
_LOGIN_SUCCEEDED_WITH_TYPE = "Successful login: %r (%s)"
_LOGIN_SUCCEEDED_MAPPED_WITH_TYPE = "Successful login: %r -> %r (%s)"
_LOGIN_FAILED_WITH_TYPE = "Failed login attempt from %s: %r (%s)"
_LOGIN_REFUSED = "Refused unsafe username: %r"
_DAV_METHODS = frozenset(
    {
        "DELETE",
        "GET",
        "HEAD",
        "MKCALENDAR",
        "MKCOL",
        "MOVE",
        "OPTIONS",
        "POST",
        "PROPFIND",
        "PROPPATCH",
        "PUT",
        "REPORT",
    }
)
_STATUS_TEXT = re.compile(r"([1-5][0-9]{2}) [A-Za-z][A-Za-z' -]{0,63}")


def _method_category(method):
    if type(method) is str and method in _DAV_METHODS:
        return method
    return "OTHER"


# Request diagnostics retain only fixed categories, never path segments, header
# values, XML content, exact counts, or timings.
_PROPFIND_BODY_CATEGORIES = {
    "{DAV:}prop": "prop",
    "{DAV:}allprop": "allprop",
    "{DAV:}propname": "propname",
}
_REPORT_CATEGORIES = {
    "{DAV:}sync-collection": "sync_collection",
    "{urn:ietf:params:xml:ns:carddav}addressbook-multiget": "addressbook_multiget",
    "{urn:ietf:params:xml:ns:carddav}addressbook-query": "addressbook_query",
    "{urn:ietf:params:xml:ns:caldav}calendar-multiget": "calendar_multiget",
    "{urn:ietf:params:xml:ns:caldav}calendar-query": "calendar_query",
}
_RESOURCE_TYPE_PROPERTY = "{DAV:}propstat/{DAV:}prop/{DAV:}resourcetype"
_ADDRESSBOOK_TYPE = "{urn:ietf:params:xml:ns:carddav}addressbook"


def _request_target(unsafe_path):
    path = pathutils.sanitize_path(unsafe_path).rstrip("/")
    if not path:
        return "root"
    if path.endswith(("/.well-known/carddav", "/.well-known/caldav")):
        return "well_known"
    parts = path[1:].split("/")
    if parts[0] == "principals":
        return {1: "principal_collection", 2: "principal_alias"}.get(len(parts), "other")
    if parts[0] == ".web" or ".well-known" in parts:
        return "other"
    return {1: "home", 2: "collection", 3: "item"}.get(len(parts), "other")


def _depth_category(environ):
    return {None: "none", "0": "0", "1": "1", "infinity": "all"}.get(
        environ.get("HTTP_DEPTH"), "other"
    )


def _client_category(environ):
    agent = environ.get("HTTP_USER_AGENT", "")
    if "AddressBookCore" in agent:
        return "apple_contacts"
    if "accountsd" in agent:
        return "apple_accounts"
    if "CalendarAgent" in agent:
        return "apple_calendar"
    if "dataaccessd" in agent:
        return "apple_sync"
    return "other"


def _duration_bucket(seconds):
    if seconds < 1:
        return "under_1s"
    if seconds < 10:
        return "under_10s"
    if seconds < 30:
        return "under_30s"
    return "over_30s"


def _count_bucket(count):
    if count <= 1:
        return "0" if count == 0 else "1"
    return "2_to_10" if count <= 10 else "over_10"


def _status_category(status_text):
    if type(status_text) is str:
        match = _STATUS_TEXT.fullmatch(status_text)
        if match:
            return match.group(1)
    return "unknown"


def _all_text(values):
    return all(type(value) is str for value in values)


def _request_kind(method, unsafe_path):
    """Name the bridge dashboard apart from DAV; the path itself is never kept."""
    path = pathutils.sanitize_path(unsafe_path)
    if path == "/.web" or path.startswith("/.web/"):
        return "Dashboard"
    # Radicale answers GET/HEAD on the root with a redirect to the dashboard.
    if path == "/" and _method_category(method) in {"GET", "HEAD"}:
        return "Dashboard"
    return "DAV"


def _request_diagnostic(record):
    """Return a fixed request/auth diagnostic, or None to keep it suppressed."""
    template = record.msg
    args = record.args
    if type(template) is not str or type(args) is not tuple:
        return None
    level = record.levelno
    count = len(args)
    if template == _REQUEST_ARRIVAL:
        if level == logging.INFO and count == 5 and _all_text(args[1:]):
            return (
                f"{_request_kind(args[0], args[1])} request received "
                f"(method={_method_category(args[0])})"
            )
    elif template == _REQUEST_OUTCOME:
        if (
            level == logging.INFO
            and count == 5
            and _all_text(args[1:3])
            and type(args[3]) is float
        ):
            return (
                f"{_request_kind(args[0], args[1])} request completed "
                f"(method={_method_category(args[0])} "
                f"status={_status_category(args[4])})"
            )
    elif template == _REQUEST_FAILURE:
        if (
            level == logging.ERROR
            and count == 3
            and type(args[1]) is str
            and isinstance(args[2], BaseException)
        ):
            return (
                f"{_request_kind(args[0], args[1])} request failed "
                f"(method={_method_category(args[0])})"
            )
    elif template == _LOGIN_SUCCEEDED:
        if level == logging.INFO and count == 1 and _all_text(args):
            return "Local authentication succeeded"
    elif template == _LOGIN_SUCCEEDED_MAPPED:
        if level == logging.INFO and count == 2 and _all_text(args):
            return "Local authentication succeeded"
    elif template == _LOGIN_FAILED:
        if level == logging.WARNING and count == 2 and _all_text(args):
            return "Local authentication failed"
    elif template == _LOGIN_SUCCEEDED_WITH_TYPE:
        if level == logging.INFO and count == 2 and _all_text(args):
            return "Local authentication succeeded"
    elif template == _LOGIN_SUCCEEDED_MAPPED_WITH_TYPE:
        if level == logging.INFO and count == 3 and _all_text(args):
            return "Local authentication succeeded"
    elif template == _LOGIN_FAILED_WITH_TYPE:
        if level == logging.WARNING and count == 3 and _all_text(args):
            return "Local authentication failed"
    elif template == _LOGIN_REFUSED:
        if level == logging.INFO and count == 1 and _all_text(args):
            return "Local authentication refused"
    return None


# Placeholders for records whose content is withheld. They carry no detail, so
# below WARNING they are shown only when the bridge runs at DEBUG level.
_SUPPRESSED_PLACEHOLDERS = frozenset(
    {
        "Radicale diagnostic suppressed",
        "Radicale item diagnostic suppressed",
        "Radicale server diagnostic suppressed",
    }
)

_expected_record_fields = [None, frozenset()]


def _drop_unexpected_record_fields(record):
    """Remove caller-supplied ``extra`` attributes a sink could format."""
    factory = logging.getLogRecordFactory()
    if _expected_record_fields[0] is not factory:
        try:
            template = factory("radicale", logging.INFO, "", 0, "", (), None)
        except Exception:
            template = logging.LogRecord("radicale", logging.INFO, "", 0, "", (), None)
        _expected_record_fields[1] = frozenset(vars(template)) | {
            "message",
            "asctime",
        }
        _expected_record_fields[0] = factory
    for field in set(vars(record)) - _expected_record_fields[1]:
        record.__dict__.pop(field, None)


class _DavDiagnosticRedactionFilter(logging.Filter):
    """Remove DAV payloads, identifiers, tokens, and exception chains."""

    def filter(self, record):
        self._redact(record)
        record.args = ()
        record.exc_info = None
        record.exc_text = None
        record.stack_info = None
        _drop_unexpected_record_fields(record)
        if record.msg in _SUPPRESSED_PLACEHOLDERS and record.levelno < logging.WARNING:
            record.levelno = logging.DEBUG
            record.levelname = logging.getLevelName(logging.DEBUG)
            return logging.getLogger(record.name).isEnabledFor(logging.DEBUG)
        return True

    def _redact(self, record):
        template = str(record.msg)
        normalized_path = "/" + str(record.pathname).replace("\\", "/").lstrip("/")
        request_diagnostic = (
            _request_diagnostic(record)
            if normalized_path.endswith(_REQUEST_LOG_ORIGIN)
            and "/silentsuite_bridge/" not in normalized_path
            else None
        )
        if request_diagnostic is not None:
            record.msg = request_diagnostic
        elif "/radicale/server.py" in normalized_path:
            if template in {
                "Starting Radicale",
                "Radicale server ready",
                "Stopping Radicale",
            }:
                record.msg = template
            elif template.startswith("Listening on "):
                record.msg = "Radicale listener started"
            elif template.startswith("cannot create server socket on "):
                record.msg = "Radicale listener bind failed"
            elif template.startswith("cannot retrieve IPv4 or IPv6 address of "):
                record.msg = "Radicale listener address resolution failed"
            elif record.exc_info or "during request" in template:
                record.msg = _safe_exception_diagnostic(record.exc_info)
            elif record.levelno >= logging.ERROR:
                record.msg = "Radicale server failure"
            else:
                record.msg = "Radicale server diagnostic suppressed"
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        elif "/radicale/item/" in normalized_path:
            record.msg = "Radicale item diagnostic suppressed"
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        elif (
            "/radicale/app/put.py" in normalized_path
            and template.startswith("Bad PUT request")
        ):
            record.msg = _safe_put_diagnostic(template, record.exc_info)
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        elif (
            "/radicale/app/" in normalized_path
            and "/silentsuite_bridge/" not in normalized_path
        ):
            record.msg = (
                "Radicale request was rejected"
                if record.levelno >= logging.WARNING
                else "Radicale diagnostic suppressed"
            )
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        elif template.startswith(("Request content (", "Response content (")):
            record.msg = "DAV XML diagnostic content suppressed"
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        elif template.startswith("Client provided sync token:"):
            record.msg = "Client provided a sync token"
            record.args = ()
        elif template.startswith("Client provided invalid sync token"):
            record.msg = "Client provided an invalid sync token"
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        else:
            record.msg = (
                "Radicale failure"
                if record.levelno >= logging.WARNING
                else "Radicale diagnostic suppressed"
            )
            record.args = ()
            record.exc_info = None
            record.exc_text = None
        return True


for _logger_name in (
    "radicale",
    "radicale.app",
    "radicale.item",
    "radicale.server",
):
    logging.getLogger(_logger_name).addFilter(_DavDiagnosticRedactionFilter())


class _RadicaleRootLogFilter(logging.Filter):
    def filter(self, record):
        # Radicale 3.9 logs a preformatted traceback to the root logger when a
        # DAV handler fails. The bounded request outcome covers this diagnostic.
        path = "/" + str(record.pathname).replace("\\", "/").lstrip("/")
        return not path.endswith(_REQUEST_LOG_ORIGIN)


logging.getLogger().addFilter(_RadicaleRootLogFilter())


def canonical_principal_alias_path(path: str, user: str) -> str:
    """Map an exact authenticated principal alias to its canonical DAV path."""
    if user and path == f"/principals/{user}/":
        return f"/{user}/"
    return path


# Radicale answers 401 before reading the request body, and its server closes
# the connection after every response. Closing a socket with unread body bytes
# makes the OS send a TCP reset, which can make a client lose the 401 challenge
# instead of retrying with credentials (Apple Contacts, issue #992). Reading a
# small unread body first lets the connection close cleanly.
_UNAUTHORIZED_BODY_DRAIN_LIMIT = 1024 * 1024
_BODY_DRAIN_CHUNK = 64 * 1024


class _TrackedRequestBody:
    """WSGI input wrapper that counts the body bytes the application read."""

    def __init__(self, stream):
        self._stream = stream
        self.consumed = 0

    def read(self, *args):
        data = self._stream.read(*args)
        self.consumed += len(data)
        req = external_dav.request.get()
        if req and req.method == "PUT" and self.consumed <= 1024 * 1024:
            # Pinned Radicale reads the PUT body once; retain its unmodified bytes.
            req.body = data if self.consumed == len(data) else None
        return data

    def readline(self, *args):
        data = self._stream.readline(*args)
        self.consumed += len(data)
        return data

    def readlines(self, *args):
        lines = self._stream.readlines(*args)
        self.consumed += sum(len(line) for line in lines)
        return lines

    def __iter__(self):
        return iter(self.readline, b"")


def _content_length(environ) -> int:
    try:
        return max(int(environ.get("CONTENT_LENGTH") or 0), 0)
    except ValueError:
        return 0


def _drain_unread_body(environ, body: _TrackedRequestBody) -> str:
    """Read the rest of a small request body; never past Content-Length."""
    if "100-continue" in str(environ.get("HTTP_EXPECT", "")).lower():
        # The client waits for "100 Continue" before sending the body.
        return "skipped_continue"
    remaining = _content_length(environ) - body.consumed
    if remaining <= 0:
        return "none"
    if remaining > _UNAUTHORIZED_BODY_DRAIN_LIMIT:
        return "skipped_large"
    try:
        while remaining > 0:
            chunk = body.read(min(remaining, _BODY_DRAIN_CHUNK))
            if not chunk:
                return "none"
            remaining -= len(chunk)
    except (OSError, ValueError):
        # A slow or vanished client only loses the clean close.
        return "none"
    return "drained"


def _collection_delete_denied(user, path):
    """Whether a DELETE of path would delete a whole collection this account does not administer,
    or a read-only one (shared read-only, or a Birthdays calendar).

    The sync server refuses the first kind and the Bridge never deletes the second, so it is
    answered with 403 before Radicale enumerates the collection. A path that does not resolve
    is left to Radicale.
    """
    parts = pathutils.strip_path(path).split("/")
    if not user or len(parts) != 2 or parts[0] != user or not parts[1]:
        return False
    account = config.dav_account(user)
    try:
        with etesync_for_user(account, exclusive=False) as (etesync, _):
            collection = etesync.get(resolve_dav_collection_uid(account, parts[1]))
            return not collection.is_admin or collection.read_only
    except (pw.OperationalError, sqlite3.OperationalError):
        raise
    except Exception:
        return False


class Application(RadicaleApplication):
    """Radicale application with macOS's same-account principal alias support."""

    def __call__(self, environ, start_response):
        # The built-in server parses Content-Length before dispatch to the dashboard.
        length = environ.get("CONTENT_LENGTH") or "0"
        try:
            if not length.isascii() or not length.isdecimal():
                raise ValueError
            int(length)
        except ValueError:
            body = b"Invalid Content-Length.\n"
            start_response(
                "400 Bad Request",
                [("Content-Type", "text/plain"), ("Content-Length", str(len(body)))],
            )
            return [] if environ.get("REQUEST_METHOD") == "HEAD" else [body]
        return super().__call__(environ, start_response)

    def _handle_request(self, environ):
        method = _method_category(environ.get("REQUEST_METHOD"))
        unsafe_path = environ.get("PATH_INFO", "")
        kind = _request_kind(method, unsafe_path)
        details = {
            "method": method,
            "target": _request_target(unsafe_path),
            "level": _depth_category(environ),
            "client": _client_category(environ),
        }
        fields = " ".join(f"{key}={value}" for key, value in details.items())
        _request_logger.info(f"{kind} request received ({fields})")
        body = None
        if environ.get("wsgi.input") is not None:
            body = _TrackedRequestBody(environ["wsgi.input"])
            environ["wsgi.input"] = body
        token = _request_diagnostics.set(details)
        evidence = None
        if kind == "DAV":
            target = None
            if details["target"] in {"collection", "item"}:
                # Only the requested collection counts, including the source of a MOVE.
                path = pathutils.sanitize_path(unsafe_path).strip("/")
                target = "/".join(path.split("/")[:2])
            evidence = activity.DavActivity(target_collection=target)
        activity_token = activity.dav_request.set(evidence)
        try:
            started = monotonic()
            response = super()._handle_request(environ)
        except external_dav.DavResult as result:
            status = HTTPStatus(result.status)
            response = f"{status.value} {status.phrase}", [("Content-Length", "0")], []
            # This synthesized response does not use Radicale's challenge drain.
            body = None
        except (pw.OperationalError, sqlite3.OperationalError) as exc:
            if not _sqlite_busy(exc):
                if evidence is not None:
                    activity.dav_outcome(evidence, method, "500")
                raise
            response = _busy_response(environ)
        except Exception:
            if evidence is not None:
                activity.dav_outcome(evidence, method, "500")
            raise
        finally:
            activity.dav_request.reset(activity_token)
            _request_diagnostics.reset(token)
        details["duration"] = _duration_bucket(monotonic() - started)
        if response[0].startswith("401 "):
            details["drain"] = _drain_unread_body(environ, body) if body is not None else "none"
        status = _status_category(response[0])
        if evidence is not None:
            activity.dav_outcome(evidence, method, status)
        if status != "500":
            details["status"] = status
        fields = " ".join(f"{key}={value}" for key, value in details.items())
        if status == "500":
            _request_logger.error(f"{kind} request failed ({fields})")
        else:
            _request_logger.info(f"{kind} request completed ({fields})")
        return response

    def __getattribute__(self, name):
        handler = super().__getattribute__(name)
        if name.startswith("do_") and name[3:] in _DAV_METHODS:
            return _with_dav_error_response(handler)
        return handler

    def _read_xml_request_body(self, environ, request_info):
        document = super()._read_xml_request_body(environ, request_info)
        details = _request_diagnostics.get()
        if details is not None:
            if details["method"] == "PROPFIND":
                if document is None:
                    details["body"] = "empty"
                elif document.tag == "{DAV:}propfind" and len(document):
                    details["body"] = _PROPFIND_BODY_CATEGORIES.get(document[0].tag, "other")
                else:
                    details["body"] = "other"
            elif details["method"] == "REPORT":
                details["report"] = _REPORT_CATEGORIES.get(
                    document.tag if document is not None else None, "other"
                )
        if (
            request_info.get("method") == "PROPFIND"
            and request_info.get("path", "").rstrip("/") == "/principals"
        ):
            request_info["bridge_principal_propfind"] = True
            request_info["bridge_explicit_properties"] = (
                document is not None and document.find("{DAV:}prop") is not None
            )
        return document

    def _xml_response(self, document, request_info):
        details = _request_diagnostics.get()
        if details is not None and document.tag == "{DAV:}multistatus":
            count_addressbooks = (
                details["method"] == "PROPFIND" and details["target"] in {"home", "root"}
            )
            returned_resource_types = False
            response_count = addressbook_count = 0
            for response in document.iterfind("{DAV:}response"):
                response_count += 1
                if count_addressbooks:
                    resource_type = response.find(_RESOURCE_TYPE_PROPERTY)
                    # A propname response can list resourcetype without a value.
                    if resource_type is not None and len(resource_type):
                        returned_resource_types = True
                        if resource_type.find(_ADDRESSBOOK_TYPE) is not None:
                            addressbook_count += 1
                if response_count > 10 and (not count_addressbooks or addressbook_count > 10):
                    break
            details["responses"] = _count_bucket(response_count)
            if returned_resource_types:
                details["addressbooks"] = _count_bucket(addressbook_count)
        if request_info.get("bridge_principal_propfind"):
            # Keep the static principal-discovery contract when Radicale
            # adds server metadata to PROPFIND responses.
            for response in document.findall("{DAV:}response"):
                hidden = []
                for propstat in response.findall("{DAV:}propstat"):
                    properties = propstat.find("{DAV:}prop")
                    if properties is None:
                        continue
                    removed = [prop for prop in properties if prop.tag in _HIDDEN_DISCOVERY_PROPERTIES]
                    for prop in removed:
                        hidden.append(prop.tag)
                        properties.remove(prop)
                    if removed and len(properties) == 0:
                        response.remove(propstat)
                if hidden and request_info["bridge_explicit_properties"]:
                    propstat = ET.SubElement(response, "{DAV:}propstat")
                    properties = ET.SubElement(propstat, "{DAV:}prop")
                    for tag in hidden:
                        ET.SubElement(properties, tag)
                    ET.SubElement(propstat, "{DAV:}status").text = "HTTP/1.1 404 Not Found"
        return super()._xml_response(document, request_info)

    def do_PUT(self, environ, base_prefix, path, user, *context):  # noqa: N802
        with external_dav.write_request("PUT", path, environ), self._storage.write_scope("PUT", path) as collection_headers:
            response = super().do_PUT(environ, base_prefix, path, user, *context)
        if collection_headers and response[0] == HTTPStatus.CREATED:
            # Radicale 3.9 otherwise echoes If-Match as the whole-collection ETag.
            return response[0], {**response[1], **collection_headers}, *response[2:]
        if response[0] == HTTPStatus.NO_CONTENT:
            return HTTPStatus.CREATED, *response[1:]
        return response

    def do_DELETE(self, environ, base_prefix, path, user, *context):  # noqa: N802
        if _collection_delete_denied(user, path):
            return httputils.NOT_ALLOWED
        try:
            with external_dav.write_request("DELETE", path, environ), self._storage.write_scope("DELETE", path):
                response = super().do_DELETE(environ, base_prefix, path, user, *context)
        except CollectionDeleteNotAllowed:
            # The role changed to non-admin during this request's own sync.
            return httputils.NOT_ALLOWED
        if response[0] == 404 and "HTTP_IF_MATCH" in environ:
            return httputils.PRECONDITION_FAILED
        return response

    def do_MOVE(self, environ, base_prefix, path, user, *context):  # noqa: N802
        destination = pathutils.sanitize_path(unquote(urlsplit(environ.get("HTTP_DESTINATION", "")).path))
        if (destination + "/").startswith(base_prefix + "/"):
            destination = destination[len(base_prefix):]
        for target in (path, destination):
            parts = pathutils.strip_path(target).split("/")
            if user and len(parts) >= 2 and parts[0] == user:
                account = config.dav_account(user)
                with etesync_for_user(account, exclusive=False) as (service, _):
                    try:
                        collection = service.get(resolve_dav_collection_uid(account, parts[1]))
                    except DoesNotExist:
                        continue
                    activity.note_dav_collection("/".join(parts[:2]), collection.col_type)
                    if collection.col_type == config.EXTERNAL_CALENDAR_TYPE:
                        return httputils.METHOD_NOT_ALLOWED
        return super().do_MOVE(environ, base_prefix, path, user, *context)

    def _collect_allowed_items(self, items, user, user_groups):
        # Radicale asks about the same parent rights once per child. A linked
        # rights check fetches the complete SDK inventory, so reuse that answer
        # only within this PROPFIND and narrow it with each resource's rights.
        permissions = {}
        for item in items:
            collection = getattr(item, "collection", None)
            view = getattr(collection, "external", None)
            if not isinstance(view, external_dav.ExternalDavView):
                yield from super()._collect_allowed_items((item,), user, user_groups)
                continue
            if collection.path not in permissions:
                allowed = next(super()._collect_allowed_items((item,), user, user_groups), None)
                permissions[collection.path] = allowed[1:] if allowed else ("", "")
            permission, raw_permissions = permissions[collection.path]
            if permission:
                if permission == "w" and not (view.can_write(item.href, "PUT") or view.can_write(item.href, "DELETE")):
                    permission = "r"
                    raw_permissions = raw_permissions.replace("w", "")
                yield item, permission, raw_permissions

    def do_PROPFIND(self, environ, base_prefix, path, user, *context):  # noqa: N802
        return super().do_PROPFIND(
            environ,
            base_prefix,
            canonical_principal_alias_path(path, user),
            user,
            *context,
        )
