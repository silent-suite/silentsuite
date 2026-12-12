"""Radicale storage backend for SilentSuite Bridge.

Bridges between Radicale's CalDAV/CardDAV engine and the Etebase
protocol via the local cache layer. This is the core translation
layer that makes standard CalDAV clients work with E2EE data.

Forked and adapted from etesync-dav (AGPL-3.0).
Original: https://github.com/etesync/etesync-dav
"""

import base64
import email.utils
import hashlib
import io
import logging
import posixpath
import re
import secrets
import threading
import time
import urllib.parse
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone

import peewee as pw
import vobject
from radicale import pathutils, xmlutils
from radicale.item import Item
from radicale.storage import (
    BaseCollection,
    BaseStorage,
    ComponentNotFoundError,
)

from .. import activity, birthdays, config, external_dav, sync_reports
from ..local_cache import (
    CollectionIntegrityError,
    DavUnresolvedItemsError,
    DoesNotExist,
    SessionSuperseded,
    dav_collection_state_hash,
    db,
    ensure_dav_href,
    is_safe_dav_href,
    is_session_refused,
    opaque_dav_href,
    record_dav_change,
    resolve_dav_collection_uid,
    dav_collection_path,
    retire_settled_tombstone,
)
from ..local_cache.models import (
    CollectionEntity,
    DavChange,
    DavRevision,
    DavSyncToken,
    HrefMapper,
    ItemEntity,
)
from ..privacy_logging import BoundedDiagnosticError, bounded_exception_class
from ..web import REAUTH_REQUIRED, log_sync_event, update_status
from .creds import CREDENTIALS_LOCK
from .etesync_cache import etesync_for_user, forget_etesync_user

logger = logging.getLogger("silentsuite-bridge.storage")
_DAV_SESSION_LOCK_TIMEOUT = 2.0


# --- Sync Thread ---

SYNC_MINIMUM = config.SYNC_MINIMUM
_GENERATION_STATUS_RETENTION = 100

# Global registry of sync threads keyed by username
_sync_threads = {}
_sync_threads_lock = threading.Lock()
_dav_token_locks = {}
_dav_token_locks_guard = threading.Lock()
_INVALID_SYNC_HISTORY = object()


def _dav_token_lock(collection_id):
    with _dav_token_locks_guard:
        return _dav_token_locks.setdefault(collection_id, threading.Lock())


class SyncThread(threading.Thread):
    """Background thread that periodically syncs with the Etebase server."""

    def __init__(self, user, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._force_sync = threading.Event()
        self._stop_sync = threading.Event()
        self._done_syncing = threading.Event()
        self._done_syncing.set()
        self._generation_condition = threading.Condition()
        self._report_lock = threading.RLock()
        self._visible_generation = 0
        self._next_generation = 0
        self._requested_generation = None
        self._active_generation = None
        self._generation_statuses = {}
        self._last_attempt_finished_at = None
        self.user = user
        self.last_sync = None
        self.interval = config.SYNC_INTERVAL
        # Progress tracking — etebase-py doesn't expose per-item hooks, so we
        # can only report "a sync is in flight" plus the last sync's duration.
        self.is_syncing = False
        self.sync_started_at = None
        self.last_sync_duration = None

    def force_sync(self, *, deadline=None, after_generation=None):
        owner = sync_reports.capture(self.user)
        with self._generation_condition:
            if self._stop_sync.is_set():
                self._next_generation += 1
                generation = self._next_generation
                self._generation_statuses[generation] = {
                    "generation": generation,
                    "state": "failed",
                    "started_at": None,
                    "completed_at": time.time(),
                    "error_code": "SyncStopped",
                    "deadline": deadline,
                }
                self._generation_condition.notify_all()
                return generation
            if (
                self._active_generation is not None
                and (
                    after_generation is None
                    or self._active_generation > after_generation
                )
            ):
                status = self._generation_statuses[self._active_generation]
                if deadline is not None and status.get("deadline") is None:
                    status["deadline"] = deadline
                return self._active_generation
            if (
                self._requested_generation is not None
                and (
                    after_generation is None
                    or self._requested_generation > after_generation
                )
            ):
                status = self._generation_statuses[self._requested_generation]
                if deadline is not None and status.get("deadline") is None:
                    status["deadline"] = deadline
                return self._requested_generation
            return self._queue_generation(owner, deadline)

    def _queue_generation(self, owner, deadline):
        """Queue a new generation while holding the generation condition."""
        self._next_generation += 1
        generation = self._next_generation
        self._requested_generation = generation
        self._generation_statuses[generation] = {
            "generation": generation,
            "_report_owner": owner,
            "state": "pending",
            "started_at": None,
            "completed_at": None,
            "error_code": None,
            "deadline": deadline,
        }
        self._force_sync.set()
        self._done_syncing.clear()
        return generation

    def stop(self):
        """Request a clean shutdown and wake any interval wait."""
        with self._generation_condition:
            self._stop_sync.set()
            stopped_at = time.time()
            generations = {
                generation
                for generation in (
                    self._active_generation,
                    self._requested_generation,
                )
                if generation is not None
            }
            for generation in generations:
                status = self._generation_statuses[generation]
                if status["state"] in {"pending", "running"}:
                    status.update({
                        "state": "failed",
                        "completed_at": stopped_at,
                        "error_code": "SyncStopped",
                    })
            self._requested_generation = None
            self._done_syncing.set()
            self._generation_condition.notify_all()
        self._force_sync.set()

    def request_sync(self):
        """Let a cached DAV read queue a sync when the worker is due."""
        with self._generation_condition:
            if not self._read_sync_due():
                return
        # Capture takes the credentials lock, which must precede the generation lock.
        owner = sync_reports.capture(self.user)
        with self._generation_condition:
            if self._read_sync_due():
                self._queue_generation(owner, deadline=None)
                logger.info("DAV read queued a background sync")

    def _read_sync_due(self):
        return (
            not self._stop_sync.is_set()
            and self._requested_generation is None
            and self._active_generation is None
            and (
                self._last_attempt_finished_at is None
                or time.monotonic() - self._last_attempt_finished_at >= SYNC_MINIMUM
            )
        )

    @property
    def forced_sync(self):
        return self._force_sync.is_set()

    def set_interval(self, seconds):
        """Update the sync interval. Takes effect after the current wait."""
        self.interval = seconds
        # Wake up the wait so the new interval applies immediately
        self._force_sync.set()

    def wait_for_sync(self, timeout=None):
        with self._generation_condition:
            generation = (
                self._requested_generation
                or self._active_generation
                or (self._next_generation if self._next_generation else None)
            )
        if generation is None:
            return True
        if not self.wait_for_generation(generation, timeout):
            return False
        status = self.generation_status(generation)
        if status["state"] == "failed":
            raise RuntimeError(status["error_code"] or "SyncFailure")
        return status["state"] == "succeeded"

    def generation_status(self, generation):
        return self.generation_status_for_handle(self.generation_handle(generation))

    def generation_handle(self, generation):
        """Return a stable in-process handle retained by dashboard requests."""
        with self._generation_condition:
            return self._generation_statuses.get(generation)

    def generation_status_for_handle(self, status):
        with self._report_lock:
            with self._generation_condition:
                snapshot = self._generation_status_snapshot(status)
                report = self._publish_timeout(status)
            self._persist_report(report)
            return snapshot

    def _generation_status_snapshot(self, status):
        if (
            status is not None
            and status["state"] in {"pending", "running"}
            and status.get("deadline") is not None
            and time.time() >= status["deadline"]
        ):
            status.update({
                "state": "timed_out",
                "completed_at": status["deadline"],
                "error_code": "SyncTimeout",
            })
        return {key: value for key, value in status.items() if not key.startswith("_")} if status is not None else None

    def wait_for_generation(self, generation, timeout=None):
        deadline = None if timeout is None else time.monotonic() + timeout
        with self._generation_condition:
            while True:
                status = self._generation_statuses.get(generation)
                if status is None:
                    return False
                self._generation_status_snapshot(status)
                if status["state"] in {"succeeded", "failed", "timed_out"}:
                    break
                caller_remaining = (
                    None if deadline is None else deadline - time.monotonic()
                )
                if caller_remaining is not None and caller_remaining <= 0:
                    return False
                remaining = caller_remaining
                if status.get("deadline") is not None:
                    wall_remaining = status["deadline"] - time.time()
                    if wall_remaining <= 0:
                        continue
                    remaining = (
                        wall_remaining
                        if remaining is None
                        else min(remaining, wall_remaining)
                    )
                self._generation_condition.wait(remaining)
        return True

    def _begin_generation(self):
        owner = sync_reports.capture(self.user)
        with self._generation_condition:
            self._force_sync.clear()
            generation = self._requested_generation
            if generation is None:
                self._next_generation += 1
                generation = self._next_generation
                self._generation_statuses[generation] = {
                    "generation": generation,
                    "_report_owner": owner,
                    "state": "pending",
                    "started_at": None,
                    "completed_at": None,
                    "error_code": None,
                    "deadline": None,
                }
            self._requested_generation = None
            self._active_generation = generation
            started_at = time.time()
            status = self._generation_statuses[generation]
            self._generation_status_snapshot(status)
            if status["state"] != "timed_out":
                status.update({
                    "state": "running",
                    "started_at": started_at,
                })
            self._done_syncing.clear()
            return generation, started_at

    def _complete_generation(self, generation, state, completed_at, error_code=None):
        with self._generation_condition:
            status = self._generation_statuses[generation]
            deadline = status.get("deadline")
            if status["state"] in {"succeeded", "failed", "timed_out"}:
                pass
            elif self._stop_sync.is_set():
                status.update({
                    "state": "failed",
                    "completed_at": completed_at,
                    "error_code": "SyncStopped",
                })
            elif deadline is not None and completed_at >= deadline:
                status.update({
                    "state": "timed_out",
                    "completed_at": deadline,
                    "error_code": "SyncTimeout",
                })
            else:
                status.update({
                    "state": state,
                    "completed_at": completed_at,
                    "error_code": error_code,
                })
            if self._requested_generation == generation:
                self._requested_generation = None
            if self._active_generation == generation:
                # The worker may finish after a dashboard waiter times out.
                self._last_attempt_finished_at = time.monotonic()
                self._active_generation = None
            if self._requested_generation is None:
                self._done_syncing.set()
            else:
                self._done_syncing.clear()
            self._generation_condition.notify_all()
            terminal = [
                key
                for key, value in self._generation_statuses.items()
                if value["state"] in {"succeeded", "failed", "timed_out"}
            ]
            for expired in terminal[:-_GENERATION_STATUS_RETENTION]:
                del self._generation_statuses[expired]

    def _persist_report(self, observation, *, recovered_services=(), recovered_start=None):
        if observation is not None:
            recorded = sync_reports.record(
                self.user, observation.owner, observation.at, observation.fields,
                recovered_services=recovered_services, recovered_start=recovered_start,
            )
            fields = observation.fields
            if fields["kind"] == "recovered":
                code = "sync_recovered" if recorded is True else "sync_completed"
            else:
                code = {
                    "reauth_required": "reauth_required",
                    "timeout": "sync_timed_out",
                    "stopped": "sync_stopped",
                }.get(fields["reason"])
                if code is None:
                    service = fields.get("service")
                    code = f"{service}_sync_failed" if service else "sync_failed"
            activity.observe(code, observation.owner.generation)

    def _publish_failure(self, status, report, message):
        if not self._stop_sync.is_set() and status["generation"] >= self._visible_generation:
            self._visible_generation = status["generation"]
            update_status("error", error=status["error_code"], account=self.user, sync_failure=report)
            log_sync_event("error", message)

    def _publish_timeout(self, status):
        if status is None or status["state"] != "timed_out" or status.get("_timeout_published"):
            return None
        status["_timeout_published"] = True
        report = self._terminal_report(status, "dashboard_wait", "timeout")
        self._publish_failure(status, report, "Sync timed out")
        return report

    def _publish_late_refusal(self, status, completed_at, started_at, stage, service, progress):
        owner = status.get("_report_owner")
        with CREDENTIALS_LOCK:
            if not sync_reports.generation_current(self.user, owner):
                return
            with self._generation_condition:
                if self._stop_sync.is_set() or status["generation"] < self._visible_generation:
                    return
                refusal = {
                    **status, "completed_at": completed_at, "started_at": started_at,
                    "error_code": REAUTH_REQUIRED,
                }
                report = self._terminal_report(
                    refusal, stage, "reauth_required", service=service, progress=progress,
                )
                self._publish_failure(refusal, report, "Sync failed")
        self._persist_report(report)

    def _terminal_report(self, status, stage, reason=None, **details):
        owner = status.get("_report_owner")
        if owner is None:
            return None
        at = status["completed_at"]
        fields = {"kind": "failed" if reason else "recovered", "stage": stage}
        if reason is not None:
            fields["reason"] = reason
        duration = sync_reports.duration_bucket(status["started_at"], at)
        if duration is not None:
            fields["duration"] = duration
        fields.update({key: value for key, value in details.items() if value is not None})
        try:
            sync_reports.validate_entry({**fields, "hours_ago": 0}, history=True)
        except ValueError:
            return None
        return sync_reports.Observation(owner, at, fields)

    def run(self):
        from ..outbound_sharing import run_publisher

        threading.Thread(
            target=run_publisher,
            args=(self.user, self._stop_sync, self.force_sync),
            daemon=True,
        ).start()
        while not self._stop_sync.is_set():
            generation, started_at = self._begin_generation()
            state = "failed"
            error_code = None
            reason = None
            stage = "session"
            service = unresolved = progress = None
            successful_collections = None
            etesync = None
            try:
                if self._stop_sync.is_set():
                    break
                with etesync_for_user(self.user) as (etesync, _):
                    if self._stop_sync.is_set():
                        break
                    with self._generation_condition:
                        status = self._generation_statuses[generation]
                        owner = status.get("_report_owner")
                        if owner is not None and getattr(etesync, "_report_generation", None) != owner.generation:
                            status["_report_owner"] = None
                    self.is_syncing = True
                    self.sync_started_at = started_at
                    etesync.sync()
                    self.is_syncing = False
                    with self._generation_condition:
                        status = self._generation_status_snapshot(self._generation_statuses[generation])
                    if not self._stop_sync.is_set() and status["state"] != "timed_out":
                        stage = "collection_sync"
                        collections = {"calendars": 0, "contacts": 0, "tasks": 0}
                        for col in etesync.list():
                            if col.col_type == "etebase.vevent":
                                collections["calendars"] += 1
                            elif col.col_type == "etebase.vcard":
                                collections["contacts"] += 1
                            elif col.col_type == "etebase.vtodo":
                                collections["tasks"] += 1
                        state = "succeeded"
                        successful_collections = collections
            except SessionSuperseded as exc:
                error_code = bounded_exception_class(exc)
            except Exception as exc:
                error_code = REAUTH_REQUIRED if is_session_refused(exc) else bounded_exception_class(exc)
                reason = "reauth_required" if error_code == REAUTH_REQUIRED else "other"
                if etesync is not None:
                    if stage == "session":
                        stage = getattr(etesync, "sync_report_stage", None)
                        if not isinstance(stage, str):
                            stage = "collection_sync"
                        service = getattr(etesync, "sync_report_service", None)
                        if not isinstance(service, str):
                            service = None
                    if getattr(etesync, "sync_report_progress", None) is True:
                        progress = "confirmed"
                if isinstance(exc, DavUnresolvedItemsError):
                    stage, reason = "dav_reconcile", "unresolved_dav_items"
                    service, unresolved = exc.service, exc.unresolved
            finally:
                completed_at = time.time()
                if self.sync_started_at is not None:
                    self.last_sync_duration = completed_at - self.sync_started_at
                self.is_syncing = False
                with self._report_lock:
                    with self._generation_condition:
                        self._complete_generation(generation, state, completed_at, error_code)
                        final = self._generation_statuses[generation]
                        report = None
                        if final["state"] == "timed_out":
                            report = self._publish_timeout(final)
                        elif final["error_code"] == "SyncStopped":
                            report = self._terminal_report(final, "dashboard_wait", "stopped")
                        elif final["state"] == "succeeded":
                            self.last_sync = completed_at
                            report = self._terminal_report(final, "dav_reconcile")
                            if generation >= self._visible_generation:
                                self._visible_generation = generation
                                update_status("connected", collections=successful_collections, account=self.user)
                                log_sync_event("sync", "Synced account")
                        elif reason is not None:
                            report = self._terminal_report(
                                final, stage, reason, service=service, unresolved=unresolved, progress=progress,
                            )
                            logger.warning("Sync failed for configured account (%s)", error_code)
                            self._publish_failure(final, report, "Sync failed")
                    services = {
                        service for key, service in (("calendars", "calendar"),
                                                     ("contacts", "contacts"), ("tasks", "tasks"))
                        if successful_collections and successful_collections[key]
                    }
                    self._persist_report(
                        report, recovered_services=services, recovered_start=started_at,
                    )
                    if final["state"] == "timed_out" and reason == "reauth_required":
                        self._publish_late_refusal(
                            final, completed_at, started_at, stage, service, progress,
                        )

            if self._stop_sync.is_set():
                break
            self._force_sync.wait(self.interval)


def start_sync_thread(user, *, report_start_failure=True):
    """Start a SyncThread for the given user if one isn't already running.

    Returns the SyncThread instance.
    """
    owner = None
    try:
        with _sync_threads_lock:
            thread = _sync_threads.get(user)
            stop_event = getattr(thread, "_stop_sync", None)
            is_stopping = stop_event is not None and stop_event.is_set() is True
            if thread is not None and thread.is_alive() and not is_stopping:
                return thread
            if report_start_failure:
                owner = activity.capture_owner(user)
            thread = SyncThread(user, daemon=True)
            _sync_threads[user] = thread
            thread.start()
            logger.info("Started SyncThread (interval=%ds)", thread.interval)
            return thread
    except Exception:
        activity.observe_current("sync_start_failed", user, owner)
        raise


def refresh_sync_thread(user):
    """Replace one user's worker after credentials changed."""
    owner = activity.capture_owner(user)
    try:
        with _sync_threads_lock:
            existing = _sync_threads.get(user)
        if existing is not None and existing.is_alive():
            existing.stop()

        forget_etesync_user(user)
        update_status("syncing", account=user)
        return start_sync_thread(user, report_start_failure=False)
    except Exception:
        activity.observe_current("sync_start_failed", user, owner)
        raise


def stop_sync_thread(user, timeout=2.0):
    """Stop and remove one user's SyncThread.

    Returns True when no live thread remains. If shutdown times out, the old
    thread stays registered so start_sync_thread will not create a duplicate.
    """
    with _sync_threads_lock:
        thread = _sync_threads.get(user)

    if thread is None:
        return True

    thread.stop()
    if thread is threading.current_thread():
        logger.warning("SyncThread cannot join itself")
        return False
    thread.join(timeout)

    with _sync_threads_lock:
        current = _sync_threads.get(user)
        if current is not thread:
            return True
        if thread.is_alive():
            logger.warning("Timed out stopping SyncThread")
            return False
        del _sync_threads[user]
        logger.info("Stopped SyncThread")
        return True


# --- Meta Mapping ---


class MetaMapping:
    """Maps between Etebase collection metadata and Radicale properties."""

    _mappings = {
        "D:displayname": ("name", None, None),
    }

    @classmethod
    def _reverse_mapping(cls, mappings):
        mappings.update(
            {i[1][0]: (i[0], i[1][1], i[1][2]) for i in mappings.items()}
        )

    def _mapping_get(self, key):
        return self.__class__._mappings.get(key, (key, None, None))

    def map_get(self, info, key):
        key, get_transform, set_transform = self._mapping_get(key)
        value = info.get(key, None)
        if get_transform is not None:
            value = get_transform(value)

        if key == "C:supported-calendar-component-set":
            return key, getattr(self, "supported_calendar_component", "none")

        return key, value

    def map_set(self, key, value):
        key, get_transform, set_transform = self._mapping_get(key)
        if set_transform is not None:
            value = set_transform(value)

        return key, value


class MetaMappingCalendar(MetaMapping):
    supported_calendar_component = "VEVENT"
    _mappings = MetaMapping._mappings.copy()
    _mappings.update(
        {
            "C:calendar-description": ("description", None, None),
            "ICAL:calendar-color": ("color", None, None),
        }
    )
    MetaMapping._reverse_mapping(_mappings)


class MetaMappingTaskList(MetaMappingCalendar):
    supported_calendar_component = "VTODO"


class MetaMappingContacts(MetaMapping):
    _mappings = MetaMapping._mappings.copy()
    _mappings.update(
        {
            "CR:addressbook-description": ("description", None, None),
        }
    )
    MetaMapping._reverse_mapping(_mappings)


# --- Path Utilities ---


def _get_attributes_from_path(path):
    sane_path = pathutils.sanitize_path(path).strip("/")
    attributes = sane_path.split("/", 2)
    if not attributes[0]:
        attributes.pop()
    return attributes


# --- vCard compatibility ---

# vobject has no NICKNAME behavior, so its default vCard text behavior keeps
# only the text before the first unescaped comma. NICKNAME is a comma list
# (RFC 2426 3.1.3, RFC 6350 6.2.3); parse and serialize it like CATEGORIES.
# Radicale parses PUT bodies in this process, so this also covers uploads.
class _VCardNicknameBehavior(vobject.icalendar.MultiTextBehavior):
    # vCard properties may carry a group prefix (item1.NICKNAME), like the
    # default vCard text behavior allows.
    allowGroup = True


vobject.base.registerBehavior(_VCardNicknameBehavior, "NICKNAME")
vobject.vcard.VCard3_0.knownChildren.setdefault("NICKNAME", (0, None, None))

_DATA_URI_REGEX = re.compile(r"data:([^,]*),(.*)\Z", re.IGNORECASE | re.DOTALL)
_BASE64_REGEX = re.compile(r"[A-Za-z0-9+/]*={0,2}\Z")


def _vcard4_media_line_to_3(name, params, value, group):
    """Return the vCard 3.0 text of one vCard 4 PHOTO/LOGO line, or None to keep it.

    A data: URI becomes ENCODING=b with the image subtype as TYPE; any other URI
    gets VALUE=uri. Other parameters and the group prefix are kept.
    """
    keys = {param[0].upper() for param in params}
    if "ENCODING" in keys:
        return None  # already the vCard 3.0 inline form
    match = _DATA_URI_REGEX.match(value)
    if match:
        mediatype, *flags = match.group(1).split(";")
        if any(flag.strip().lower() == "base64" for flag in flags):
            # A data URI may percent-escape base64 characters (%3D for =).
            value = urllib.parse.unquote(match.group(2))
            # Never emit decoded line breaks or other text, and keep a payload
            # that does not decode: an undecodable ENCODING=b line would make
            # the whole card unreadable.
            if len(value) % 4 or not _BASE64_REGEX.match(value):
                return None
            try:
                base64.b64decode(value, validate=True)
            except ValueError:
                return None
        else:
            value = base64.b64encode(
                urllib.parse.unquote_to_bytes(match.group(2))
            ).decode("ascii")
        params = [
            param for param in params
            if param[0].upper() not in ("VALUE", "MEDIATYPE", "TYPE")
        ] + [["ENCODING", "b"]]
        subtype = mediatype.partition("/")[2]
        if subtype:
            params.append(["TYPE", subtype])
    elif "VALUE" in keys:
        return None
    else:
        params = params + [["VALUE", "uri"]]
    param_text = "".join(
        ";" + param[0]
        + ("=" + ",".join(vobject.base.dquoteEscape(v) for v in param[1:]) if len(param) > 1 else "")
        for param in params
    )
    return f"{group + '.' if group else ''}{name}{param_text}:{value}"


def _vcard4_media_to_3(content, data_uris_only=False):
    """Rewrite vCard 4 PHOTO/LOGO lines into the vCard 3.0 forms clients read.

    Works on unfolded content lines, so parameters and group prefixes are kept.
    With ``data_uris_only`` (vCard 3.0 cards, which have no data: URIs) only
    data: URI values are rewritten; other URIs are served as stored.
    A line that is already in a 3.0 form, or that cannot be converted, is left
    unchanged: dropping it would let a client edit delete the photo everywhere.
    """
    lines = []
    changed = False
    for line, _number in vobject.base.getLogicalLines(io.StringIO(content), allowQP=False):
        try:
            name, params, value, group = vobject.base.parseLine(line)
        except vobject.base.ParseError:
            name = None
        if (
            name is not None
            and name.upper() in ("PHOTO", "LOGO")
            and not (data_uris_only and not _DATA_URI_REGEX.match(value))
        ):
            converted = _vcard4_media_line_to_3(name, params, value, group)
            if converted is not None:
                line = converted
                changed = True
        lines.append(line)
    return "\r\n".join(lines) + "\r\n" if changed else content


def _read_rewritten(item, content, stored_content):
    """Parse rewritten card text, or keep the already parsed stored card.

    A photo rewrite must never make a readable contact unreadable.
    """
    if content == stored_content:
        return item
    try:
        return vobject.readOne(content)
    except MemoryError:
        raise
    except Exception:
        return item


# vCard 3.0 has no year-less date. A vCard 4 --MMDD / --MM-DD birthday is served
# with the marked sentinel year that Apple clients and vcard4android read back
# without a year; 1604 is a leap year, so --02-29 survives. ASCII digits only,
# like the web/core parser.
VCARD_4_YEARLESS_DATE_REGEX = re.compile(r"--([0-9]{2})-?([0-9]{2})")
_OMIT_YEAR_PARAM = "X-APPLE-OMIT-YEAR"
_OMIT_YEAR_SENTINEL = "1604"
_LEAP_YEAR_MONTH_DAYS = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)


def _mark_yearless_birthdays(item):
    """Rewrite valid year-less BDAY dates of a downgraded vCard in place.

    Text-typed values, full dates and anything that is not an existing month
    and day are left exactly as they are.
    """
    for line in item.contents.get("bday", []):
        value_keys = [key for key in line.params if key.upper() == "VALUE"]
        value_types = {
            value_type.strip().lower()
            for key in value_keys
            for value in line.params[key]
            for value_type in str(value).split(",")
        }
        if "text" in value_types or not isinstance(line.value, str):
            continue
        match = VCARD_4_YEARLESS_DATE_REGEX.fullmatch(line.value)
        if match is None:
            continue
        month, day = match.groups()
        if not 1 <= int(month) <= 12 or not 1 <= int(day) <= _LEAP_YEAR_MONTH_DAYS[int(month) - 1]:
            continue
        for key in value_keys:
            del line.params[key]
        line.params[_OMIT_YEAR_PARAM] = [_OMIT_YEAR_SENTINEL]
        line.value = f"{_OMIT_YEAR_SENTINEL}-{month}-{day}"


# --- Radicale Item ---


_E2EE_LOCK_PREFIX = "\U0001f512 "


def _fallback_contact_fn(card):
    """Keep the existing missing-FN compatibility value shared by reads and writes."""
    return str(card.n)


def _title_lines(item):
    """Yield a stable component key and its display title, without adding fields."""
    if item.name == "VCARD":
        if hasattr(item, "fn"):
            yield ("VCARD",), item.fn
    elif item.name == "VCALENDAR":
        for component in item.components():
            if component.name not in ("VEVENT", "VTODO") or not hasattr(component, "summary"):
                continue
            recurrence = None
            if hasattr(component, "recurrence_id"):
                value = component.recurrence_id.value
                if isinstance(value, datetime) and value.utcoffset() is not None:
                    recurrence = ("instant", value.astimezone(timezone.utc))
                else:
                    recurrence = ("text", str(value))
            uid = component.uid.value if hasattr(component, "uid") else None
            yield (component.name, uid, recurrence), component.summary


def _unlock_for_store(incoming_vobject, stored_content):
    """Remove the served lock without changing unchanged user-authored prefixes.

    Compare against raw stored titles, not the served view or the current setting:
    a client may still have a copy fetched before the setting changed.
    """
    incoming = vobject.readOne(incoming_vobject.serialize())
    reference = {}
    if stored_content is not None:
        stored = vobject.readOne(stored_content)
        reference = {key: line.value for key, line in _title_lines(stored)}
        if stored.name == "VCARD" and not hasattr(stored, "fn"):
            reference[("VCARD",)] = _fallback_contact_fn(stored)

    for key, line in _title_lines(incoming):
        value = line.value
        if not value:
            continue
        original = reference.get(key)
        if original is not None and value in (original, _E2EE_LOCK_PREFIX + original):
            line.value = original
        elif value.startswith(_E2EE_LOCK_PREFIX):
            line.value = value[len(_E2EE_LOCK_PREFIX):]
    return incoming


class EteSyncItem(Item):
    """Radicale item backed by an Etebase cache entry."""

    def __init__(self, *args, **kwargs):
        self.etesync_item = kwargs.pop("etesync_item")
        super().__init__(*args, **kwargs)

    @property
    def etag(self):
        return '"{}"'.format(self.etesync_item.etag)


# --- Radicale Collection ---


class UnreadableDavItemError(RuntimeError):
    """A stored item could not be parsed into a DAV object."""


class CollectionDeleteNotAllowed(PermissionError):
    """A DAV client asked to delete a whole collection this account does not administer."""


_GENERATED_ONLY_TOKEN_MARK = "birthdays-generated."


def _is_generated_item(item):
    """Whether a cached item is a generated birthday; an item that cannot be read is not."""
    try:
        return birthdays.is_generated_birthday_item(item.item.content)
    except Exception:  # noqa: BLE001 - left out of an active Birthdays calendar's listing
        return False


class Collection(BaseCollection):
    """Radicale collection backed by an Etebase collection via local cache."""

    def __init__(self, storage_, path):
        self._storage = storage_
        self._path = pathutils.sanitize_path(path).strip("/")

        attributes = _get_attributes_from_path(path)
        self.etesync = self._storage.etesync
        self.external = None
        # An active Birthdays calendar presents generated birthdays only; any other item it
        # still stores keeps its bytes but is left out of every DAV read. A retired one
        # (Birthdays turned off) is absent for DAV reads; its stored bytes stay untouched.
        self.generated_only = False
        self.hidden = False
        if len(attributes) == 2:
            self.is_fake = False
            self.uid = resolve_dav_collection_uid(config.dav_account(attributes[0]), attributes[-1])
            self.collection = self.etesync.get(self.uid)
            col_type = self.collection.col_type
            activity.note_dav_collection(self._path, col_type)

            if col_type == config.EXTERNAL_CALENDAR_TYPE:
                self.external = external_dav.ExternalDavView(
                    self.etesync, self.collection, strict=external_dav.request.get() is not None,
                )
            if col_type in ("etebase.vevent", config.EXTERNAL_CALENDAR_TYPE):
                self.meta_mappings = MetaMappingCalendar()
                self.content_suffix = ".ics"
                self.generated_only = (
                    col_type == "etebase.vevent"
                    and birthdays.is_managed_collection(getattr(self.collection, "col", None))
                )
                self.hidden = (
                    col_type == "etebase.vevent"
                    and birthdays.is_retired_birthdays_collection(getattr(self.collection, "col", None))
                )
            elif col_type == "etebase.vtodo":
                self.meta_mappings = MetaMappingTaskList()
                self.content_suffix = ".ics"
            elif col_type == "etebase.vcard":
                self.meta_mappings = MetaMappingContacts()
                self.content_suffix = ".vcf"
        else:
            self.is_fake = True

        super().__init__()

    @property
    def path(self):
        return self._path

    @property
    def etag(self):
        if self.is_fake:
            return
        if self.external is not None:
            return '"' + hashlib.sha256(self.external.manifest()).hexdigest() + '"'
        return f'"dav-{self.collection.cache_col.dav_revision}"'

    @property
    def tag(self) -> str:
        if self.is_fake:
            return ""
        col_type = self.collection.col_type
        if col_type in ("etebase.vevent", "etebase.vtodo", config.EXTERNAL_CALENDAR_TYPE):
            return "VCALENDAR"
        elif col_type == "etebase.vcard":
            return "VADDRESSBOOK"
        return ""

    def sync(self, old_token=None):
        if self.external is not None:
            return self.external.sync(old_token)
        collection_id = self.collection.cache_col.id
        with _dav_token_lock(collection_id):
            with db.database_proxy.atomic("IMMEDIATE"):
                result = self._sync_locked(old_token)
            if result is _INVALID_SYNC_HISTORY:
                raise ValueError("unknown sync token")
            return result

    def _sync_locked(self, old_token=None):
        token_prefix = "http://radicale.org/ns/sync/"
        self._sanitize_href_mappings()
        self.collection.cache_col = CollectionEntity.get_by_id(
            self.collection.cache_col.id
        )
        revision = self.collection.cache_col.dav_revision
        token_cutoff = int(time.time()) - config.DAV_SYNC_TOKEN_MAX_AGE
        DavSyncToken.delete().where(
            (DavSyncToken.collection == self.collection.cache_col)
            & (DavSyncToken.created_at < token_cutoff)
        ).execute()
        initial_hrefs = list(self._list()) if not old_token else None
        state_hash = dav_collection_state_hash(self.collection.cache_col)
        current_token_row = DavSyncToken.get_or_none(
            (DavSyncToken.collection == self.collection.cache_col)
            & (DavSyncToken.revision == revision)
        )
        if current_token_row is not None:
            state_is_proven = current_token_row.state_hash == state_hash
        elif revision:
            current_revision_row = DavRevision.get_or_none(
                (DavRevision.collection == self.collection.cache_col)
                & (DavRevision.revision == revision)
            )
            state_is_proven = (
                current_revision_row is not None
                and current_revision_row.state_hash == state_hash
            )
        else:
            state_is_proven = True
        if not state_is_proven:
            DavSyncToken.delete().where(
                DavSyncToken.collection == self.collection.cache_col
            ).execute()
            # Bounded category only: never the token, href or collection.
            logger.warning("DAV sync history invalidated (state_mismatch)")
            if old_token:
                return _INVALID_SYNC_HISTORY
            current_token_row = None
        if current_token_row is None:
            try:
                current_token_row = DavSyncToken.create(
                    collection=self.collection.cache_col,
                    token=secrets.token_urlsafe(24),
                    revision=revision,
                    created_at=int(time.time()),
                    state_hash=state_hash,
                )
            except pw.IntegrityError:
                raise BoundedDiagnosticError(
                    "CacheSyncTokenIntegrityError"
                ) from None
        self._prune_sync_history()
        # Tokens for an active Birthdays calendar's generated-only view carry their own form,
        # so a token issued for the unfiltered view (before that filter existed) is unknown
        # and the client resyncs fully, dropping items the view no longer shows. The stored
        # token value never contains ".", so neither form can match the other.
        if self.generated_only:
            token_prefix += _GENERATED_ONLY_TOKEN_MARK
        token = token_prefix + current_token_row.token

        if not old_token:
            return token, initial_hrefs
        if not old_token.startswith(token_prefix):
            if self.generated_only:
                logger.info("DAV sync token unknown; client must full-resync")
                raise ValueError("unknown sync token")
            raise ValueError("invalid sync token")
        old_token_value = old_token[len(token_prefix):]
        token_row = DavSyncToken.get_or_none(
            (DavSyncToken.collection == self.collection.cache_col)
            & (DavSyncToken.token == old_token_value)
        )
        if token_row is None or token_row.revision > revision:
            logger.info("DAV sync token unknown; client must full-resync")
            raise ValueError("unknown sync token")
        if old_token == token:
            return token, []
        changed_revisions = list(
            DavRevision.select()
            .where(
                (DavRevision.collection == self.collection.cache_col)
                & (DavRevision.revision > token_row.revision)
                & (DavRevision.revision <= revision)
            )
            .order_by(DavRevision.revision)
        )
        expected_revisions = revision - token_row.revision
        if len(changed_revisions) != expected_revisions:
            logger.warning("DAV sync history invalidated (coverage_gap)")
            raise ValueError("unknown sync token")
        proven_state_hash = token_row.state_hash
        for change in changed_revisions:
            if (
                proven_state_hash is None
                or change.previous_state_hash != proven_state_hash
            ):
                DavSyncToken.delete().where(
                    DavSyncToken.collection == self.collection.cache_col
                ).execute()
                logger.warning("DAV sync history invalidated (chain_break)")
                return _INVALID_SYNC_HISTORY
            proven_state_hash = change.state_hash
        if proven_state_hash != state_hash:
            DavSyncToken.delete().where(
                DavSyncToken.collection == self.collection.cache_col
            ).execute()
            logger.warning("DAV sync history invalidated (chain_tail_mismatch)")
            return _INVALID_SYNC_HISTORY
        changed_hrefs = sorted({change.href for change in changed_revisions})
        logger.info(
            "DAV sync delta served: %d changed hrefs across %d revisions",
            len(changed_hrefs),
            len(changed_revisions),
        )
        return token, changed_hrefs

    def _sanitize_href_mappings(self):
        cache_col = self.collection.cache_col
        # Both callers hold an IMMEDIATE transaction. A safe, unique mapping
        # already satisfies ensure_dav_href, including for retained tombstones.
        mapped_hrefs = (
            HrefMapper.select(HrefMapper.href)
            .join(ItemEntity)
            .where(ItemEntity.collection == cache_col)
            .tuples()
        )
        seen = set()
        for (href,) in mapped_hrefs.iterator():
            if not is_safe_dav_href(href) or href in seen:
                break
            seen.add(href)
        else:
            return

        replaced = False
        for cache_item in cache_col.items:
            mapper = HrefMapper.get_or_none(HrefMapper.content == cache_item)
            if mapper is None:
                continue
            old_href = mapper.href
            identity = cache_item.remote_uid or cache_item.uid
            preferred = old_href or opaque_dav_href(identity, self.content_suffix)
            mapper = ensure_dav_href(
                cache_item, preferred, self.content_suffix
            )
            if mapper.href != old_href:
                replaced = True
        if replaced:
            DavSyncToken.delete().where(
                DavSyncToken.collection == cache_col
            ).execute()

    def _prune_sync_history(self):
        cache_col = self.collection.cache_col
        retained_tokens = (
            DavSyncToken.select(DavSyncToken.id, DavSyncToken.revision)
            .where(DavSyncToken.collection == cache_col)
            .order_by(DavSyncToken.revision.desc(), DavSyncToken.id.desc())
        )
        expired_ids = [
            row.id
            for row in retained_tokens.offset(config.DAV_SYNC_TOKEN_RETENTION)
        ]
        if expired_ids:
            DavSyncToken.delete().where(DavSyncToken.id.in_(expired_ids)).execute()

        oldest_token = (
            DavSyncToken.select(DavSyncToken.revision)
            .where(DavSyncToken.collection == cache_col)
            .order_by(DavSyncToken.revision)
            .first()
        )
        if oldest_token is not None:
            DavChange.delete().where(
                (DavChange.collection == cache_col)
                & (DavChange.revision <= oldest_token.revision)
            ).execute()
            DavRevision.delete().where(
                (DavRevision.collection == cache_col)
                & (DavRevision.revision <= oldest_token.revision)
            ).execute()

        revision_count = DavRevision.select().where(
            DavRevision.collection == cache_col
        ).count()
        if revision_count > config.DAV_CHANGE_RETENTION:
            cutoff = (
                DavRevision.select(DavRevision.revision)
                .where(DavRevision.collection == cache_col)
                .order_by(DavRevision.revision.desc())
                .offset(config.DAV_CHANGE_RETENTION - 1)
                .first()
            )
            if cutoff is not None:
                DavChange.delete().where(
                    (DavChange.collection == cache_col)
                    & (DavChange.revision < cutoff.revision)
                ).execute()
                DavRevision.delete().where(
                    (DavRevision.collection == cache_col)
                    & (DavRevision.revision < cutoff.revision)
                ).execute()
                DavSyncToken.delete().where(
                    (DavSyncToken.collection == cache_col)
                    & (DavSyncToken.revision < cutoff.revision)
                ).execute()

    def _list(self):
        """List collection items by their CalDAV/CardDAV hrefs."""
        if self.is_fake:
            return

        if self.external is not None:
            yield from self.external.list_hrefs()
            return
        for item in self.collection.list():
            if self.generated_only and not _is_generated_item(item):
                continue
            remote_identity = item.cache_item.remote_uid or str(item.item.uid)
            href = item.meta.get("dav_href")
            if not is_safe_dav_href(href):
                href = (
                    hashlib.sha256(remote_identity.encode()).hexdigest()
                    + self.content_suffix
                )
            href_mapper = ensure_dav_href(
                item.cache_item, href, self.content_suffix
            )
            yield href_mapper.href

    def _readable_items(self, hrefs):
        """Yield (href, item) pairs, leaving out stored items that cannot be parsed.

        One unreadable card must not fail a whole listing, multiget or
        sync-collection response. It is omitted rather than reported as
        missing: a 404 would make clients delete their local copy. The stored
        item is not changed. Count only: no href, UID or content is logged.
        """
        skipped = 0
        try:
            for href in hrefs:
                try:
                    item = self._get(href)
                except UnreadableDavItemError:
                    skipped += 1
                    continue
                yield href, item
        finally:
            if skipped:
                logger.warning(
                    "DAV response left out %d unreadable item(s)", skipped
                )

    def get_multi(self, hrefs):
        return self._readable_items(hrefs)

    def get_all(self):
        return (item for _href, item in self._readable_items(self._list()))

    def has_uid(self, uid):
        for item in self.get_all():
            if item.uid == uid:
                return True
        return False

    def _get(self, href):
        """Fetch a single item by its CalDAV/CardDAV href."""
        if self.is_fake:
            return

        if self.external is not None:
            return self.external.item(self, href)
        href_mapper = (
            HrefMapper
            .select(HrefMapper, ItemEntity)
            .join(ItemEntity)
            .where(
                (HrefMapper.href == href)
                & (ItemEntity.collection == self.collection.cache_col)
                & (ItemEntity.deleted == False)  # noqa: E712
            )
            .first()
        )
        if href_mapper is None:
            return None
        uid = href_mapper.content.uid

        etesync_item = self.collection.get(uid)
        if etesync_item is None:
            return None

        # Reading decrypts the item: backend and decryption failures propagate.
        stored_content = etesync_item.content
        if self.generated_only and not birthdays.is_generated_birthday_item(stored_content):
            return None
        try:
            item = vobject.readOne(stored_content)

            # vCard 4.0 -> 3.0 compatibility for broader client support
            if (
                item.name == "VCARD"
                and item.contents["version"][0].value == "4.0"
            ):
                if hasattr(item, "kind") and item.kind.value.lower() == "group":
                    pass
                else:
                    item = _read_rewritten(
                        item, _vcard4_media_to_3(stored_content), stored_content
                    )

                    item.contents["version"][0].value = "3.0"
                    _mark_yearless_birthdays(item)
            elif (
                item.name == "VCARD"
                and item.contents["version"][0].value == "3.0"
            ):
                # Older web writes put data: URI photos into vCard 3.0 cards.
                item = _read_rewritten(
                    item,
                    _vcard4_media_to_3(stored_content, data_uris_only=True),
                    stored_content,
                )

            if config.E2EE_LOCK_PREFIX:
                for _key, line in _title_lines(item):
                    if line.value:
                        line.value = _E2EE_LOCK_PREFIX + line.value

            # Ensure VCARD has FN property, without decorating a synthesized name.
            if item.name == "VCARD" and not hasattr(item, "fn"):
                item.add("fn").value = _fallback_contact_fn(item)

        except MemoryError:
            raise
        except Exception:
            # Only contact listings leave an unparseable card out; events and
            # tasks keep failing the request.
            if self.content_suffix == ".vcf":
                raise UnreadableDavItemError("Failed to parse DAV item") from None
            raise RuntimeError("Failed to parse DAV item") from None

        mtime_ms = etesync_item.meta.get("mtime", 0)
        last_modified = email.utils.formatdate(mtime_ms / 1000, usegmt=True)

        return EteSyncItem(
            collection=self,
            vobject_item=item,
            href=href,
            last_modified=last_modified,
            etesync_item=etesync_item,
        )

    def upload(self, href, item):
        """Upload a new or replace an existing item.

        ``item`` is a Radicale Item (has .vobject_item property).
        """
        if self.is_fake:
            return None, None
        if not is_safe_dav_href(href):
            raise ValueError("invalid DAV href")
        if self.external is not None:
            return self.external.mutate(self.path, href, "PUT")
        vobject_item = item.vobject_item

        with db.database_proxy.atomic("IMMEDIATE"):
            cache_col = CollectionEntity.get_by_id(self.collection.cache_col.id)
            if cache_col.deleted:
                raise ValueError("collection is unavailable")
            self.collection.cache_col = cache_col
            self._sanitize_href_mappings()
            previous_state_hash = dav_collection_state_hash(cache_col)
            existing = self._get(href)
            vobject_item = _unlock_for_store(
                vobject_item,
                existing.etesync_item.content if existing is not None else None,
            )
            if existing is not None:
                etesync_item = existing.etesync_item
                etesync_item.content = vobject_item.serialize()
                item_meta = dict(etesync_item.meta)
                item_meta["dav_href"] = href
                etesync_item.meta = item_meta
                etesync_item.save()
                event = "Updated item"
            else:
                stale_mappers = list(
                    HrefMapper
                    .select(HrefMapper, ItemEntity)
                    .join(ItemEntity)
                    .where(
                        (HrefMapper.href == href)
                        & (ItemEntity.collection == self.collection.cache_col)
                        & (ItemEntity.deleted == True)  # noqa: E712
                    )
                )
                if any(
                    mapper.content.dirty or mapper.content.new
                    for mapper in stale_mappers
                ):
                    raise ValueError("Cannot recreate href with pending deletion")
                etesync_item = self.collection.create(
                    vobject_item,
                    dav_href=href,
                )
                created_cache = etesync_item.cache_item
                reused_ids = {created_cache.id}
                if stale_mappers:
                    reused_ids.add(stale_mappers[0].content.id)
                uid_holders = list(
                    ItemEntity.select().where(
                        (ItemEntity.collection == cache_col)
                        & (ItemEntity.uid == created_cache.uid)
                    )
                )
                for holder in uid_holders:
                    # A settled deletion at another href gives up its UID;
                    # anything else keeps it and the upload is rejected.
                    if holder.id not in reused_ids and not (
                        retire_settled_tombstone(holder)
                    ):
                        raise ValueError("item UID is already in use")
                if stale_mappers:
                    # Revive the row that already owns this collection-scoped
                    # href so retained DAV history never loses its identity.
                    tombstone = stale_mappers[0].content
                    created_cache = etesync_item.cache_item
                    tombstone.uid = created_cache.uid
                    tombstone.remote_uid = created_cache.remote_uid
                    tombstone.eb_item = created_cache.eb_item
                    tombstone.deleted = False
                    tombstone.new = True
                    tombstone.dirty = True
                    etesync_item.cache_item = tombstone
                    etesync_item.save()
                else:
                    etesync_item.save()
                    ensure_dav_href(
                        etesync_item.cache_item,
                        href,
                        self.content_suffix,
                        strict=True,
                    )
                event = "Created item"

            record_dav_change(
                self.collection.cache_col,
                href,
                previous_state_hash=previous_state_hash,
                etag=etesync_item.etag,
                deleted=False,
            )
        log_sync_event("sync", event)
        return self._get(href), existing

    def delete(self, href=None):
        """Delete an item. When href is None, delete the collection."""
        if self.is_fake:
            return

        if self.external is not None and href is not None:
            return self.external.mutate(self.path, href, "DELETE")
        if href is None:
            if not self.collection.is_admin:
                # The server refuses this delete, so marking it here would only leave
                # a push that fails on every sync. Refuse it before anything changes.
                raise CollectionDeleteNotAllowed("only a collection admin can delete the collection")
            self.collection.delete()
            log_sync_event("sync", "Deleted collection")
            return

        with db.database_proxy.atomic("IMMEDIATE"):
            cache_col = CollectionEntity.get_by_id(self.collection.cache_col.id)
            if cache_col.deleted:
                raise ValueError("collection is unavailable")
            self.collection.cache_col = cache_col
            item = self._get(href)
            if item is None:
                raise ComponentNotFoundError(href)
            previous_state_hash = dav_collection_state_hash(cache_col)
            etag = item.etesync_item.etag
            item.etesync_item.delete()
            record_dav_change(
                self.collection.cache_col,
                href,
                previous_state_hash=previous_state_hash,
                etag=etag,
                deleted=True,
            )
        log_sync_event("sync", "Deleted item")

    def get_meta(self, key=None):
        if self.is_fake:
            return {}

        if key is None:
            ret = {"tag": self.tag}
            meta = self.collection.meta
            for prop in set(self.meta_mappings._mappings) | set(meta):
                try:
                    xmlutils.make_clark(prop)
                except ValueError:
                    continue
                value = self.get_meta(prop)
                if value is not None:
                    ret[prop] = value
            return ret
        elif key == "tag":
            return self.tag
        else:
            meta = self.collection.meta
            key, value = self.meta_mappings.map_get(meta, key)
            return value

    def set_meta(self, _props):
        if self.is_fake:
            return

        if self.external is not None:
            raise external_dav.DavResult(403)
        props = {}
        for key, value in _props.items():
            key, value = self.meta_mappings.map_set(key, value)
            props[key] = value

        self.collection.update_meta(props)

    @property
    def last_modified(self):
        return " "


class PrincipalDiscoveryCollection(Collection):
    """Static authenticated DAV discovery container with no account children."""

    @property
    def is_principal(self) -> bool:
        return False

    @property
    def owner(self) -> str:
        return ""


# --- Radicale Storage ---


class Storage(BaseStorage):
    """Radicale storage that serves Etebase data via local cache."""

    _supports_unicode = True
    _supports_problematic_chars = True

    @property
    def user(self):
        return getattr(self._request_context, "user", None)

    @user.setter
    def user(self, value):
        self._request_context.user = value

    @property
    def etesync(self):
        return getattr(self._request_context, "etesync", None)

    @etesync.setter
    def etesync(self, value):
        self._request_context.etesync = value

    def __init__(self, configuration):
        self._request_context = threading.local()
        super().__init__(configuration)

    def verify(self):
        """Verify storage is accessible."""
        return True

    @contextmanager
    def write_scope(self, method, path):
        """Only depth-three item requests need check-through-write atomicity."""
        previous_headers = getattr(self._request_context, "collection_put_headers", None)
        response_headers = {}
        previous = getattr(self._request_context, "collection_write", False)
        self._request_context.collection_write = (
            method in {"PUT", "DELETE"} and len(_get_attributes_from_path(path)) <= 2
        )
        self._request_context.collection_put_headers = (
            response_headers if method == "PUT" and self._request_context.collection_write else None
        )
        try:
            yield response_headers
        finally:
            self._request_context.collection_put_headers = previous_headers
            self._request_context.collection_write = previous

    def _path_belongs_to_user(self, path):
        attributes = _get_attributes_from_path(path)
        return not self.user or not attributes or attributes[0] == self.user

    def discover(self, path, depth="0", child_context_manager=None, user_groups=frozenset()):
        """Discover collections and items under the given path."""
        attributes = _get_attributes_from_path(path)
        if self.user and attributes == ["principals"]:
            yield PrincipalDiscoveryCollection(self, "/principals/")
            return

        if (
            self.user
            and self.etesync is None
            and (not attributes or attributes == [self.user])
        ):
            yield Collection(self, path)
            if depth == "0":
                return
            if self.etesync is None:
                with self._acquire_read_backend():
                    discovered = self.discover(path, depth)
                    next(discovered, None)
                    yield from discovered
                return

        if self.user and self.etesync is None:
            with self._acquire_read_backend():
                yield from self.discover(path, depth)
            return

        if not self._path_belongs_to_user(path):
            logger.warning("Rejecting DAV path for configured account")
            return

        if len(attributes) == 3:
            if path.endswith("/"):
                path = posixpath.join("/", attributes[0], attributes[1], "")
                attributes = _get_attributes_from_path(path)
            else:
                attributes[-1] = attributes[-1].replace("/", ",")
                path = posixpath.join("/", *attributes)

        try:
            if len(attributes) == 3:
                item = attributes.pop()
                path = "/".join(attributes)
                collection = Collection(self, path)
                if collection.hidden:
                    return
                result = collection._get(item)
                if result is not None:
                    yield result
                return

            collection = Collection(self, path)
        except (pw.OperationalError, external_dav.DavResult):
            raise
        except CollectionIntegrityError:
            # A collection that fails its integrity check is unavailable, not absent: a 404
            # could make a DAV client discard its local copy.
            raise external_dav.DavResult(503) from None
        except Exception:
            return

        # A turned-off Birthdays calendar answers like a calendar that does not exist.
        if collection.hidden:
            return

        yield collection

        if depth == "0":
            return

        if len(attributes) == 0:
            if self.user:
                yield Collection(self, posixpath.join(path, self.user))
        elif len(attributes) == 1:
            try:
                journals = self.etesync.list()
            except CollectionIntegrityError:
                raise external_dav.DavResult(503) from None
            for journal in journals:
                if journal.col_type not in config.DAV_DISCOVERY_TYPES:
                    continue
                # A turned-off Birthdays calendar is not listed (and its own URL answers 404).
                if birthdays.is_retired_birthdays_collection(journal.col):
                    continue
                try:
                    child_path = dav_collection_path(config.dav_account(attributes[0]), journal.uid)
                    child = Collection(self, posixpath.join(path, child_path))
                except external_dav.DavResult as error:
                    if error.status in (403, 404):
                        continue
                    raise
                yield child
        elif len(attributes) == 2:
            for _href, item in collection._readable_items(collection._list()):
                yield item
        elif len(attributes) > 2:
            raise RuntimeError(
                "Found more than one attribute. Shouldn't happen"
            )

    def move(self, item, to_collection, to_href):
        if item.collection.external is not None or to_collection.external is not None:
            raise external_dav.DavResult(405)
        raise NotImplementedError

    def create_collection(self, href, items=None, props=None):
        """Create a new collection (calendar/address book) via CalDAV.

        Maps Radicale props to Etebase collection metadata and creates
        the collection on the server.
        """
        # Only handle creating sub-collections (user/collection-uid),
        # not the root user principal
        attributes = _get_attributes_from_path(href)
        if not self._path_belongs_to_user(href):
            logger.warning(
                "Rejecting collection create path for configured account"
            )
            raise ComponentNotFoundError(href)

        if len(attributes) < 2:
            # Creating the user principal itself — nothing to do
            return Collection(self, href), {}, []
        if len(attributes) != 2 or not is_safe_dav_href(attributes[1]):
            raise ValueError("invalid DAV collection path")

        props = props or {}
        tag = props.get("tag", "")

        # Determine Etebase collection type from CalDAV/CardDAV tag
        if tag == "VADDRESSBOOK":
            col_type = "etebase.vcard"
            meta_mappings = MetaMappingContacts()
        elif tag == "VCALENDAR":
            # Check for VTODO support hint
            comp_set = props.get("C:supported-calendar-component-set", "")
            if comp_set and "VTODO" in comp_set.upper():
                col_type = "etebase.vtodo"
                meta_mappings = MetaMappingTaskList()
            else:
                col_type = "etebase.vevent"
                meta_mappings = MetaMappingCalendar()
        else:
            # Default to calendar
            col_type = "etebase.vevent"
            meta_mappings = MetaMappingCalendar()

        activity.note_dav_collection("/".join(attributes), col_type)

        # Map Radicale props to Etebase meta
        meta = {}
        for key, value in props.items():
            if key == "tag":
                continue
            mapped_key, mapped_value = meta_mappings.map_set(key, value)
            if mapped_value is not None:
                meta[mapped_key] = mapped_value

        if "name" not in meta:
            # Use last path component as display name fallback
            meta["name"] = attributes[-1]

        # Create and cache locally. The background generation queued by the
        # write lock performs the potentially unbounded upstream upload.
        col_mgr = self.etesync.etebase.get_collection_manager()
        from ..local_cache import db, models
        with db.database_proxy.atomic("IMMEDIATE"):
            existing = models.CollectionEntity.get_or_none(
                (models.CollectionEntity.local_user == self.etesync.user)
                & ~models.CollectionEntity.deleted
                & ((models.CollectionEntity.uid == attributes[1])
                   | (models.CollectionEntity.dav_href == attributes[1]))
            )
            if (existing is not None
                    and col_mgr.cache_load(existing.eb_col).collection_type == config.EXTERNAL_CALENDAR_TYPE):
                raise external_dav.DavResult(403)
            if existing is not None and items is None:
                raise ValueError("DAV collection path already exists")
            col = col_mgr.create(col_type, meta, b"")
            if models.CollectionEntity.select().where(
                (models.CollectionEntity.local_user == self.etesync.user)
                & ((models.CollectionEntity.uid == col.uid)
                   | (~models.CollectionEntity.deleted & (models.CollectionEntity.dav_href == col.uid)))
            ).exists():
                raise ValueError("DAV collection identity already exists")
            cache_col = models.CollectionEntity(
                local_user=self.etesync.user,
                uid=col.uid,
                dav_href=attributes[1] if existing is None and col.uid != attributes[1] else None,
            )
            cache_col.eb_col = col_mgr.cache_save(col)
            cache_col.stoken = col.stoken or ""
            cache_col.local_stoken = col.stoken or ""
            cache_col.new = True
            cache_col.dirty = False
            cache_col.save()

        logger.info("Created collection (type=%s)", col_type)
        log_sync_event("sync", "Created collection")

        # Upload any items that came with the collection
        collection = Collection(self, posixpath.join("/", attributes[0], col.uid))
        new_item_hrefs = []
        if items:
            for item in items:
                collection.upload(item.href, item)
                new_item_hrefs.append(item.href)

        response_headers = getattr(self._request_context, "collection_put_headers", None)
        if response_headers is not None:
            response_headers["ETag"] = collection.etag
        return collection, {}, new_item_hrefs

    @contextmanager
    def acquire_lock(self, mode, user="", *args, **kwargs):
        """Acquire request-local storage context and sync when required."""
        if not user:
            yield
            return

        if mode == "r":
            self.user = user
            try:
                yield
            finally:
                self.etesync = None
                self.user = None
            return

        account = config.dav_account(user)
        sync_thread = start_sync_thread(account)
        logger.info("acquire_lock(%s): pre-yield sync", mode)
        initial_generation = sync_thread.force_sync()
        try:
            if not sync_thread.wait_for_sync(20):
                logger.warning(
                    "Sync timed out for configured account; continuing with local cache"
                )
        except Exception as exc:
            logger.warning(
                "Sync failed for configured account; continuing with local cache (%s)",
                bounded_exception_class(exc),
            )

        session_options = (
            {"exclusive": False, "read_only": False}
            if mode == "w"
            else {"timeout": _DAV_SESSION_LOCK_TIMEOUT}
        )
        with etesync_for_user(account, **session_options) as (etesync, _):
            self.user = user
            self.etesync = etesync
            try:
                database = db.database_proxy.obj
                owns_connection = database.is_closed()
                connection = database.connection_context() if owns_connection else nullcontext()
                with connection:
                    req = external_dav.request.get()
                    external_item = False
                    if req and req.path.count("/") == 2:
                        owner, collection, _ = req.path.split("/")
                        if owner == user:
                            try:
                                target = etesync.get(resolve_dav_collection_uid(user, collection))
                            except DoesNotExist:
                                pass
                            else:
                                external_item = target.col_type == config.EXTERNAL_CALENDAR_TYPE
                    collection_write = getattr(self._request_context, "collection_write", False)
                    transaction = (
                        database.atomic("IMMEDIATE") if mode == "w" and not external_item and not collection_write
                        else nullcontext()
                    )
                    with transaction:
                        yield
            finally:
                self.etesync = None
                self.user = None

        if mode == "w":
            logger.info("acquire_lock(w): queued background push")
            sync_thread.force_sync(after_generation=initial_generation)

    @contextmanager
    def _acquire_read_backend(self):
        """Open an independent local-cache reader without waiting on remote sync."""
        user = config.dav_account(self.user)
        sync_thread = start_sync_thread(user)
        sync_thread.request_sync()

        with etesync_for_user(user, exclusive=False) as (etesync, _):
            self.etesync = etesync
            try:
                yield
            finally:
                self.etesync = None
