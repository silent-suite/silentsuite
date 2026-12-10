"""Enroll and run a designated CalDAV or iCal feed host with its local credential store unlocked."""

import base64
import hashlib
import json
import logging
import random
import sys
import threading
import time
import warnings
from collections import Counter
from dataclasses import replace
from getpass import GetPassWarning, getpass
from pathlib import Path
from uuid import uuid4

from etebase import Account, Client, CollectionAccessLevel

from . import config, etebase_transport
from . import external_ical as ical
from .external_caldav_wire import COLLECTION_TYPE, ReplicaHeader, ReplicaRecord, read_replica_header, read_replica_record
from .external_caldav_write import header_bytes, json_bytes, record_bytes, source_key
from .external_feed import ICalFeedProvider, normalize_url
from .external_host_store import HostScope, HostStore, StoreBusy, StoreUnavailable
from .external_provider import CalDAVProvider, ProviderError, parse_collection_url
from .external_replica import LinkedReplica, ReplicaUnavailable, _inventory, _owner, _pages, require
from .external_sync import ExternalSync, SyncPaused
from .radicale.creds import Credentials

logger = logging.getLogger("silentsuite-bridge.external-host")


def _profile(journal):
    data = journal.get("host", "profile")
    require(data, "missing_profile")
    return json.loads(data)


def _provider(profile, secret):
    """The native secret is the CalDAV app password, or the full feed URL."""
    if profile.get("kind", "caldav") == "ical":
        return ICalFeedProvider(secret, expected_principal=profile["principal"])
    return CalDAVProvider(profile["url"], profile["username"], secret, expected_principal=profile["principal"])


def _control_state(replica, snap, state, **fields):
    old = snap.control
    body = dict(old.body, state=state, **fields)
    updated = replace(old, meta=dict(old.meta, epoch=body["epoch"]), body=body)
    replica.commit({old.uid: snap.revisions[old.uid]}, {old.uid: updated})


def connect(account, username, server, store, provider, provider_username, password, *,
            current, confirm, session_binding=None, display_name="Connected calendar", kind="caldav"):
    """Enroll a new encrypted calendar. confirm receives verified provider discovery.

    For kind "ical", password is the full feed URL and provider_username is None.
    """
    require(kind in ("caldav", "ical"), "invalid_kind")
    with store.account_lock(server, username):
        require(current() is True, "session_changed")
        manager = account.get_collection_manager()
        require(display_name and display_name.isprintable() and len(display_name.encode()) <= 256, "invalid_name")
        collection = manager.create(COLLECTION_TYPE, {"name": display_name}, b"")
        items = manager.get_item_manager(collection)
        item = items.create({}, b"")
        connection_id, host_id = str(uuid4()), str(uuid4())
        scope = HostScope(server, username, collection.uid, connection_id)
        header = ReplicaHeader(connection_id, item.uid)
        collection.content = header_bytes(header)
        with store.create(scope, password) as journal:
            # Opening the native store precedes the first provider credential exchange.
            require(journal.password() == password and current() is True, "session_changed")
            entries = _inventory(account, username, current)
            info = provider.discover()
            require(info.capabilities["read"], "denied")
            source = source_key(info.url, info.principal)
            require(all(c.body["state"] == "disconnected" or c.body["sourceKey"] != source
                        for _, _, c in entries.values()), "duplicate_binding")
            for other in store.scopes(server, username):
                if other == scope:
                    continue
                with store.open(other) as previous:
                    raw = previous.get("host", "profile")
                    require(raw or previous.get("host", "enrolled") is None, "missing_profile")
                    if raw:
                        prior = json.loads(raw)
                        require(prior["source"] != source or previous.get("host", "detached") == b"1",
                                "duplicate_local_binding")
            require(confirm(info) is True, "cancelled")
            common = {"v": 1, "connectionId": connection_id, "epoch": 1}
            control = ReplicaRecord(item.uid, "control", dict(common, externalKind="control"),
                                    dict(common, ownerHostId=host_id, state="initializing", sourceKey=source,
                                         capabilities=info.capabilities, lastConfirmedExchange=None))
            item.content = record_bytes(header, control)
            journal.put("host", "profile", json_bytes(dict(
                url=info.url, principal=info.principal, username=provider_username, source=source,
                host=host_id, epoch=1, session=session_binding, kind=kind, name=display_name,
            )))
            journal.put("host", "enrolled", b"1")
            ExternalSync.initialize(journal, connection_id=connection_id, epoch=1, host_id=host_id)
            # Save the two exact SDK objects before either network mutation. A lost
            # response after creating the root must never allocate another replica.
            journal.put("setup", "collection", manager.cache_save(collection))
            journal.put("setup", "control", items.cache_save(item))
        with store.open(scope) as journal:
            _finish_setup(account, scope, journal, current)
        return scope


def _finish_setup(account, scope, journal, current):
    manager = account.get_collection_manager()
    root = manager.cache_load(journal.get("setup", "collection"))
    header = read_replica_header(root)
    require(root.uid == scope.replica_uid and header and header.connection_id == scope.connection_id,
            "binding_changed")
    _owner(account, scope.account, current)
    roots = [c for c in _pages(lambda opts: manager.list([COLLECTION_TYPE], opts)) if c.uid == root.uid]
    if not roots:
        require(current() is True, "session_changed")
        manager.transaction(root)
    collection = manager.fetch(root.uid)
    require(read_replica_header(collection) == header and collection.etag == root.etag, "binding_changed")
    members = _pages(manager.get_member_manager(collection).list, "iterator")
    require(collection.access_level == CollectionAccessLevel.Admin and
            [(m.username, m.access_level) for m in members] == [(scope.account, CollectionAccessLevel.Admin)] and
            all(i.collection != collection.uid for i in _pages(account.get_invitation_manager().list_outgoing,
                                                               "iterator")), "collection_audience")
    items = manager.get_item_manager(collection)
    expected = items.cache_load(journal.get("setup", "control"))
    require(expected.uid == header.control_uid, "binding_changed")
    children = list(_pages(items.list))
    if not children:
        require(current() is True, "session_changed")
        items.transaction([expected], [collection.item])
    replica, snap = _bound(account, scope, journal, current)
    if snap.control.body["state"] == "initializing":
        require(snap.control == read_replica_record(header, expected), "control_changed")
        _control_state(replica, snap, "active")
    else:
        require(snap.control.body["state"] == "active", "inactive_connection")
    with journal.transaction():
        journal.delete("setup", "control")
        journal.delete("setup", "collection")


def _bound(account, scope, journal, current, *, detached=False):
    profile = _profile(journal)
    matches = [r for r in LinkedReplica.discover(account, scope.account, current=current)
               if r.uid == scope.replica_uid and r.header.connection_id == scope.connection_id]
    require(len(matches) == 1, "missing_collection")
    replica = matches[0]
    snap = replica.snapshot()
    body = snap.control.body
    generation = profile["epoch"] + int(detached and body["state"] == "disconnected")
    require(body["sourceKey"] == profile["source"] == source_key(profile["url"], profile["principal"]) and
            body["epoch"] == generation and body["ownerHostId"] == profile["host"], "binding_changed")
    return replica, snap


def run_scope(account, scope, store, *, current, action="sync", session_binding=None, resolve=None):
    """Run one host command under exclusive admission and connection locks."""
    with store.account_lock(scope.server, scope.account), store.open(scope) as journal:
        profile = _profile(journal)
        require(current() is True, "session_changed")
        require(profile["session"] == session_binding or action in ("resume", "status", "disconnect"), "login_changed")
        if journal.get("host", "detached"):
            require(action == "status", "disconnected")
            return {"state": "disconnected"}
        if journal.get("setup", "collection"):
            require(action in ("sync", "resume"), "setup_incomplete")
            journal.password()
            _finish_setup(account, scope, journal, current)
        if action in ("sync", "resume"):
            journal.password()
        replica, snap = _bound(account, scope, journal, current, detached=True)
        body = snap.control.body
        if action == "status":
            counts = Counter(op.body["state"] for op in snap.records.values() if op.kind == "operation")
            last = journal.get("host", "attempt")
            return dict(state=body["state"], lastConfirmed=body["lastConfirmedExchange"],
                        lastAttempt=json.loads(last) if last else None, operations=dict(counts),
                        loginChanged=profile["session"] != session_binding)
        if body["state"] == "disconnected":
            require(action == "disconnect", "disconnected")
            journal.disconnect()
            journal.put("host", "detached", b"1")
            return
        if action == "pause":
            if body["state"] == "active":
                _control_state(replica, snap, "paused")
            return
        if action == "sync":
            attempt = journal.get("host", "attempt")
            if attempt:
                last = json.loads(attempt)
                if last["blocked"] or time.time() < last["retry"]:
                    return
            require(body["state"] == "active", "paused")
        # Each admission snapshot rechecks native access, including the snapshot
        # taken by the engine's authorize callback immediately before a mutation.
        def admitted():
            return current() is True and bool(journal.password())
        provider = None
        if action != "resolve":
            replica.current = admitted
            provider = _provider(profile, journal.password())
        engine = ExternalSync(provider, replica, journal, connection_id=scope.connection_id,
                              epoch=profile["epoch"], host_id=profile["host"])
        if action == "resolve":
            return resolve(replica, snap, engine)
        if action == "disconnect":
            if body["state"] == "active":
                _control_state(replica, snap, "paused")
            require(engine.drain() is True, "unresolved_dispatch")
            replica, snap = _bound(account, scope, journal, admitted)
            require(snap.control.body["state"] == "paused", "control_changed")
            _control_state(replica, snap, "disconnected", epoch=profile["epoch"] + 1)
            journal.disconnect()
            journal.put("host", "detached", b"1")
            return
        if action == "resume":
            info = provider.discover()
            require(info.capabilities["read"] and source_key(info.url, info.principal) == profile["source"],
                    "binding_changed")
            _control_state(replica, snap, "active", capabilities=info.capabilities)
            with journal.transaction():
                journal.put("host", "profile", json_bytes(dict(profile, session=session_binding)))
                journal.delete("host", "attempt")
            return
        require(action == "sync", "invalid_action")
        now = int(time.time())
        try:
            result = engine.cycle()
        except Exception as exc:
            code = exc.code if isinstance(exc, ProviderError) else "unavailable"
            blocked = code in ("unauthorized", "denied")
            attempts = min((json.loads(attempt)["failures"] if attempt else 0) + 1, 10)
            delay = max(getattr(exc, "retry_after", 0) or 0, random.uniform(30, 60) * 2 ** (attempts - 1))
            journal.put("host", "attempt", json_bytes(dict(at=now, result=code, blocked=blocked,
                                                          failures=attempts, retry=int(now + delay))))
            raise
        journal.put("host", "attempt", json_bytes(dict(at=now, result="held" if result.held else "ok",
                                                      held=result.held, pending=result.pending,
                                                      blocked=False, failures=0, retry=0)))
        return result


def _session(username, creds):
    stored = creds.get_etebase(username)
    require(stored, "signed_out")
    server = creds.get_server_url(username)
    account = etebase_transport.restore(Account, Client, server, stored)
    # restore uses the endpoint in the saved SDK session. Never redirect its token.
    def current():
        fresh = Credentials()
        return fresh.get_server_url(username) == server and fresh.get_etebase(username) == stored
    binding = hashlib.sha256(stored.encode()).hexdigest()
    return account, server, current, binding


def poll_once(*, store=None, credentials=None, stopped=None):
    """Run a pass of the startup poller over the currently signed-in accounts."""
    store = store or HostStore(Path(config.DATA_DIR))
    creds = credentials or Credentials()
    stopped = stopped or (lambda: False)
    for username in creds.list_users():
        try:
            scopes = store.scopes(creds.get_server_url(username), username)
            if not scopes or stopped():
                continue
            account, _, current, binding = _session(username, creds)
            for scope in scopes:
                if stopped():
                    return
                try:
                    run_scope(account, scope, store, current=lambda: not stopped() and current(),
                              session_binding=binding)
                except StoreBusy:
                    continue
                except Exception:
                    logger.info("Connected calendar is paused or unavailable")
        except Exception:
            logger.info("Connected calendar account is unavailable")


def start_polling():
    """Poll without an incoming DAV request. Re-read accounts and scopes after every sleep."""
    stop = threading.Event()

    def worker():
        while not stop.is_set():
            try:
                poll_once(stopped=stop.is_set)
            except Exception:
                logger.info("Connected calendar accounts are unavailable")
            stop.wait(max(5, config.SYNC_INTERVAL))

    threading.Thread(target=worker, name="external-calendar-sync", daemon=True).start()
    return stop


def _choose(values, label, describe=str):
    require(values, "no_choices")
    for index, value in enumerate(values, 1):
        print(f"{index}. {describe(value)}")
    selected = input(f"Select {label} by number: ").strip()
    require(selected.isascii() and selected.isdigit() and 0 < int(selected) <= len(values), "invalid_choice")
    return values[int(selected) - 1]


def _resolve(replica, snap, engine):
    recovery = engine.recovery_states()
    review_states = ("conflict", "denied", "unsupported", "needs-confirmation")
    choices = [r for r in snap.records.values()
               if r.kind == "operation" and r.meta["epoch"] == snap.control.meta["epoch"]
               and (r.uid in recovery or r.body["state"] in review_states)]
    op = _choose(choices, "proposal", lambda r: f"{r.body['action']} ({recovery.get(r.uid, r.body['state'])})")
    event = snap.records.get(op.body["eventUid"])
    print("Confirmed event:", ascii(event.body) if event and event.body else "unavailable")
    print("Proposed changes:", ascii(op.body["changes"]))
    if op.body["action"] == "create":
        print("Proposed event:", ascii(base64.b64decode(op.body["createVevent"])))
    if op.uid in recovery:
        if recovery[op.uid] == "retired":
            print("This proposal is retained. Bridge has stopped writes for this event on this connection.")
            return
        print("A request already sent may still complete. Retiring it keeps the proposal and stops further writes "
              "for this event on this connection. You can disconnect once all other writes are settled.")
        choice = input("Type retire to stop tracking this write, or press Enter to leave it pending: ").strip()
        if choice:
            require(choice == "retire", "invalid_choice")
            engine.retire(snap, op)
        return
    choice = input("Type keep to discard the proposal, apply to request it, or Enter to cancel: ").strip()
    if not choice:
        return
    require(choice in ("keep", "apply"), "invalid_choice")
    expected = {snap.control.uid: snap.revisions[snap.control.uid], op.uid: snap.revisions[op.uid]}
    if event:
        expected[event.uid] = snap.revisions[event.uid]
    if choice == "keep":
        replica.commit(expected, {op.uid: replace(op, body=dict(op.body, state="discarded"))})
        return
    if op.body["state"] == "needs-confirmation":
        replica._editable(snap, op.body, event)
        replica.commit(expected, {op.uid: replace(op, body=dict(op.body, state="queued"))})
        return
    # Never turn an ambiguous create or a deleted resource into a fresh create.
    require(op.body["action"] in ("update", "delete") and event and event.meta["visibility"] == "live",
            "cannot_reapply")
    changes = []
    key = op.body["componentKey"]
    recurrence = key["recurrenceId"]
    component = ical._events(ical._parse(event.body))[ical.ComponentKey(
        key["uid"], ical.TemporalValue(**recurrence) if recurrence else None)]
    for change in op.body["changes"]:
        before = ical._value(ical._single(component, change["field"]))
        if isinstance(before, ical.TemporalValue):
            before = {k: v for k, v in vars(before).items() if v is not None}
        if before != change["after"]:
            changes.append(dict(change, before=before))
    prepared = replica.prepare_operation(snap, action=op.body["action"], component_key=key,
                                         changes=changes, event_uid=event.uid)
    replica._submit(prepared.payload, discard=(op, snap.revisions[op.uid]))


def cli():
    """Interactive only: provider credentials and private status never enter argv or redirected logs."""
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        print("Open a terminal to manage a connected calendar.")
        return 2
    try:
        creds = Credentials()
        username = _choose(creds.list_users(), "Bridge account", ascii)
        account, server, current, binding = _session(username, creds)
        store = HostStore(Path(config.DATA_DIR))
        action = input("Action (connect, list, status, pause, resume, disconnect, resolve): ").strip()
        if action == "connect":
            kind = input("Calendar type (caldav, ical) [caldav]: ").strip().lower() or "caldav"
            if kind not in ("caldav", "ical"):
                print("Enter caldav or ical.")
                return 1
            if kind == "ical":
                # Feed URLs often carry an access token, so read it like a password.
                with warnings.catch_warnings():
                    warnings.simplefilter("error", GetPassWarning)
                    entered = getpass("iCal feed URL (hidden): ").strip()
                try:
                    url = password = normalize_url(entered)
                except ProviderError:
                    print("Enter a valid HTTPS or webcal URL for the iCal feed.")
                    return 1
                user = None
                provider = ICalFeedProvider(url)
            else:
                url = input("Selected calendar HTTPS URL: ").strip()
                try:
                    parse_collection_url(url)
                except ProviderError:
                    if "?" in url:
                        print("The CalDAV calendar URL can’t contain a query string. "
                              "For an iCal feed link, choose the ical type.")
                    else:
                        print("Enter a valid HTTPS URL for the CalDAV calendar.")
                    return 1
                user = input("Provider username: ")
                if not user:
                    print("Enter the provider username.")
                    return 1
                if ":" in user:
                    print("The provider username can’t contain a colon.")
                    return 1
            display_name = input("Calendar name in SilentSuite [Connected calendar]: ").strip() or "Connected calendar"
            if kind == "caldav":
                with warnings.catch_warnings():
                    warnings.simplefilter("error", GetPassWarning)
                    password = getpass("Provider app password: ")
                provider = CalDAVProvider(url, user, password)
            def confirm(info):
                print("Verified calendar:", ascii(info.url))
                print("Provider permissions:", ", ".join(k for k, v in info.capabilities.items() if v))
                if kind == "ical":
                    print("Events from this feed are view-only in SilentSuite.")
                return input("Connect this private calendar on this Bridge? [y/N] ").strip().lower() == "y"
            connect(account, username, server, store, provider, user, password, current=current, confirm=confirm,
                    session_binding=binding, display_name=display_name, kind=kind)
            print("Calendar connected. Bridge will sync it while running.")
            return 0
        require(action in ("list", "status", "pause", "resume", "disconnect", "resolve"), "invalid_action")
        scopes = store.scopes(server, username)
        if not scopes:
            print("No connected calendars on this host.")
            return 0
        def describe(scope):
            try:
                with store.open(scope) as journal:
                    profile = _profile(journal)
                # A feed shows only its origin, so its name tells two feeds from one site apart.
                if profile.get("kind") == "ical":
                    return ascii(f"{profile.get('name') or 'iCal feed'} ({profile['url']})")
                return ascii(profile["url"])
            except Exception:
                return "Unavailable connection"
        if action == "list":
            for scope in scopes:
                print(describe(scope))
            return 0
        scope = _choose(scopes, "connection", describe)
        if action in ("resume", "disconnect") and input(f"Type {action} to confirm: ").strip() != action:
            return 0
        result = run_scope(account, scope, store, current=current, action=action, resolve=_resolve,
                           session_binding=binding)
        if action == "status":
            print(json.dumps(result, indent=2))
        return 0
    except GetPassWarning:
        print("Open a terminal that can hide password input.")
        return 2
    except (KeyboardInterrupt, EOFError):
        return 1
    except (ReplicaUnavailable, SyncPaused, ProviderError) as exc:
        print("Calendar action stopped:", str(exc))
    except StoreBusy:
        print("Bridge is syncing this account. Try again after the cycle finishes.")
    except StoreUnavailable:
        print("The host journal or operating system credential store is unavailable.")
    except Exception:
        print("Calendar action could not finish. Check the connection and account.")
    return 1
