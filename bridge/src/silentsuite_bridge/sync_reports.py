"""Local sync evidence. Only validated, relative observations cross the report boundary."""

import json
import os
import secrets
import time
from contextlib import contextmanager
from dataclasses import dataclass

from . import config
from .radicale.creds import CREDENTIALS_LOCK, REPORT_GENERATION, Credentials

RETENTION = 7 * 86400
LIMIT = 32
SERVICE_FOR_TYPE = {
    "etebase.vevent": "calendar",
    "etebase.vcard": "contacts",
    "etebase.vtodo": "tasks",
}
STAGES = {"session", "collection_list", "collection_sync", "dav_reconcile", "dashboard_wait"}
REASON_STAGES = {
    "unresolved_dav_items": {"dav_reconcile"},
    "timeout": {"dashboard_wait"},
    "reauth_required": {"session", "collection_list", "collection_sync"},
    "stopped": {"dashboard_wait"},
    "other": STAGES - {"dashboard_wait"},
}
DURATIONS = ("under_10s", "under_1m", "under_5m", "over_5m")
UNRESOLVED = ("one", "two_to_five", "six_or_more")
FIELDS = ("kind", "hours_ago", "stage", "reason", "service", "duration",
          "progress", "unresolved", "count")


def duration_bucket(start, end):
    if start is None or end < start:
        return None
    duration = end - start
    for threshold, bucket in zip((10, 60, 300), DURATIONS):
        if duration < threshold:
            return bucket
    return DURATIONS[-1]


def validate_entry(value, *, history=False):
    """Validate and order the fields shared by local decode and report encoding."""
    if not isinstance(value, dict) or set(value) - set(FIELDS):
        raise ValueError
    stage = value.get("stage")
    kind = value.get("kind")
    age = value.get("hours_ago")
    if not isinstance(stage, str) or stage not in STAGES or type(age) is not int or not 0 <= age < 168:
        raise ValueError
    if kind == "failed":
        reason = value.get("reason")
        if not isinstance(reason, str) or stage not in REASON_STAGES.get(reason, ()):
            raise ValueError
    elif kind != "recovered" or not history or {"reason", "progress", "unresolved"} & value.keys():
        raise ValueError
    if "service" in value and (
        stage not in {"collection_list", "collection_sync", "dav_reconcile"}
        or value["service"] not in SERVICE_FOR_TYPE.values()
    ):
        raise ValueError
    if "duration" in value and value["duration"] not in DURATIONS:
        raise ValueError
    if "progress" in value and value["progress"] != "confirmed":
        raise ValueError
    if "unresolved" in value and (
        value.get("reason") != "unresolved_dav_items" or value["unresolved"] not in UNRESOLVED
    ):
        raise ValueError
    if "count" in value and (
        not history or type(value["count"]) is not int or not 1 <= value["count"] <= 255
    ):
        raise ValueError
    return {key: value[key] for key in FIELDS if key in value}


@dataclass(frozen=True)
class Owner:
    generation: str
    clear_epoch: str | None


@dataclass(frozen=True)
class Observation:
    owner: Owner
    at: float
    fields: dict


def _directory(creds):
    return os.path.join(os.path.dirname(creds.filename), "sync-report-history")


def _path(creds, generation):
    return os.path.join(_directory(creds), generation + ".json")


@contextmanager
def _history_lock(creds):
    directory = _directory(creds)
    os.makedirs(directory, exist_ok=True, mode=0o700)
    busy = OSError("Sync report history is busy")
    with config.exclusive_profile_file_lock(os.path.join(directory, "history"), busy, timeout=0):
        yield


def _decode_row(row, now):
    if not isinstance(row, dict):
        return None
    at = row.get("at")
    if type(at) not in (int, float) or not now - RETENTION < at <= now:
        return None
    try:
        fields = validate_entry(
            {**{k: v for k, v in row.items() if k != "at"}, "hours_ago": int((now - at) // 3600)},
            history=True,
        )
        if "hours_ago" in row:
            return None
    except ValueError:
        return None
    return at, fields


def _read(path, now):
    try:
        with open(path, encoding="utf-8") as file:
            record = json.loads(file.read(32 * 1024))
    except FileNotFoundError:
        return None, [], False
    if not isinstance(record, dict) or record.get("version") != 1:
        raise ValueError
    epoch = record.get("clear_epoch")
    rows = record.get("rows")
    if (
        epoch is not None
        and (not isinstance(epoch, str) or not REPORT_GENERATION.fullmatch(epoch))
    ) or not isinstance(rows, list) or len(rows) > LIMIT:
        raise ValueError
    decoded = sorted(
        (entry for row in rows if (entry := _decode_row(row, now)) is not None),
        key=lambda entry: entry[0],
    )
    return epoch, decoded, len(decoded) != len(rows)


def _write(path, epoch, entries):
    rows = [
        {"at": at, **{key: value for key, value in fields.items() if key != "hours_ago"}}
        for at, fields in entries
    ]
    config._atomic_write_json(path, {"version": 1, "clear_epoch": epoch, "rows": rows})


def _prune(creds, now):
    """Retire old credential generations and physically prune expired rows on use."""
    creds.load()
    if not creds.valid:
        return
    owners = {creds.report_generation(user) for user in creds.list_users()}
    retired = 0
    with os.scandir(_directory(creds)) as files:
        for file in files:
            if not file.name.endswith(".json") or not REPORT_GENERATION.fullmatch(file.name[:-5]):
                continue
            try:
                if file.name[:-5] not in owners:
                    if retired < LIMIT:
                        os.unlink(file.path)
                        retired += 1
                    continue
                try:
                    epoch, rows, pruned = _read(file.path, now)
                except ValueError:
                    # Revoke any previously captured epoch when repairing the local record.
                    _write(file.path, secrets.token_hex(16), [])
                    continue
                if pruned:
                    _write(file.path, epoch, rows)
            except OSError:
                continue


def prune():
    try:
        with CREDENTIALS_LOCK:
            creds = Credentials()
            with _history_lock(creds):
                _prune(creds, time.time())
    except (OSError, ValueError):
        pass


def _initialize_legacy_owner(user):
    from .accounts import _account_lock

    # Account operations can hold this lock while joining the worker. Skip
    # optional initialization if that is already happening.
    if not _account_lock.acquire(blocking=False):
        return None
    try:
        with CREDENTIALS_LOCK:
            return Credentials().initialize_report_generation(user)
    finally:
        _account_lock.release()


def capture(user):
    """Capture the exact credential generation and pre-attempt clear epoch."""
    try:
        with CREDENTIALS_LOCK:
            creds = Credentials()
            if not creds.get_etebase(user):
                return None
            generation = creds.report_generation(user)
        if generation is None:
            generation = _initialize_legacy_owner(user)
    except (OSError, ValueError):
        return None
    if generation is None:
        return None
    try:
        epoch, _, _ = _read(_path(creds, generation), time.time())
    except (OSError, ValueError):
        # The credential generation can still establish a current session;
        # an unavailable clear epoch cannot authorize history or attachments.
        epoch = ""
    return Owner(generation, epoch)


def _current(creds, user, owner):
    return creds.get_etebase(user) and creds.report_generation(user) == owner.generation


def generation_current(user, owner):
    if owner is None:
        return False
    try:
        with CREDENTIALS_LOCK:
            return _current(Credentials(), user, owner)
    except (OSError, ValueError):
        return False


def record(user, owner, at, fields, *, recovered_services=(), recovered_start=None):
    """Return True after storing an accepted terminal outcome."""
    if owner is None:
        return None
    try:
        with CREDENTIALS_LOCK:
            creds = Credentials()
            if not _current(creds, user, owner):
                return None
            now = time.time()
            with _history_lock(creds):
                _prune(creds, now)
                if not _current(creds, user, owner):
                    return
                path = _path(creds, owner.generation)
                epoch, entries, _ = _read(path, now)
                if epoch != owner.clear_epoch:
                    return None
                decoded = _decode_row({"at": at, **fields}, now)
                if decoded is None:
                    return None
                _, entry = decoded
                if fields["kind"] == "recovered":
                    if not entries or recovered_start is None:
                        return
                    failed_at, failure = entries[-1]
                    if failure["kind"] != "failed" or recovered_start < failed_at:
                        return
                    service = failure.get("service")
                    if service is not None:
                        if service not in recovered_services:
                            return
                        entry["service"] = service
                # A delayed dashboard reader can publish an earlier failure.
                if entries and at < entries[-1][0]:
                    return None
                comparable = {key: val for key, val in entry.items() if key != "hours_ago"}
                if entries:
                    previous_at, previous = entries[-1]
                    previous_fields = {
                        key: val for key, val in previous.items() if key not in {"hours_ago", "count"}
                    }
                    if int(at // 3600) == int(previous_at // 3600) and comparable == previous_fields:
                        previous["count"] = min(255, previous.get("count", 1) + 1)
                        entries[-1] = (at, previous)
                    else:
                        entries.append(decoded)
                else:
                    entries.append(decoded)
                _write(path, epoch, entries[-LIMIT:])
                return True
    except (OSError, ValueError):
        return None


def _recent_recovery(owner, rows):
    if len(rows) < 2:
        return None
    (failed_at, failed), (recovered_at, recovered) = rows[-2:]
    if (
        failed["kind"] != "failed"
        or recovered["kind"] != "recovered"
        or failed.get("service") != recovered.get("service")
        or recovered_at < failed_at
    ):
        return None
    fields = {key: value for key, value in failed.items() if key not in {"count", "hours_ago"}}
    return Observation(owner, failed_at, fields), recovered_at


def dashboard_history(creds, user):
    """Read the current history owner and any latest matching recovery together."""
    generation = creds.report_generation(user)
    if generation is not None and creds.get_etebase(user):
        try:
            epoch, rows, _ = _read(_path(creds, generation), time.time())
            if rows:
                owner = Owner(generation, epoch)
                return owner, _recent_recovery(owner, rows)
        except (OSError, ValueError):
            pass
    return None, None


def snapshot(user, observation, *, recovered_at=None):
    try:
        with CREDENTIALS_LOCK:
            creds = Credentials()
            owner = observation.owner
            if not _current(creds, user, owner):
                return None
            now = time.time()
            epoch, rows, _ = _read(_path(creds, owner.generation), now)
            selected = _decode_row({"at": observation.at, **observation.fields}, now)
            if epoch != owner.clear_epoch or selected is None:
                return None
            if recovered_at is not None and _recent_recovery(owner, rows) != (observation, recovered_at):
                return None
            context = {"version": 1, "failure": validate_entry(selected[1])}
            if rows:
                context["history"] = [fields for _, fields in rows]
            expires = min([observation.at, *(at for at, _ in rows)]) + RETENTION
            return context, expires
    except (OSError, ValueError):
        return None


def is_current(user, owner):
    try:
        with CREDENTIALS_LOCK:
            creds = Credentials()
            if _current(creds, user, owner):
                epoch, _, _ = _read(_path(creds, owner.generation), time.time())
                return epoch == owner.clear_epoch
    except (OSError, ValueError):
        pass
    return False


def clear(user, owner):
    try:
        with CREDENTIALS_LOCK:
            creds = Credentials()
            if not _current(creds, user, owner):
                return False
            with _history_lock(creds):
                creds.load()
                if not _current(creds, user, owner):
                    return False
                path = _path(creds, owner.generation)
                epoch, _, _ = _read(path, time.time())
                if epoch != owner.clear_epoch:
                    return False
                _write(path, secrets.token_hex(16), [])
            return True
    except (OSError, ValueError):
        return False
