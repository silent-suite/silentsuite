"""Client-selected collection paths and broad property discovery."""

import time
import xml.etree.ElementTree as ET
from collections import OrderedDict
from urllib.parse import unquote

import pytest

from silentsuite_bridge import activity, local_cache
from silentsuite_bridge.local_cache import models
from silentsuite_bridge.radicale.creds import Credentials
from tests.conftest import SAMPLE_VCALENDAR_VEVENT
from tests.dav_fixtures import SdkCollection, dav_world  # noqa: F401
from tests.test_carddav_remote_delete_convergence import SYNC_REPORT, _vcard
from tests.test_macos_dav_discovery import ALLPROP_BODY, DAV, PROPNAME_BODY, USERNAME

PROPS = b'<d:propfind xmlns:d="DAV:"><d:prop><d:displayname /></d:prop></d:propfind>'
PATCH = b'''<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop>
<d:displayname>Renamed</d:displayname></d:prop></d:set></d:propertyupdate>'''
ADDRESSBOOK = b'''<d:mkcol xmlns:d="DAV:" xmlns:cr="urn:ietf:params:xml:ns:carddav">
<d:set><d:prop><d:resourcetype><d:collection/><cr:addressbook/></d:resourcetype>
<d:displayname>Address Book</d:displayname></d:prop></d:set></d:mkcol>'''


def create(world, path="chosen", method="MKCOL"):
    body = ADDRESSBOOK if method == "MKCOL" else b""
    return world.request(method, f"/{USERNAME}/{path}/", body)


def test_dav_activity_follows_requested_collection_across_discovery_reads_and_writes(
    dav_world, monkeypatch, caplog,
):
    monkeypatch.setattr(activity, "_rows", OrderedDict())
    monkeypatch.setattr(activity, "_dropped_hour", None)
    dav_world.add_collection("calendar-canary", "etebase.vevent")
    dav_world.add_collection("contacts-canary", "etebase.vcard")
    dav_world.add_collection("tasks-canary", "etebase.vtodo")
    owner = Credentials().report_generation(USERNAME)
    base = f"/{USERNAME}/"

    with caplog.at_level("INFO", logger="silentsuite-bridge.dav"):
        assert dav_world.request("PROPFIND", base, PROPS, {"HTTP_DEPTH": "1"}).status == 207
        assert dav_world.request("PROPFIND", base + "tasks-canary/", PROPS).status == 207
        assert dav_world.request("PROPFIND", base + "absent/", PROPS).status == 404
        assert dav_world.request(
            "REPORT", base + "contacts-canary/", SYNC_REPORT.replace(b"{token}", b""),
        ).status == 207
        path = base + "calendar-canary/event.ics"
        assert dav_world.request("PUT", path, SAMPLE_VCALENDAR_VEVENT, content_type="text/calendar").status == 201
        assert dav_world.request("GET", path).status == 200

    frozen = activity.snapshot(time.time(), "test")
    assert frozen.owners == {owner}
    assert {row["code"] for row in frozen.payload["entries"]} == {
        "dav_other_discovery_responded", "dav_other_discovery_rejected",
        "dav_tasks_discovery_responded", "dav_contacts_read_responded",
        "dav_calendar_write_responded", "dav_calendar_read_responded", "dav_sign_in_succeeded",
    }
    for private in (USERNAME, owner, "calendar-canary", "contacts-canary", "tasks-canary", "service="):
        assert private not in caplog.text


def test_calendar_collection_put_returns_its_current_etag(dav_world):
    path = f"/{USERNAME}/fresh-calendar/"
    calendar = b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Example//EN\r\nEND:VCALENDAR\r\n"
    response = dav_world.request("PUT", path, calendar, content_type="text/calendar")
    assert response.status == 201
    assert response.headers["ETag"] == dav_world.collection("fresh-calendar").etag


def hrefs(response):
    assert response.status == 207, response.body
    return [unquote(element.text or "") for element in ET.fromstring(response.body).iter(DAV + "href")]


@pytest.mark.parametrize("method", ["MKCOL", "MKCALENDAR"])
def test_created_collection_keeps_requested_path(dav_world, method):
    world = dav_world
    assert create(world, method=method).status == 201
    (row,) = list(models.CollectionEntity.select())
    assert row.uid != "chosen", "fixture must use an independently generated UID"
    path = f"/{USERNAME}/chosen/"
    response = world.request("PROPFIND", path, PROPS)
    assert response.status == 207, "the created URL must remain discoverable"
    assert world.request("PROPPATCH", path, PATCH).status == 207
    listing = hrefs(world.request("PROPFIND", f"/{USERNAME}/", PROPS, {"HTTP_DEPTH": "1"}))
    assert listing.count(path) == 1
    assert f"/{USERNAME}/{row.uid}/" not in listing
    # Reopen the database and restore a new independent account session.
    world.database.close()
    world.database.connect()
    assert world.request("PROPFIND", path, PROPS).status == 207
    if method == "MKCOL":
        assert world.request("PUT", path + "one.vcf", _vcard("one", "One")).status == 201
        expected_fn = "FN:🔒 One"
        assert expected_fn.encode() in world.request("GET", path + "one.vcf").body
        report = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""))
        assert report.status == 207
        assert path + "one.vcf" in hrefs(report)
        multiget = f'''<cr:addressbook-multiget xmlns:d="DAV:"
        xmlns:cr="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/>
        <cr:address-data/></d:prop><d:href>{path}one.vcf</d:href></cr:addressbook-multiget>'''
        response = world.request("REPORT", path, multiget)
        assert response.status == 207
        address_data = ET.fromstring(response.body).findtext(".//{urn:ietf:params:xml:ns:carddav}address-data")
        assert address_data and expected_fn in address_data
    else:
        from tests.conftest import SAMPLE_VCALENDAR_VEVENT
        put = world.request("PUT", path + "one.ics", SAMPLE_VCALENDAR_VEVENT,
                            content_type="text/calendar")
        assert put.status == 201
        assert world.request("GET", path + "one.ics").status == 200
    assert world.request("DELETE", path).status == 200
    assert world.request("PROPFIND", path, PROPS).status == 404


@pytest.mark.parametrize("method, expected", [("MKCOL", 405), ("MKCALENDAR", 409)])
def test_repeated_collection_create_does_not_create_again(dav_world, method, expected):
    assert create(dav_world, method=method).status == 201
    assert create(dav_world, method=method).status == expected
    assert len(dav_world.created_collections) == 1
    assert models.CollectionEntity.select().count() == 1


def test_collection_delete_frees_requested_path(dav_world):
    world = dav_world
    assert create(world).status == 201
    path = f"/{USERNAME}/chosen/"
    first_report = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""))
    assert first_report.status == 207
    old_token = ET.fromstring(first_report.body).findtext(DAV + "sync-token")
    old = models.CollectionEntity.get()
    assert world.request("DELETE", path).status == 200
    assert create(world).status == 201
    old = models.CollectionEntity.get_by_id(old.id)
    assert old.deleted and old.dirty
    assert getattr(old, "dav_href", None) is None
    live = models.CollectionEntity.get(models.CollectionEntity.deleted == False)  # noqa: E712
    assert live.id != old.id and live.uid != old.uid
    assert world.request("PROPFIND", path, PROPS).status == 207
    old_report = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", old_token.encode()))
    assert old_report.status == 403 and b"valid-sync-token" in old_report.body


@pytest.mark.parametrize("retire", ["local", "remote", "membership"])
def test_logical_collection_deletion_releases_alias(dav_world, retire):
    world = dav_world
    assert create(world).status == 201
    row = models.CollectionEntity.get()
    assert getattr(row, "dav_href", None) == "chosen"
    models.CollectionEntity.update(new=False, dirty=False).where(
        models.CollectionEntity.id == row.id
    ).execute()
    if retire == "local":
        world.service().get(row.uid).delete()
    else:
        obj = world.remote.store.load(row.eb_col)
        obj.deleted = retire == "remote"
        world.remote.queue_collection_page(*([obj] if retire == "remote" else []),
                                            stoken="collection-page-after")
        page = world.remote.collection_pages.popleft()
        page.removed_memberships = [row.uid] if retire == "membership" else []
        assert world.service()._apply_collection_list_page(world.remote.col_mgr, page) == (
            True, "collection-page-after",
        )
    retired = models.CollectionEntity.get_by_id(row.id)
    assert retired.deleted and retired.dav_href is None
    assert create(world).status == 201


def test_initialization_releases_alias_left_on_deleted_collection(dav_world):
    world = dav_world
    row = world.add_collection()
    models.CollectionEntity.update(deleted=True, dav_href="chosen").where(
        models.CollectionEntity.id == row.id
    ).execute()
    from silentsuite_bridge import local_cache
    local_cache._ensure_cache_tables(world.database)
    assert models.CollectionEntity.get_by_id(row.id).dav_href is None
    assert create(world).status == 201


def test_remote_uid_alias_collision_has_bounded_diagnostic(dav_world, caplog):
    world = dav_world
    owner = world.add_collection(uid="owner")
    models.CollectionEntity.update(dav_href="reserved-alias").where(
        models.CollectionEntity.id == owner.id
    ).execute()
    incoming = world.remote.store.load(owner.eb_col)
    incoming.uid = "reserved-alias"
    world.remote.queue_collection_page(incoming, stoken="conflict-page")
    page = world.remote.collection_pages.popleft()
    with caplog.at_level("WARNING", logger="silentsuite-bridge.cache"):
        with pytest.raises(local_cache.DavCollectionPathError):
            world.service()._apply_collection_list_page(world.remote.col_mgr, page)
    messages = [record.getMessage() for record in caplog.records
                if record.name == "silentsuite-bridge.cache"]
    assert messages == ["Collection list rejected (dav_collection_path_conflict)"]
    assert models.CollectionEntity.select().count() == 1
    assert models.User.get_by_id(world.user.id).stoken is None


@pytest.mark.parametrize("segment", ["unsafe:name", "unsafe name", "a" * 256])
def test_collection_create_refuses_unsafe_segment(dav_world, segment):
    result = create(dav_world, path=segment)
    assert result.status in {400, 403, 409}
    assert dav_world.created_collections == []
    assert models.CollectionEntity.select().count() == 0


def test_collection_alias_keeps_read_only_rights(dav_world):
    assert create(dav_world).status == 201
    row = models.CollectionEntity.get()
    obj = dav_world.remote.store.load(row.eb_col)
    obj.access_level = 1
    row.eb_col = dav_world.remote.store.save(obj)
    row.new = False
    row.save()
    path = f"/{USERNAME}/chosen/"
    assert dav_world.request("PROPFIND", path, PROPS).status == 207
    assert dav_world.request("PUT", path + "one.vcf", _vcard("one", "One")).status == 403
    assert dav_world.request("DELETE", path).status == 403


def test_existing_collection_uid_is_not_a_new_alias(dav_world):
    dav_world.add_collection(uid="chosen")
    assert create(dav_world).status == 405
    assert dav_world.created_collections == []


def test_generated_collection_uid_cannot_take_another_alias(dav_world):
    assert create(dav_world, path="sdk-collection-1").status == 201
    response = create(dav_world, path="second")
    assert response.status == 400
    assert models.CollectionEntity.select().count() == 1
    dav_world.remote.col_mgr.upload.assert_not_called()


def test_managed_birthdays_remains_read_only_through_alias(dav_world):
    from silentsuite_bridge.birthdays import marker_content

    assert create(dav_world, method="MKCALENDAR").status == 201
    row = models.CollectionEntity.get()
    sdk = dav_world.remote.store.load(row.eb_col)
    sdk.content = marker_content("active")
    row.eb_col = dav_world.remote.store.save(sdk)
    row.save()
    assert dav_world.request("PROPFIND", f"/{USERNAME}/chosen/", PROPS).status == 207
    assert dav_world.request("DELETE", f"/{USERNAME}/chosen/").status == 403


def test_collection_alias_is_not_accessible_through_another_account(dav_world):
    assert create(dav_world).status == 201
    response = dav_world.request("PROPFIND", "/other@example.test/chosen/", PROPS)
    assert response.status in {403, 404}


@pytest.mark.parametrize("kind", ["etebase.vcard", "etebase.vevent", "etebase.vtodo"])
@pytest.mark.parametrize("body", [b"", ALLPROP_BODY, PROPNAME_BODY], ids=["empty", "allprop", "propname"])
@pytest.mark.parametrize("home", [False, True], ids=["collection", "home"])
def test_propfind_forms_on_real_collections(dav_world, kind, body, home):
    dav_world.add_collection(kind=kind, description="Description", color="#123456", mtime=42)
    path = f"/{USERNAME}/" + ("" if home else "contacts/")
    response = dav_world.request("PROPFIND", path, body, {"HTTP_DEPTH": "1" if home else "0"})
    assert response.status == 207, response.body
    root = ET.fromstring(response.body)
    assert root.find(".//" + DAV + "displayname") is not None
    assert root.find(".//mtime") is None
    if body != PROPNAME_BODY:
        assert root.findtext(".//" + DAV + "displayname") == "Contacts"


def test_collection_cache_upgrade_keeps_legacy_columns(dav_world):
    row = dav_world.add_collection()
    old_columns = ["id", "local_user_id", "uid", "eb_col", "new", "dirty", "deleted",
                   "stoken", "local_stoken", "dav_revision"]
    old_values = dav_world.database.execute_sql(
        "SELECT " + ",".join(old_columns) + " FROM collectionentity WHERE id=?", (row.id,)
    ).fetchone()
    local_cache._ensure_cache_tables(dav_world.database)
    assert dav_world.database.execute_sql(
        "SELECT " + ",".join(old_columns) + " FROM collectionentity WHERE id=?", (row.id,)
    ).fetchone() == old_values
    assert models.Config.get().db_version == 1


# ---------------------------------------------------------------------------
# Birthdays calendars (marker in the cached collection content)
# ---------------------------------------------------------------------------

GENERATED_UID = "ss-bday1-" + "0" * 32


def _event(uid, summary="Event"):
    return (
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//Test//EN\r\nBEGIN:VEVENT\r\n"
        f"UID:{uid}\r\nDTSTAMP:20240101T000000Z\r\nDTSTART;VALUE=DATE:19720315\r\n"
        f"DTEND;VALUE=DATE:19720316\r\nSUMMARY:{summary}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )


def _calendar(world, uid, state=None, items=(), content=None):
    """A cached calendar named "Birthdays", marked active/retired or (state None) ordinary,
    holding the given (href, uid) events."""
    from etebase import CollectionAccessLevel

    from silentsuite_bridge.birthdays import marker_content
    from tests.dav_fixtures import SdkCollection, SdkItem

    sdk = SdkCollection(uid, "etebase.vevent", {"name": "Birthdays"})
    sdk.access_level = CollectionAccessLevel.Admin
    if content is not None:
        sdk.content = content
    elif state is not None:
        sdk.content = marker_content(state)
    row = models.CollectionEntity.create(local_user=world.user, uid=uid, eb_col=world.remote.store.save(sdk))
    for href, event_uid in items:
        item = SdkItem("remote-" + href, {"name": event_uid, "dav_href": href}, _event(event_uid).encode())
        world.service()._apply_pulled_item(row, world.remote.store.load(row.eb_col), world.remote.item_mgr, item)
    return row


def _home_listing(world):
    return hrefs(world.request("PROPFIND", f"/{USERNAME}/", PROPS, {"HTTP_DEPTH": "1"}))


def test_discovery_omits_a_retired_birthdays_calendar_and_its_url_is_absent(dav_world):
    world = dav_world
    _calendar(world, "bday-retired", "retired",
              [("generated.ics", GENERATED_UID), ("legacy.ics", "legacy-event@example.com")])
    _calendar(world, "bday-active", "active", [("generated.ics", GENERATED_UID)])
    _calendar(world, "bday-ordinary", None, [("own.ics", "own-event@example.com")])
    _calendar(world, "bday-unreadable", content=b"\xff\xfe not text")

    listing = _home_listing(world)

    assert f"/{USERNAME}/bday-retired/" not in listing
    assert f"/{USERNAME}/bday-active/" in listing
    assert f"/{USERNAME}/bday-ordinary/" in listing
    assert f"/{USERNAME}/bday-unreadable/" in listing
    # A saved direct URL answers like a calendar that does not exist; hiding wrote nothing.
    path = f"/{USERNAME}/bday-retired/"
    assert world.request("PROPFIND", path, PROPS).status == 404
    assert world.request("GET", path + "legacy.ics").status == 404
    assert world.request("GET", path + "generated.ics").status == 404
    world.remote.col_mgr.transaction.assert_not_called()
    world.remote.item_mgr.transaction.assert_not_called()
    assert models.CollectionEntity.get(models.CollectionEntity.uid == "bday-retired").dirty is False


@pytest.mark.parametrize("state", ["active", "retired"])
def test_birthdays_calendar_refuses_dav_writes(dav_world, state):
    world = dav_world
    row = _calendar(world, "bday", state, [("generated.ics", GENERATED_UID), ("legacy.ics", "legacy-event@example.com")])
    path = f"/{USERNAME}/bday/"
    before = _stored_events(world, row)
    assert set(before) == {GENERATED_UID, "legacy-event@example.com"}

    assert world.request("PUT", path + "new.ics", _event("new-event@example.com"),
                         content_type="text/calendar").status == 403
    assert world.request("PUT", path + "legacy.ics", _event("legacy-event@example.com", "Changed"),
                         content_type="text/calendar").status == 403
    assert world.request("DELETE", path + "legacy.ics").status == 403
    assert world.request("DELETE", path + "generated.ics").status == 403
    assert world.request("DELETE", path).status == 403

    assert world.created_items == []
    row = models.CollectionEntity.get_by_id(row.id)
    assert not row.deleted and not row.dirty
    assert models.ItemEntity.select().where(
        (models.ItemEntity.collection == row)
        & ((models.ItemEntity.dirty == True) | (models.ItemEntity.deleted == True))  # noqa: E712
    ).count() == 0
    # Neither state serves the legacy item (active: generated only; retired: absent); it
    # stays stored exactly as it was.
    assert world.request("GET", path + "legacy.ics").status == 404
    assert _stored_events(world, row) == before


def test_ordinary_calendar_named_birthdays_is_listed_and_writable(dav_world):
    world = dav_world
    _calendar(world, "bday", None, [("own.ics", "own-event@example.com")])
    path = f"/{USERNAME}/bday/"

    assert path in _home_listing(world)
    assert world.request("PUT", path + "new.ics", _event("new-event@example.com"),
                         content_type="text/calendar").status == 201
    assert world.request("DELETE", path + "own.ics").status == 200
    assert world.request("DELETE", path).status == 200


CALDAV = "{urn:ietf:params:xml:ns:caldav}"
CALENDAR_QUERY = b"""<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter>
</c:calendar-query>
"""


def _multiget(path, *names):
    refs = "".join(f"<d:href>{path}{name}</d:href>" for name in names)
    return (
        '<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
        f"<d:prop><d:getetag/><c:calendar-data/></d:prop>{refs}</c:calendar-multiget>"
    ).encode()


def _stored_events(world, row):
    """Every cached item of a calendar as {event UID: (stored bytes, envelope)}; all must be
    live and unchanged locally (not deleted, dirty or new)."""
    from silentsuite_bridge import birthdays

    stored = {}
    for cache_item in models.ItemEntity.select().where(models.ItemEntity.collection == row):
        content = bytes(world.remote.store.load(cache_item.eb_item).content)
        stored[birthdays.parse_birthday_event_fields(content)["uid"]] = (content, bytes(cache_item.eb_item))
        assert not cache_item.deleted and not cache_item.dirty and not cache_item.new
    return stored


def _responses(response):
    """{href: (status line or None, calendar-data or None)} of a 207 multistatus."""
    assert response.status == 207, response.body
    found = {}
    for element in ET.fromstring(response.body).iter(DAV + "response"):
        href = unquote(element.findtext(DAV + "href") or "")
        found[href] = (element.findtext(DAV + "status"), element.findtext(".//" + CALDAV + "calendar-data"))
    return found


def _two_item_calendar(world, state):
    return _calendar(world, "bday", state, [("generated.ics", GENERATED_UID), ("legacy.ics", "legacy-event@example.com")])


def test_active_birthdays_calendar_presents_generated_birthdays_only(dav_world):
    world = dav_world
    row = _two_item_calendar(world, "active")
    path = f"/{USERNAME}/bday/"
    before = _stored_events(world, row)
    generated, legacy = path + "generated.ics", path + "legacy.ics"

    listing = hrefs(world.request("PROPFIND", path, PROPS, {"HTTP_DEPTH": "1"}))
    assert generated in listing and legacy not in listing

    response = world.request("GET", generated)
    assert response.status == 200 and GENERATED_UID.encode() in response.body
    assert world.request("GET", legacy).status == 404
    assert world.request("PROPFIND", legacy, PROPS).status == 404

    query = _responses(world.request("REPORT", path, CALENDAR_QUERY, {"HTTP_DEPTH": "1"}))
    assert generated in query and legacy not in query
    assert GENERATED_UID in (query[generated][1] or "")

    multiget = _responses(world.request("REPORT", path, _multiget(path, "generated.ics", "legacy.ics")))
    assert GENERATED_UID in (multiget[generated][1] or "")
    assert multiget.get(legacy, ("404", None))[1] is None
    assert "404" in (multiget.get(legacy, ("404", None))[0] or "")

    sync = hrefs(world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b"")))
    assert generated in sync and legacy not in sync
    assert all(b"legacy-event@example.com" not in world.request(method, path, body, headers).body
               for method, body, headers in [
                   ("PROPFIND", PROPS, {"HTTP_DEPTH": "1"}),
                   ("REPORT", CALENDAR_QUERY, {"HTTP_DEPTH": "1"}),
                   ("REPORT", _multiget(path, "legacy.ics"), None),
               ])

    # Filtering is a read projection only: the stored record keeps its bytes, nothing is written.
    assert _stored_events(world, row) == before
    assert before["legacy-event@example.com"][0] == _event("legacy-event@example.com").encode()
    world.remote.col_mgr.transaction.assert_not_called()
    world.remote.item_mgr.transaction.assert_not_called()


@pytest.mark.parametrize("content", [None, b'{"type":"other","v":1,"state":"active"}'], ids=["unmarked", "foreign-marker"])
def test_ordinary_calendar_named_birthdays_shows_every_item(dav_world, content):
    world = dav_world
    _calendar(world, "bday", None, [("generated.ics", GENERATED_UID), ("legacy.ics", "legacy-event@example.com")],
              content=content)
    path = f"/{USERNAME}/bday/"

    listing = hrefs(world.request("PROPFIND", path, PROPS, {"HTTP_DEPTH": "1"}))
    assert path + "generated.ics" in listing and path + "legacy.ics" in listing
    assert world.request("GET", path + "generated.ics").status == 200
    assert world.request("GET", path + "legacy.ics").status == 200
    query = _responses(world.request("REPORT", path, CALENDAR_QUERY, {"HTTP_DEPTH": "1"}))
    assert path + "legacy.ics" in query


def _set_marker(world, row, state):
    """Change a cached calendar's marker, as a sync would after another client's turn-off."""
    from silentsuite_bridge.birthdays import marker_content

    sdk = world.remote.store.load(row.eb_col)
    sdk.content = marker_content(state)
    row.eb_col = world.remote.store.save(sdk)
    row.save()


def test_turned_off_birthdays_calendar_is_absent_for_dav_reads(dav_world):
    """A client that subscribed while Birthdays was on keeps the calendar and item URLs. Once
    the calendar is retired every read answers 404, as for a calendar that does not exist;
    writes stay refused and nothing stored changes."""
    world = dav_world
    row = _two_item_calendar(world, "active")
    path = f"/{USERNAME}/bday/"
    generated, legacy = path + "generated.ics", path + "legacy.ics"
    before = _stored_events(world, row)
    assert world.request("GET", generated).status == 200
    assert world.request("PROPFIND", path, PROPS, {"HTTP_DEPTH": "1"}).status == 207
    sync = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""))
    token = ET.fromstring(sync.body).findtext(DAV + "sync-token")

    _set_marker(world, row, "retired")

    for depth in ("0", "1"):
        assert world.request("PROPFIND", path, PROPS, {"HTTP_DEPTH": depth}).status == 404
    assert world.request("REPORT", path, CALENDAR_QUERY, {"HTTP_DEPTH": "1"}).status == 404
    assert world.request("REPORT", path, _multiget(path, "generated.ics", "legacy.ics")).status == 404
    assert world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b"")).status == 404
    assert world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", token.encode())).status == 404
    for href in (generated, legacy):
        for method in ("GET", "HEAD", "PROPFIND"):
            response = world.request(method, href, PROPS if method == "PROPFIND" else b"")
            assert response.status == 404, (method, href)
            assert b"legacy-event@example.com" not in response.body
            assert GENERATED_UID.encode() not in response.body
    assert f"/{USERNAME}/bday/" not in _home_listing(world)

    # Writes stay refused by the rights check (403), before the calendar is looked up.
    assert world.request("PUT", legacy, _event("legacy-event@example.com", "Changed"),
                         content_type="text/calendar").status == 403
    assert world.request("DELETE", legacy).status == 403
    assert world.request("DELETE", path).status == 403

    # Nothing stored changed and nothing went to the server.
    assert _stored_events(world, row) == before
    assert before["legacy-event@example.com"][0] == _event("legacy-event@example.com").encode()
    assert world.created_items == []
    world.remote.col_mgr.transaction.assert_not_called()
    world.remote.item_mgr.transaction.assert_not_called()
    row = models.CollectionEntity.get_by_id(row.id)
    assert not row.deleted and not row.dirty


@pytest.mark.parametrize("content", [None, b'{"type":"other","v":1,"state":"retired"}', b"\xff\xfe not text"],
                         ids=["unmarked", "foreign-marker", "unreadable"])
def test_ordinary_calendar_reads_are_not_hidden(dav_world, content):
    world = dav_world
    _calendar(world, "bday", None, [("generated.ics", GENERATED_UID), ("legacy.ics", "legacy-event@example.com")],
              content=content)
    path = f"/{USERNAME}/bday/"

    assert world.request("PROPFIND", path, PROPS).status == 207
    assert world.request("GET", path + "legacy.ics").status == 200
    assert world.request("HEAD", path + "generated.ics").status == 200
    assert world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b"")).status == 207


def _sync_token(response):
    assert response.status == 207, response.body
    return ET.fromstring(response.body).findtext(DAV + "sync-token")


def test_pre_filter_sync_token_of_an_active_birthdays_calendar_forces_a_full_resync(dav_world, monkeypatch):
    """A client that synced the active calendar before generated-only filtering existed holds a
    token for the unfiltered view (legacy item included). That token is refused as an invalid
    sync token, so the client resyncs fully and no longer keeps the legacy item."""
    from silentsuite_bridge import birthdays

    world = dav_world
    row = _two_item_calendar(world, "active")
    path = f"/{USERNAME}/bday/"
    before = _stored_events(world, row)

    # Before the upgrade: no generated-only view, so the legacy item was listed.
    with monkeypatch.context() as old_bridge:
        old_bridge.setattr(birthdays, "is_managed_collection", lambda _collection: False)
        initial = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""))
        assert path + "legacy.ics" in hrefs(initial)
        old_token = _sync_token(initial)

    # After the upgrade, at the same stored revision: the old token is not "no changes".
    stale = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", old_token.encode()))
    assert stale.status == 403 and b"valid-sync-token" in stale.body

    # The full resync shows generated birthdays only, and its token stays valid.
    fresh = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""))
    assert path + "generated.ics" in hrefs(fresh) and path + "legacy.ics" not in hrefs(fresh)
    new_token = _sync_token(fresh)
    assert new_token != old_token
    again = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", new_token.encode()))
    assert path + "legacy.ics" not in hrefs(again)
    assert _sync_token(again) == new_token

    assert _stored_events(world, row) == before
    world.remote.col_mgr.transaction.assert_not_called()
    world.remote.item_mgr.transaction.assert_not_called()


def test_ordinary_calendar_sync_token_stays_valid(dav_world):
    world = dav_world
    _calendar(world, "bday", None, [("generated.ics", GENERATED_UID), ("legacy.ics", "legacy-event@example.com")])
    path = f"/{USERNAME}/bday/"

    initial = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", b""))
    assert path + "legacy.ics" in hrefs(initial)
    token = _sync_token(initial)
    assert "birthdays-generated." not in token

    again = world.request("REPORT", path, SYNC_REPORT.replace(b"{token}", token.encode()))
    assert _sync_token(again) == token


def test_collection_failing_integrity_check_answers_unavailable_not_missing(dav_world):
    """A 404 could make a DAV client discard its copy; an unverifiable collection is unavailable."""
    obj = SdkCollection("tampered", "etebase.vcard", {"name": "Contacts"})
    obj.verify = lambda: False
    row = models.CollectionEntity.create(
        local_user=dav_world.user, uid="tampered", eb_col=dav_world.remote.store.save(obj)
    )
    path = f"/{USERNAME}/tampered/"

    assert dav_world.request("PROPFIND", path, PROPS).status == 503
    assert dav_world.request("PROPFIND", path + "contact-1.vcf", PROPS).status == 503
    assert dav_world.request("PROPFIND", f"/{USERNAME}/", PROPS, {"HTTP_DEPTH": "1"}).status == 503
    row = models.CollectionEntity.get_by_id(row.id)
    assert not row.deleted
