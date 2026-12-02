"""Downstream DAV projection of owner-private external calendar replicas."""

import hashlib
import json
import re
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass

import peewee as pw
from radicale.item import Item

from . import external_ical as ical
from .external_caldav_wire import is_listed_event
from .external_replica import LinkedReplica, ReplicaUnavailable
from .local_cache import db, is_safe_dav_href, opaque_dav_href
from .local_cache.models import ExternalDavAlias, ExternalDavSubmission, ExternalDavToken
from .radicale.creds import CREDENTIALS_LOCK, Credentials


class DavResult(Exception):
    """Fixed status returned at the Radicale request boundary."""

    def __init__(self, status):
        super().__init__(status)
        self.status = status


@dataclass
class WriteRequest:
    method: str
    path: str
    match: str
    none_match: str
    body: bytes | None = None


request = ContextVar("external_dav_request", default=None)


@contextmanager
def write_request(method, path, environ):
    value = WriteRequest(method, path.strip("/"), environ.get("HTTP_IF_MATCH", ""),
                         environ.get("HTTP_IF_NONE_MATCH", ""))
    token = request.set(value)
    try:
        yield
    finally:
        request.reset(token)


def _digest(value):
    return hashlib.sha256(value).hexdigest()


def _sdk(call, *args, **kwargs):
    try:
        return call(*args, **kwargs)
    except ReplicaUnavailable as error:
        status = {
            "denied": 403, "collection_audience": 403, "inactive_connection": 403,
            "stale_revision": 412, "unsupported": 409, "missing_collection": 404,
        }.get(str(error), 503)
        raise DavResult(status) from None
    except Exception:
        raise DavResult(503) from None


def _current(service):
    with CREDENTIALS_LOCK:
        credentials = Credentials()
        return (bool(service.stored_session)
                and credentials.get_etebase(service.username) == service.stored_session
                and credentials.get_server_url(service.username) == service.remote_url
                and service._session_is_current() is True)


class CalendarText(str):
    """XML needs decoded text; a direct GET can return even a folded UTF-8 octet exactly."""

    def __new__(cls, body):
        try:
            value = body.decode("utf-8")
        except UnicodeDecodeError:
            value = re.sub(rb"\r?\n[ \t]", b"", body).decode("utf-8")
        text = super().__new__(cls, value)
        text.original = body
        return text

    def encode(self, encoding="utf-8", errors="strict"):
        # Radicale encodes this string for both GET and DAV:getcontentlength.
        if encoding.lower().replace("_", "-") in ("utf-8", "utf8") and errors == "strict":
            return self.original
        return super().encode(encoding, errors)


def _wire_value(value):
    if isinstance(value, ical.TemporalValue):
        encoded = {"form": value.form, "value": value.value}
        if value.tzid is not None:
            encoded["tzid"] = value.tzid
        return encoded
    return value


def _proposal(action, original, incoming):
    if action == "update":
        update = ical.derive_dav_update(original, incoming)
        if update is None:
            return None
        key = update.component_key
        changes = [dict(field=c.field, before=_wire_value(c.before), after=_wire_value(c.after))
                   for c in update.changes]
        return dict(action=action, component_key=dict(uid=key.uid, recurrenceId=_wire_value(key.recurrence_id)),
                    changes=changes)

    calendar = ical._parse(incoming if action == "create" else original)
    events = ical._events(calendar)
    key, component = next((key, event) for key, event in events.items() if key.recurrence_id is None)
    proposal = dict(action=action, component_key=dict(uid=key.uid, recurrenceId=None), changes=[])
    if action == "create":
        # A v1 create carries one bare VEVENT. Never silently drop VTIMEZONE,
        # provider wrapper extensions, or other components from a client's draft.
        if len(calendar.children) != 1 or calendar.properties.keys() - {"VERSION", "PRODID", "CALSCALE"}:
            raise ical.CalendarEditError("unsupported_create")
        scale = ical._single(calendar, "CALSCALE")
        if scale and (scale.params or scale.value.upper() != "GREGORIAN"):
            raise ical.CalendarEditError("unsupported_create")
        proposal["create_vevent"] = incoming[component.begin.start:component.end.end]
    return proposal


class ExternalDavView:
    def __init__(self, service, collection, *, strict=False):
        self.cache = collection.cache_col
        self.service = service
        replicas = _sdk(LinkedReplica.discover, service.etebase, service.username,
                        current=lambda: _current(service))
        self.replica = next((replica for replica in replicas if replica.uid == collection.uid), None)
        if self.replica is None:
            raise DavResult(404)
        self.snapshot = _sdk(self.replica.snapshot if strict else self.replica.snapshot_for_display)
        self.control = self.snapshot.control
        self.caps = self.control.body["capabilities"]
        if not self.caps["read"] or self.control.body["state"] not in ("active", "paused"):
            raise DavResult(403)
        epoch = self.control.meta["epoch"]
        self.binding = _digest(json.dumps([service.remote_url, service.username, self.replica.uid,
                                          self.replica.header.connection_id, epoch]).encode())
        self.events = {}
        self.etags = {}
        aliases = {a.event_uid: a.href for a in ExternalDavAlias.select().where(
            ExternalDavAlias.collection == self.cache)}
        self.known_aliases = aliases
        self.opaque = self.snapshot.revisions.keys() - self.snapshot.records.keys() - {self.control.uid}
        self.reserved = set(aliases.values())
        for record in self.snapshot.records.values():
            if record.kind != "event" or record.meta["epoch"] != epoch:
                continue
            href = aliases.get(record.uid, opaque_dav_href(record.uid, ".ics"))
            self.reserved.add(href)
            if not is_listed_event(record, epoch) or not record.meta["capabilities"]["read"]:
                continue
            if href in self.events:
                raise DavResult(409)
            self.events[href] = record
            version = [self.binding, record.uid, record.meta["providerVersion"], _digest(record.body)]
            self.etags[href] = '"' + _digest(json.dumps(version).encode()) + '"'

    def _opaque_hrefs(self):
        if not self.opaque:
            return set()
        # A collection may contain future records which have never been DAV resources.
        # Only an already advertised (or locally reserved) name needs protection.
        return {alias.href for alias in ExternalDavAlias.select().where(ExternalDavAlias.collection == self.cache)
                if alias.event_uid in self.opaque}

    def _remember(self, hrefs):
        if request.get() is not None:
            return
        missing = {self.events[href].uid: href for href in hrefs if self.events[href].uid not in self.known_aliases}
        if not missing:
            return
        with db.database_proxy.atomic("IMMEDIATE"):
            rows = [{"collection": self.cache.id, "event_uid": uid, "href": href} for uid, href in missing.items()]
            for start in range(0, len(rows), 256):
                batch = rows[start:start + 256]
                ExternalDavAlias.insert_many(batch).on_conflict_ignore().execute()
                ids = [row["event_uid"] for row in batch]
                saved = {alias.event_uid: alias.href for alias in ExternalDavAlias.select().where(
                    (ExternalDavAlias.collection == self.cache) & ExternalDavAlias.event_uid.in_(ids))}
                if any(saved.get(uid) != missing[uid] for uid in ids):
                    raise DavResult(409)
        self.known_aliases.update(missing)

    def list_hrefs(self):
        if self._opaque_hrefs():
            raise DavResult(503)
        self._remember(self.events)
        return self.events.keys()

    def item(self, collection, href):
        event = self.events.get(href)
        if event is None and href in self._opaque_hrefs():
            raise DavResult(503)
        if event is not None:
            self._remember([href])
            return Item(collection=collection, href=href, text=CalendarText(event.body),
                        name="VCALENDAR", component_name="VEVENT", etag=self.etags[href],
                        last_modified=collection.last_modified)

    def can_write(self, href=None, method=None):
        if self.control.body["state"] != "active":
            return False
        if href is None:
            return any(self.caps[action] for action in ("create", "update", "delete"))
        event = self.events.get(href)
        if event is None:
            return method == "PUT" and self.caps["create"]
        action = "delete" if method == "DELETE" else "update"
        return (self.caps[action] and event.meta["capabilities"][action]
                and ical.is_editable_resource(event.body))

    def manifest(self):
        if self._opaque_hrefs():
            raise DavResult(503)
        return json.dumps(self.etags, sort_keys=True, separators=(",", ":")).encode()

    def sync(self, old_token=None):
        manifest = self.manifest()
        prefix = f"http://radicale.org/ns/sync/{self.binding}/"
        token = prefix + _digest(manifest)
        if old_token and not old_token.startswith(prefix):
            raise ValueError("unknown sync token")
        tokens = ExternalDavToken.select().where(ExternalDavToken.collection == self.cache)
        with db.database_proxy.atomic("IMMEDIATE"):
            old = tokens.where(ExternalDavToken.token == old_token).first() if old_token else None
            if old_token and old is None:
                raise ValueError("unknown sync token")
            before = json.loads(old.manifest) if old else {}
            self.list_hrefs()  # Reserve names and refuse uncertain removals before issuing a token.
            ExternalDavToken.get_or_create(collection=self.cache, token=token, defaults={"manifest": manifest})
            keep = tokens.order_by(ExternalDavToken.id.desc()).limit(32).select(ExternalDavToken.id)
            ExternalDavToken.delete().where((ExternalDavToken.collection == self.cache)
                                            & ~ExternalDavToken.id.in_(keep)).execute()
        return token, sorted(href for href in before.keys() | self.etags.keys()
                             if before.get(href) != self.etags.get(href))

    def _submit(self, row, *, replay=False):
        if row.binding != self.binding:
            raise DavResult(409)
        # submit_operation verifies a matching envelope even if the host has
        # already advanced the proposal to a terminal state since the timeout.
        _sdk(self.replica.submit_operation, row.payload)
        ExternalDavSubmission.update(submitted=True).where(
            (ExternalDavSubmission.id == row.id) & (ExternalDavSubmission.operation_uid == row.operation_uid)
        ).execute()
        known = self.snapshot.records.get(row.operation_uid)
        if not replay and known is not None and known.kind == "operation":
            if known.body["state"] == "denied":
                raise DavResult(403)
            if known.body["state"] in ("conflict", "discarded", "unsupported"):
                raise DavResult(409)

    def replay(self):
        rows = ExternalDavSubmission.select().where(
            (ExternalDavSubmission.collection == self.cache) & ~ExternalDavSubmission.submitted
            & (ExternalDavSubmission.binding == self.binding)
        )
        failure = None
        for row in list(rows):
            try:
                self._submit(row, replay=True)
            except DavResult as error:
                failure = error
        if failure is not None:
            raise failure

    def mutate(self, path, href, method):
        req = request.get()
        if (not req or req.method != method or req.path != f"{path}/{href}" or not is_safe_dav_href(href)
                or db.database_proxy.in_transaction()):
            raise DavResult(403)
        event = self.events.get(href)
        action = "delete" if method == "DELETE" else ("create" if event is None else "update")
        if not self.can_write(href, method):
            raise DavResult(403)
        if action == "create":
            if req.none_match != "*" or req.match:
                raise DavResult(412)
        elif not event or req.match != self.etags[href] or req.none_match:
            raise DavResult(412)
        if method == "PUT" and req.body is None:
            raise DavResult(413)
        try:
            proposal = _proposal(action, event.body if event else None, req.body)
        except ical.CalendarEditError:
            raise DavResult(409) from None
        if proposal is None:
            raise DavResult(204)
        uid = proposal["component_key"]["uid"]
        uid_hash = _digest(uid.encode())
        fingerprint = _digest(json.dumps([self.binding, method, href, req.match, req.none_match,
                                          _digest(req.body or b"")]).encode())
        existing = ExternalDavSubmission.get_or_none(collection=self.cache, href=href)
        if existing and existing.request_hash == fingerprint:
            self._submit(existing)
            raise DavResult(202)
        if action == "create":
            if (href in self.reserved or re.fullmatch(r"[a-f0-9]{64}\.ics", href)
                    or any(r.kind == "operation" and r.meta["epoch"] == self.control.meta["epoch"]
                           and r.body["action"] == "create" and r.body["componentKey"]["uid"] == uid
                           and r.body["state"] not in ("applied", "discarded")
                           for r in self.snapshot.records.values())):
                raise DavResult(409)
        if event:
            proposal["event_uid"] = event.uid
        prepared = _sdk(self.replica.prepare_operation, self.snapshot, **proposal)
        row = self._reserve(action, href, uid_hash, fingerprint, prepared)
        # A crash here leaves the exact encrypted SDK envelopes and href in SQLite.
        self._submit(row)
        raise DavResult(202)

    def _reserve(self, action, href, uid_hash, fingerprint, prepared):
        with db.database_proxy.atomic("IMMEDIATE"):
            if not _current(self.service):
                raise DavResult(403)
            rows = ExternalDavSubmission.select().where(
                (ExternalDavSubmission.collection == self.cache)
                & ((ExternalDavSubmission.href == href) | (ExternalDavSubmission.calendar_uid_hash == uid_hash))
            )
            row = None
            for other in list(rows):
                if other.request_hash == fingerprint:
                    row = other
                    continue
                op = self.snapshot.records.get(other.operation_uid)
                if (other.binding != self.binding or not op or op.kind != "operation"
                        or op.body["state"] not in ("applied", "discarded")):
                    raise DavResult(409)
                other.delete_instance()
            if row is None:
                if action == "create":
                    try:
                        ExternalDavAlias.create(collection=self.cache, href=href, event_uid=prepared.event_uid)
                    except pw.IntegrityError:
                        raise DavResult(409) from None
                row = ExternalDavSubmission.create(
                    collection=self.cache, href=href, binding=self.binding, request_hash=fingerprint,
                    operation_uid=prepared.operation_uid, calendar_uid_hash=uid_hash, payload=prepared.payload,
                )
        return row
