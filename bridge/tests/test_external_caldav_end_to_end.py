"""One Bridge client edits a selected calendar through its ordinary DAV and sync paths."""

from copy import deepcopy
from types import SimpleNamespace
from urllib.parse import unquote
from wsgiref.headers import Headers
from xml.etree import ElementTree as ET

from etebase import CollectionAccessLevel

from silentsuite_bridge import config, external_host, local_cache
from silentsuite_bridge.external_host_store import HostStore
from silentsuite_bridge.external_provider import CalDAVProvider
from silentsuite_bridge.external_replica import LinkedReplica
from silentsuite_bridge.radicale.creds import Credentials
from silentsuite_bridge.radicale.etesync_cache import etesync_for_user
from tests.dav_fixtures import SdkCollection, SdkItem, dav_world  # noqa: F401
from tests.external_caldav_provider_fixture import (
    DAV, DAV_PASSWORD, DAV_USER, EDITABLE, RECURRING, SCHEDULED, URL, SyntheticCalendar,
)
from tests.test_carddav_remote_delete_convergence import SYNC_REPORT
from tests.test_external_host_store import keyring  # noqa: F401
from tests.test_macos_dav_discovery import USERNAME

OLD_TITLE = b"Review the workshop agenda"
NEW_TITLE = b"Revised workshop agenda"


class StoredCollection(SdkCollection):
    @property
    def etag(self):
        return self.item.etag


def _install_sdk_storage(world, monkeypatch):
    """Share committed SDK envelopes across independently restored host and DAV sessions."""
    roots = {}
    items = {}
    manager = world.remote.col_mgr
    children = world.remote.item_mgr
    monkeypatch.setattr(SdkItem, "missing_content", False, raising=False)

    def page(records):
        return SimpleNamespace(data=deepcopy(list(records)), done=True, stoken="complete", removed_memberships=[])

    def create_collection(kind, meta, content):
        col = StoredCollection("test-work-calendar", kind, meta)
        col.access_level = CollectionAccessLevel.Admin
        col.content = content
        return col

    def transaction(writes, dependencies):
        # A writer must present the revisions it actually read for unchanged dependencies.
        versions = {obj.uid: obj.etag for obj in items.values()}
        versions.update({root.item.uid: root.item.etag for root in roots.values()})
        assert all(versions[dep.uid] == dep.etag for dep in dependencies)
        items.update({obj.uid: deepcopy(obj) for obj in writes})

    manager.create.side_effect = create_collection
    manager.transaction.side_effect = lambda root: roots.update({root.uid: deepcopy(root)})
    manager.fetch.side_effect = lambda uid: deepcopy(roots[uid])
    manager.list.side_effect = lambda kinds, opts: page(r for r in roots.values() if r.collection_type in kinds)
    member = SimpleNamespace(username=USERNAME, access_level=CollectionAccessLevel.Admin)
    manager.get_member_manager.return_value.list.side_effect = lambda opts: page([member])
    children.transaction.side_effect = transaction
    children.fetch.side_effect = lambda uid: deepcopy(items[uid])
    children.list.side_effect = lambda opts: page(items.values())
    public_key = bytes(range(32))
    invitations = SimpleNamespace(
        pubkey=public_key,
        fetch_user_profile=lambda username: SimpleNamespace(pubkey=public_key) if username == USERNAME else None,
        list_outgoing=lambda opts: page([]),
    )
    account = SimpleNamespace(
        get_invitation_manager=lambda: invitations, get_collection_manager=lambda: manager,
    )
    storage = SimpleNamespace(restore=lambda *_: account)
    monkeypatch.setattr(local_cache, "Account", storage)
    monkeypatch.setattr(external_host, "Account", storage)


def _resources(world, scope):
    path = f"/{USERNAME}/{scope.replica_uid}/"
    report = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""), {"HTTP_DEPTH": "1"})
    assert report.status == 207, report.body
    items = {}
    for response in ET.fromstring(report.body).findall(DAV + "response"):
        href = unquote(response.findtext(DAV + "href"))
        assert href.startswith(path)
        got = world.request("GET", href)
        assert got.status == 200 and b"BEGIN:VEVENT" in got.body
        uid = next(line for line in got.body.splitlines() if line.startswith(b"UID:"))
        assert uid not in items
        items[uid] = (href, got)
    assert len(items) == 3
    return items


def _precondition(got):
    etag = Headers(list(got.headers.items())).get("ETag")
    assert etag
    return {"HTTP_IF_MATCH": etag}


def _title_edit(world, entry, old, new):
    href, got = entry
    assert got.body.count(old) == 1
    return world.request(
        "PUT", href, got.body.replace(old, new),
        _precondition(got), content_type="text/calendar",
    )


def _cycle():
    external_host.poll_once()
    with etesync_for_user(USERNAME) as (service, _):
        service.sync()


def test_ordinary_edit_waits_for_host_then_round_trips(dav_world, keyring, monkeypatch, tmp_path):
    world = dav_world
    calendar = SyntheticCalendar()
    calendar.install(monkeypatch)
    originals = dict(calendar.bodies)
    monkeypatch.setattr(config, "DATA_DIR", str(tmp_path))
    _install_sdk_storage(world, monkeypatch)
    account, server, current, binding = external_host._session(USERNAME, Credentials())
    store = HostStore(tmp_path)

    scope = external_host.connect(
        account, USERNAME, server, store, CalDAVProvider(URL, DAV_USER, DAV_PASSWORD),
        DAV_USER, DAV_PASSWORD, current=current, confirm=lambda info: info.url == URL, session_binding=binding,
    )
    _cycle()
    replica, = LinkedReplica.discover(account, USERNAME, current=current)
    snapshot = replica.snapshot()

    def events(snapshot):
        return {r.uid: r for r in snapshot.records.values() if r.kind == "event"}

    confirmed = events(snapshot)
    assert {r.body for r in confirmed.values()} == set(originals.values())
    editable, = [r for r in confirmed.values() if r.body == originals[EDITABLE]]
    items = _resources(world, scope)
    ordinary = items[b"UID:editable-event@example.invalid"]
    scheduled = items[b"UID:scheduling-event@example.invalid"]
    assert ordinary[1].body == originals[EDITABLE]
    assert scheduled[1].body == originals[SCHEDULED]
    assert items[b"UID:recurring-event@example.invalid"][1].body == originals[RECURRING]
    refused = _title_edit(world, scheduled, b"Workshop planning", b"Modified meeting")
    assert refused.status in (403, 409), refused.body
    refused = world.request("DELETE", scheduled[0], headers=_precondition(scheduled[1]))
    assert refused.status in (403, 409), refused.body

    edit = _title_edit(world, ordinary, OLD_TITLE, NEW_TITLE)
    assert edit.status == 202, edit.body
    external_host.run_scope(account, scope, store, current=current, action="pause", session_binding=binding)
    _cycle()
    paused = replica.snapshot()
    queued, = [r for r in paused.records.values() if r.kind == "operation"]
    assert paused.control.body["state"] == "paused"
    assert queued.body["state"] == "queued"
    assert queued.body["eventUid"] == editable.uid
    assert queued.body["baseProviderVersion"] == editable.meta["providerVersion"]
    assert events(paused)[editable.uid].body == originals[EDITABLE]
    assert calendar.bodies == originals
    assert not calendar.mutations

    external_host.run_scope(account, scope, store, current=current, action="resume", session_binding=binding)
    _cycle()
    edited_body = originals[EDITABLE].replace(OLD_TITLE, NEW_TITLE)
    assert calendar.bodies == {**originals, EDITABLE: edited_body}
    assert calendar.mutations == [("PUT", EDITABLE)]
    put_index = calendar.requests.index(("PUT", EDITABLE))
    assert ("GET", EDITABLE) in calendar.requests[put_index + 1:]
    applied = replica.snapshot()
    ack = applied.records[queued.uid]
    result = events(applied)[editable.uid]
    assert ack.body["state"] == "applied"
    assert ack.body["resultProviderVersion"] == result.meta["providerVersion"] != editable.meta["providerVersion"]
    assert result.body == edited_body

    # A coworker changes the same provider resource with their own calendar app.
    assert b"LOCATION:Meeting room A" in edited_body
    coworker = edited_body.replace(b"LOCATION:Meeting room A", b"LOCATION:Meeting room B")
    calendar.bodies[EDITABLE] = coworker
    _cycle()
    final = events(replica.snapshot())
    assert final[editable.uid].body == coworker
    assert final[editable.uid].meta["providerVersion"] != result.meta["providerVersion"]
    for event_uid in confirmed.keys() - {editable.uid}:
        assert final[event_uid] == confirmed[event_uid]
    downstream = world.request("GET", ordinary[0])
    assert downstream.status == 200 and downstream.body == coworker
    assert calendar.bodies == {EDITABLE: coworker, RECURRING: originals[RECURRING], SCHEDULED: originals[SCHEDULED]}
    assert calendar.mutations == [("PUT", EDITABLE)]
