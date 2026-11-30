"""SilentSuite Bridge Radicale server adapters.

ListenerRegistry, bridge-owned server classes, and a request handler that
stamps loopback evidence into the WSGI environ so the dashboard gate can
authorize requests with bridge-owned facts: bound address, accepted local
address, and peer address.
"""

import logging
import re
import socket
import socketserver
import ssl
import threading
import time
import wsgiref.simple_server

from ..operator_output import address_detail_enabled

logger = logging.getLogger(__name__)


# ---------- Pinned originals captured once at module import ----------
# _assert_upstream uses these; never captured per serve call.

import radicale.server as _rs

_PINNED_ORIGINALS = {
    "Application": _rs.Application,
    "RequestHandler": _rs.RequestHandler,
    "ParallelHTTPServer": _rs.ParallelHTTPServer,
    "ParallelHTTPSServer": _rs.ParallelHTTPSServer,
}


def get_pinned_originals():
    return dict(_PINNED_ORIGINALS)


# ---------- evidence object ----------

class _ListenerEvidence:
    """Frozen evidence object stamped into WSGI environ for dashboard auth.

    Fields are set once at construction and cannot be reassigned: ``__slots__``
    plus ``__setattr__``/``__delattr__`` guards make the object effectively
    immutable so a lookalike mutable object cannot satisfy the gate by having
    its fields rewritten after the type check.
    """

    __slots__ = ("listener", "accepted_local", "peer", "ssl")

    def __init__(
        self,
        *,
        listener: tuple,
        accepted_local: tuple,
        peer: str,
        ssl: bool,
    ) -> None:
        object.__setattr__(self, "listener", listener)
        object.__setattr__(self, "accepted_local", accepted_local)
        object.__setattr__(self, "peer", peer)
        object.__setattr__(self, "ssl", ssl)

    def __setattr__(self, name, value):  # noqa: D401 - invariant guard
        raise AttributeError("ListenerEvidence is immutable")

    def __delattr__(self, name):  # noqa: D401 - invariant guard
        raise AttributeError("ListenerEvidence is immutable")


# ---------- registry with lifecycle ----------

class ListenerRegistry:
    """Lock-protected lifecycle-scoped record of bound and failed listeners.

    States:
      - NEVER  (__init__)
      - STARTED (reset() called)
      - STOPPED (mark_stopped() called; URLs become None)
    """

    _NEVER = 0
    _STARTED = 1
    _STOPPED = 2

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._bound: list[dict] = []
        self._failed_count = 0
        self._failed_binds: list[tuple] = []
        self._state = self._NEVER
        self._listeners: list = []

    # -- change notification --

    def add_listener(self, callback) -> None:
        """Register a callable invoked after every lifecycle or bind change.

        Callbacks run synchronously on the thread that changed the registry
        (the serving thread during bind, the wrapper on stop) and outside the
        registry lock, so a callback may read the registry. No thread is
        created. Exceptions are logged in bounded form and never propagate
        into the serve loop.
        """
        with self._lock:
            self._listeners.append(callback)

    def remove_listener(self, callback) -> None:
        with self._lock:
            self._listeners = [cb for cb in self._listeners if cb is not callback]

    def _notify(self) -> None:
        with self._lock:
            callbacks = list(self._listeners)
        for callback in callbacks:
            try:
                callback()
            except Exception as exc:
                logger.warning(
                    "Listener registry callback failed (%s)", type(exc).__name__
                )

    # -- lifecycle --

    def reset(self) -> None:
        with self._lock:
            self._bound.clear()
            self._failed_count = 0
            self._failed_binds.clear()
            self._state = self._STARTED
        self._notify()

    def mark_stopped(self) -> None:
        with self._lock:
            self._state = self._STOPPED
        self._notify()

    @property
    def is_started(self) -> bool:
        with self._lock:
            return self._state == self._STARTED

    @property
    def is_stopped(self) -> bool:
        with self._lock:
            return self._state == self._STOPPED

    # -- recording --

    def record_bound(self, server_address: tuple, family, ssl: bool) -> None:
        # server_address on IPv6 may be a 4-tuple (host, port, flowinfo, scope_id)
        host = server_address[0]
        port = server_address[1]
        with self._lock:
            self._bound.append(
                {"host": host, "port": port, "family": family, "ssl": ssl}
            )
        self._notify()

    def record_failed(self, error=None, port=None) -> None:
        """Count a failed listener; keep the bind errno and port when known."""
        with self._lock:
            self._failed_count += 1
            if error is not None:
                self._failed_binds.append((getattr(error, "errno", None), port))
        self._notify()

    # -- querying --

    def bound_listeners(self) -> list[dict]:
        with self._lock:
            return list(self._bound)

    def failed_count(self) -> int:
        with self._lock:
            return self._failed_count

    def failed_binds(self) -> list[tuple]:
        """Return ``(errno, port)`` for each failed listener constructor."""
        with self._lock:
            return list(self._failed_binds)

    def dashboard_url(self, ssl_enabled: bool) -> str | None:
        with self._lock:
            if self._state != self._STARTED:
                return None
            for entry in self._bound:
                if _is_loopback_literal(entry["host"]):
                    scheme = "https" if entry.get("ssl", ssl_enabled) else "http"
                    host = entry["host"]
                    if ":" in host and not host.startswith("["):
                        host = f"[{host}]"
                    return f"{scheme}://{host}:{entry['port']}/"
        return None

    def dav_base_url(self, ssl_enabled: bool) -> str | None:
        """Return a bound DAV base URL (scheme://host:port), or None.

        Prefers a loopback listener (so DAV URLs point at the same safe
        endpoint as the dashboard). When no loopback bound, returns the first
        non-wildcard bound remote literal so DAV clients on a private network
        get a usable literal endpoint. Wildcard binds are never returned: a
        client cannot dial ``0.0.0.0`` or ``::``. Returns None when serving
        has not started, was stopped, or no usable listener bound.
        """
        with self._lock:
            if self._state != self._STARTED:
                return None
            # Prefer loopback.
            for entry in self._bound:
                if _is_loopback_literal(entry["host"]):
                    return _entry_base_url(entry, ssl_enabled)
            # Then any non-wildcard remote literal.
            for entry in self._bound:
                if not _is_wildcard(entry["host"]):
                    return _entry_base_url(entry, ssl_enabled)
        return None


_module_registry = ListenerRegistry()


def get_registry() -> ListenerRegistry:
    return _module_registry


# ---------- helpers ----------

def _is_loopback_literal(host: str) -> bool:
    """Return true only for a numeric loopback IP (no hostname, no wildcard)."""
    from ipaddress import ip_address

    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


def _is_wildcard(host: str) -> bool:
    return host.strip() in {"", "0.0.0.0", "::", "*"}


def _entry_base_url(entry: dict, ssl_enabled: bool) -> str:
    """Build ``scheme://host:port`` from a registry bound-listener entry."""
    scheme = "https" if entry.get("ssl", ssl_enabled) else "http"
    host = entry["host"]
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{scheme}://{host}:{entry['port']}"


# ---------- marker classes ----------

class _BridgeServerTrait:
    """Shared marker for both bridge HTTP and HTTPS server subclasses."""


class _LoopbackLiteralServerName(wsgiref.simple_server.WSGIServer):
    """Name a numeric loopback bind after its literal instead of reverse DNS.

    Upstream ``http.server.HTTPServer.server_bind`` binds the socket
    (``TCPServer.server_bind``) and only then calls ``socket.getfqdn(host)``
    to fill ``server_name``, which ``WSGIServer.setup_environ`` copies into
    the base ``SERVER_NAME``. On a resolver with slow reverse lookups that
    can hold a desktop start for tens of seconds after the socket is bound.

    Mixed in after the upstream server class, so every override above it in
    the MRO (Radicale's own ``server_bind``) still runs first. For a numeric
    loopback literal this replaces only the HTTPServer step: the same
    ``TCPServer.server_bind``, then ``server_name`` set to the bound literal,
    ``server_port`` and the full ``setup_environ``. Any other host takes the
    upstream path unchanged.
    """

    def server_bind(self):
        if not _is_loopback_literal(self.server_address[0]):
            super().server_bind()
            return
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port
        self.setup_environ()


# ---------- server builders ----------

def _build_bridge_http_server_class(upstream_class, registry: ListenerRegistry, *, literal_loopback_name=False):
    """Create a bridge HTTP server subclass.

    ``literal_loopback_name`` (desktop only) mixes in
    ``_LoopbackLiteralServerName`` so a numeric loopback bind does not wait on
    reverse DNS. It applies only when the upstream class is a WSGIServer, the
    class the mixin specializes; otherwise the class is built as before.

    The upstream constructor (which performs ``server_bind``) is wrapped in a
    try/except so that an occupied port, activation failure, or any other
    ``OSError``/``RuntimeError`` from construction records a failure and
    re-raises so Radicale's bind loop continues to the next address (upstream
    catches ``OSError`` only; a ``RuntimeError`` propagates out of serve()).
    Recording happens around the constructor, not after it, because a failed
    constructor never populates ``server_address``. The ``address`` argument
    holds the requested host:port passed to the constructor, so the
    "Listener not bound:" line uses the requested address even though the
    constructor failed before binding.
    """

    bases = (upstream_class, _BridgeServerTrait)
    if literal_loopback_name and issubclass(upstream_class, wsgiref.simple_server.WSGIServer):
        bases = (upstream_class, _LoopbackLiteralServerName, _BridgeServerTrait)

    class _BridgeServer(*bases):
        def __init__(self, configuration, family, address, handler_class):
            try:
                super().__init__(configuration, family, address, handler_class)
            except (OSError, RuntimeError) as exc:
                registry.record_failed(exc, address[1])
                print_listener_not_bound(address, "HTTP")
                raise
            # After full construction: server_address is populated.
            registry.record_bound(self.server_address, self.address_family, ssl=False)
            _print_bound(self.server_address, ssl=False)

    return _BridgeServer


def _build_bridge_https_server_class(upstream_class, registry: ListenerRegistry):
    """Create a bridge HTTPS server subclass.

    Same constructor-failure handling as the HTTP subclass; TLS constructor
    failures (missing/unreadable cert/key, SSL context errors) are recorded
    and re-raised. Upstream catches ``OSError`` only; a ``RuntimeError`` from
    the TLS constructor propagates out of serve() rather than continuing the
    bind loop.
    """

    class _BridgeHTTPSServer(upstream_class, _BridgeServerTrait):
        def __init__(self, configuration, family, address, handler_class):
            try:
                super().__init__(configuration, family, address, handler_class)
            except (OSError, RuntimeError) as exc:
                registry.record_failed(exc, address[1])
                print_listener_not_bound(address, "HTTPS")
                raise
            # Per listener and per serve() run: never shared across listeners.
            self._tls_listener_kind = _listener_kind(self.server_address[0])
            self._tls_failure_limiter = _TlsFailureLimiter()
            registry.record_bound(self.server_address, self.address_family, ssl=True)
            _print_bound(self.server_address, ssl=True)

        def finish_request_locked(self, request, client_address):
            """Replace the pinned Radicale 3.2.3 handshake step.

            Upstream ``ParallelHTTPSServer.finish_request_locked`` runs
            ``do_handshake()``, routes any failure through ``handle_error``
            (a generic "request failed" line carrying the raw SSL message)
            and then calls ``shutdown_request``. This keeps the same
            handshake, ``Exception`` scope and cleanup, but reports one
            rate-limited closed-category line instead. Successful handshakes
            continue into the unchanged plain-HTTP request path
            (``ParallelHTTPServer.finish_request_locked``).
            """
            try:
                request.do_handshake()
            except Exception as exc:
                try:
                    _report_tls_handshake_failure(
                        self._tls_listener_kind, exc, self._tls_failure_limiter
                    )
                finally:
                    self.shutdown_request(request)
                return
            return super(upstream_class, self).finish_request_locked(
                request, client_address
            )

    return _BridgeHTTPSServer


# ---------- pre-HTTP TLS handshake failure diagnostics ----------

_TLS_LISTENER_KINDS = ("loopback", "remote", "wildcard")  # = _listener_kind()
_TLS_FAILURE_CATEGORIES = (
    "client_closed",
    "client_alert",
    "plaintext_http",
    "timeout",
    "unknown",
)
# Every line that can be emitted, generated once from closed sets. Nothing
# from the connection, exception message, peer or certificate is formatted in.
_TLS_FAILURE_LINES = {
    (kind, category): f"TLS handshake failed ({kind} listener; category={category})"
    for kind in _TLS_LISTENER_KINDS
    for category in _TLS_FAILURE_CATEGORIES
}
# OpenSSL reason codes (``SSLError.reason``), compared exactly.
_TLS_PLAINTEXT_REASONS = frozenset({"HTTP_REQUEST", "HTTPS_PROXY_REQUEST"})
_TLS_CLOSED_REASONS = frozenset({"UNEXPECTED_EOF_WHILE_READING"})
# Received-alert reason codes form fixed OpenSSL families.
_TLS_ALERT_REASON = re.compile(r"(?:SSLV3|TLSV1|TLSV13)_ALERT_[A-Z0-9_]{1,48}")
_TLS_FAILURE_BURST = 5
_TLS_FAILURE_WINDOW_SECONDS = 60.0


def _tls_failure_category(exc) -> str:
    """Map a handshake exception to a closed category from its type/reason code.

    The exception message is never consulted. Anything unrecognised is
    ``unknown``. A category describes what the listener saw, not which
    client failed or why it distrusted the certificate.
    """
    if isinstance(exc, socket.timeout):
        return "timeout"
    if isinstance(exc, (ssl.SSLEOFError, ssl.SSLZeroReturnError, ConnectionError)):
        return "client_closed"
    if isinstance(exc, ssl.SSLError):
        reason = getattr(exc, "reason", None)
        if type(reason) is str:
            if reason in _TLS_PLAINTEXT_REASONS:
                return "plaintext_http"
            if reason in _TLS_CLOSED_REASONS:
                return "client_closed"
            if _TLS_ALERT_REASON.fullmatch(reason):
                return "client_alert"
    return "unknown"


class _TlsFailureLimiter:
    """Fixed-window limiter with constant-size state; safe across threads."""

    __slots__ = ("_burst", "_window", "_clock", "_lock", "_window_start", "_count")

    def __init__(
        self,
        burst=_TLS_FAILURE_BURST,
        window_seconds=_TLS_FAILURE_WINDOW_SECONDS,
        clock=time.monotonic,
    ):
        self._burst = burst
        self._window = window_seconds
        self._clock = clock
        self._lock = threading.Lock()
        self._window_start = None
        self._count = 0

    def allow(self) -> bool:
        now = self._clock()
        with self._lock:
            if self._window_start is None or now - self._window_start >= self._window:
                self._window_start = now
                self._count = 0
            if self._count >= self._burst:
                return False
            self._count += 1
            return True


def _report_tls_handshake_failure(kind, exc, limiter) -> None:
    line = _TLS_FAILURE_LINES.get((kind, _tls_failure_category(exc)))
    if line is None:
        line = _TLS_FAILURE_LINES[("remote", "unknown")]
    if limiter.allow():
        logger.warning(line)


def _listener_kind(host) -> str:
    """Classify a numeric bind host as loopback, wildcard or remote."""
    if not isinstance(host, str):
        return "remote"
    if _is_loopback_literal(host):
        return "loopback"
    if _is_wildcard(host):
        return "wildcard"
    return "remote"


_LISTENER_ROLES = {
    "loopback": "DAV and dashboard, loopback only",
    "wildcard": "bind address, DAV only, dashboard denied; not a client URL",
    "remote": "remote DAV only, dashboard denied",
}


def _print_bound(server_address: tuple, ssl: bool) -> None:
    """Print one stdout Listening: line with role and dashboard status.

    server_address may be a 4-tuple on IPv6; we use [:2]. The bound address
    itself is printed only on an interactive operator channel or with the
    explicit detail opt-in (see ``operator_output``): launchd redirects stdout
    into a persistent log file and systemd keeps it in the journal, and those
    sinks must not retain private addresses, hostnames or ports.
    """
    host = server_address[0]
    port = server_address[1]
    scheme = "https" if ssl else "http"
    kind = _listener_kind(host)
    role = _LISTENER_ROLES[kind]

    if not address_detail_enabled():
        print(f"Listening: {kind} listener bound ({scheme}; {role})")
        return

    host_display = f"[{host}]" if (":" in host and not host.startswith("[")) else host
    if kind == "loopback":
        print(f"Listening: {scheme}://{host_display}:{port} ({role})")
    else:
        print(f"Listening: {host_display}:{port} ({role})")


def print_listener_not_bound(address: tuple, protocol: str) -> None:
    """Print one stdout Listener not bound: line for a failed constructor.

    ``address`` is the requested (host, port[, ...]) tuple handed to the server
    constructor; ``protocol`` is ``"HTTP"`` or ``"HTTPS"``. The requested
    address is printed only on an interactive channel or with the detail
    opt-in; otherwise the line carries only the listener kind and protocol.
    """
    host = address[0]
    port = address[1]
    kind = _listener_kind(host)
    if not address_detail_enabled():
        print(f"Listener not bound: {kind} listener ({protocol}; address withheld)")
        return
    host_display = (
        f"[{host}]" if (isinstance(host, str) and ":" in host and not host.startswith("[")) else host
    )
    print(f"Listener not bound: {host_display}:{port} ({protocol})")


def print_resolution_failed(spec: str) -> None:
    """Print one stdout resolution-failure line.

    The requested ``host:port`` spec is printed only on an interactive channel
    or with the detail opt-in.
    """
    if not address_detail_enabled():
        print("Listener address resolution failed: configured hostname (address withheld)")
        return
    print(f"Listener address resolution failed: {spec}")


# ---------- request handler mixin ----------

class BridgeRequestHandlerMixin:
    """Stamps loopback evidence into the WSGI environ.

    MUST be placed BEFORE the upstream RequestHandler in the MRO so its
    get_environ() is called first and the stamp is present.
    """

    def get_environ(self):
        environ = super().get_environ()
        server = getattr(self, "server", None)
        is_bridge = isinstance(server, _BridgeServerTrait)
        if not is_bridge:
            return environ
        try:
            listener = self.server.server_address[:2]
            accepted = self.request.getsockname()[:2]
            peer = self.client_address[0]

            # Strip IPv6 zone suffixes
            listener_host = listener[0]
            accepted_host = accepted[0]
            if isinstance(listener_host, str) and "%" in listener_host:
                listener_host = listener_host.split("%", 1)[0]
                listener = (listener_host, listener[1])
            if isinstance(accepted_host, str) and "%" in accepted_host:
                accepted_host = accepted_host.split("%", 1)[0]
                accepted = (accepted_host, accepted[1])
            if isinstance(peer, str) and "%" in peer:
                peer = peer.split("%", 1)[0]

            ssl_on = isinstance(self.connection, ssl.SSLSocket)
            environ["silentsuite_bridge.evidence"] = _ListenerEvidence(
                listener=listener,
                accepted_local=accepted,
                peer=peer,
                ssl=ssl_on,
            )
        except OSError:
            pass
        return environ
