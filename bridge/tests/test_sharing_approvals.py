"""Owner approval records that External sharing publishers check before publishing."""

import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from etebase import CollectionAccessLevel

from silentsuite_bridge import config, sharing_approvals
from silentsuite_bridge.sharing_approvals import Approval

TYPE = sharing_approvals.COLLECTION_TYPE


def _record(grant_id="grant-1", **overrides):
    data = {
        "v": 1, "grantId": grant_id, "mode": "full", "accessLevel": "read_only",
        "sources": [{"uid": "calendar-1", "kind": "events"}, {"uid": "notebook-1", "kind": "notes"}],
        **overrides,
    }
    return json.dumps(data, separators=(",", ":")).encode()


def _item(content, name="grant-1", deleted=False, verified=True):
    return SimpleNamespace(
        content=content, meta={"name": name}, deleted=deleted, verify=lambda: verified, missing_content=False,
    )


def _collection(uid, items, *, kind=TYPE, access=CollectionAccessLevel.Admin, deleted=False, verified=True):
    manager = Mock()
    manager.list.return_value = SimpleNamespace(data=items, done=True, stoken="cursor")
    return SimpleNamespace(
        uid=uid, collection_type=kind, access_level=access, deleted=deleted, verify=lambda: verified,
    ), manager


def _account(*collections):
    managers = {collection.uid: items for collection, items in collections}
    manager = Mock()
    manager.list.return_value = SimpleNamespace(
        data=[collection for collection, _ in collections], done=True, stoken="cursor",
    )
    manager.get_item_manager.side_effect = lambda collection: managers[collection.uid]
    return SimpleNamespace(get_collection_manager=lambda: manager), manager


def test_only_owned_approval_collections_and_valid_items_count():
    owned = _collection("owned", [
        _item(_record()),
        _item(_record("grant-2"), name="grant-2"),
        _item(_record("grant-3"), name="grant-3", deleted=True),
        _item(_record("grant-4"), name="other-name"),
        _item(_record("grant-5"), name="grant-5", verified=False),
        _item(_record("grant-6", v=2), name="grant-6"),
        _item(b"not json", name="grant-7"),
        # Missing or malformed metadata skips only that record.
        SimpleNamespace(**{**vars(_item(_record("grant-10"))), "meta": None}),
        SimpleNamespace(**{**vars(_item(_record("grant-11"))), "meta": ["grant-11"]}),
        _item(_record("grant-12"), name="grant-12"),
    ])
    second = _collection("second", [_item(_record(accessLevel="read_write"))])
    shared = _collection("shared", [_item(_record("grant-8"), name="grant-8")], access=CollectionAccessLevel.ReadWrite)
    other_type = _collection("calendar", [_item(_record("grant-9"), name="grant-9")], kind="etebase.vevent")
    account, manager = _account(owned, second, shared, other_type)

    approvals = sharing_approvals.load(account)

    assert manager.list.call_args.args[0] == [TYPE]
    sources = frozenset({("calendar-1", "events"), ("notebook-1", "notes")})
    # Several approval collections add up.
    assert approvals == {
        "grant-1": [
            Approval("full", "read_only", sources, "calendar-1"), Approval("full", "read_write", sources, "calendar-1"),
        ],
        "grant-2": [Approval("full", "read_only", sources, "calendar-1")],
        "grant-12": [Approval("full", "read_only", sources, "calendar-1")],
    }
    shared[1].list.assert_not_called()
    other_type[1].list.assert_not_called()


def test_incomplete_listing_is_unavailable():
    account, manager = _account()
    manager.list.return_value = SimpleNamespace(data=[], done=False, stoken=None)
    with pytest.raises(sharing_approvals.ApprovalsUnavailableError):
        sharing_approvals.load(account)


@pytest.mark.parametrize("overrides", [
    {"v": True}, {"grantId": "bad id"}, {"mode": "busy"}, {"accessLevel": "admin"}, {"sources": []},
    {"sources": [{"uid": "calendar-1", "kind": "journal"}]}, {"sources": [{"uid": 3, "kind": "events"}]},
])
def test_malformed_records_are_ignored(overrides):
    assert sharing_approvals.parse(_record(**overrides)) is None


@pytest.mark.parametrize("overrides", [
    {"mode": ["full"]}, {"mode": {"full": 1}}, {"accessLevel": ["read_only"]}, {"grantId": ["grant-1"]},
    {"sources": [{"uid": "calendar-1", "kind": ["events"]}]}, {"sources": [{"uid": ["calendar-1"], "kind": "events"}]},
    {"sources": [{"uid": "calendar-1", "kind": "events", "extra": 1}]},
    {"sources": [{"uid": "bad uid", "kind": "events"}]},
    {"extra": True},
])
def test_records_of_the_wrong_shape_are_ignored_without_hiding_valid_ones(overrides):
    assert sharing_approvals.parse(_record(**overrides)) is None
    account, _ = _account(_collection("owned", [
        _item(_record("grant-2", **overrides), name="grant-2"),
        _item(_record()),
    ]))
    assert set(sharing_approvals.load(account)) == {"grant-1"}


@pytest.mark.parametrize("overrides", [
    {"mode": ["full"]}, {"accessLevel": {"read_only": 1}}, {"id": ["grant-1"]},
    {"sources": [{"uid": "calendar-1", "kind": ["events"]}]}, {"sources": [{"uid": ["calendar-1"], "kind": "events"}]},
])
def test_listings_of_the_wrong_shape_are_refused_without_raising(overrides):
    approvals = {"grant-1": [Approval("full", "read_only", frozenset({("calendar-1", "events")}))]}
    assert sharing_approvals.allows(approvals, _grant())
    assert not sharing_approvals.allows(approvals, _grant(**overrides))


def test_oversized_records_are_ignored():
    assert sharing_approvals.parse(b" " * sharing_approvals.MAX_RECORD_BYTES + _record()) is None


def _grant(**overrides):
    return {
        "id": "grant-1", "mode": "full", "accessLevel": "read_only",
        "sources": [{"uid": "calendar-1", "kind": "events", "token": "t"}], **overrides,
    }


def test_grant_must_stay_within_an_approval():
    sources = frozenset({("calendar-1", "events"), ("tasks-1", "tasks")})
    approvals = {"grant-1": [Approval("full", "read_only", sources)]}
    assert sharing_approvals.allows(approvals, _grant())
    assert not sharing_approvals.allows(approvals, _grant(accessLevel="read_write"))
    assert not sharing_approvals.allows(approvals, _grant(accessLevel="admin"))
    assert not sharing_approvals.allows(approvals, _grant(mode="scheduler"))
    assert not sharing_approvals.allows(approvals, _grant(id="grant-2"))
    assert not sharing_approvals.allows(approvals, _grant(sources=[{"uid": "calendar-1", "kind": "tasks"}]))
    assert not sharing_approvals.allows(approvals, _grant(sources=[
        {"uid": "calendar-1", "kind": "events"}, {"uid": "contacts-1", "kind": "contacts"},
    ]))
    wider = {"grant-1": [Approval("full", "read_write", frozenset({("calendar-1", "events")}))]}
    assert sharing_approvals.allows(wider, _grant())
    assert sharing_approvals.allows(wider, _grant(accessLevel="read_write"))


def test_legacy_scheduler_listing_counts_as_read_write_events():
    approvals = {"grant-1": [Approval("scheduler", "read_write", frozenset({("calendar-1", "events")}), "calendar-1")]}
    listed = {"id": "grant-1", "mode": "scheduler", "sourceUid": "calendar-1", "sources": [{"uid": "calendar-1"}]}
    assert sharing_approvals.allows(approvals, listed)
    read_only = {"grant-1": [Approval("scheduler", "read_only", frozenset({("calendar-1", "events")}), "calendar-1")]}
    assert not sharing_approvals.allows(read_only, listed)


def test_scheduling_share_must_book_into_the_approved_first_calendar():
    record = _record(mode="scheduler", accessLevel="read_write", sources=[
        {"uid": "bookings-1", "kind": "events"}, {"uid": "busy-1", "kind": "events"},
    ])
    grant_id, approval = sharing_approvals.parse(record)
    assert approval.first == "bookings-1"
    approvals = {grant_id: [approval]}

    def listed(*uids, source_uid=None):
        return {
            "id": grant_id, "mode": "scheduler", "sourceUid": source_uid or uids[0],
            "sources": [{"uid": uid, "token": "t"} for uid in uids],
        }

    assert sharing_approvals.allows(approvals, listed("bookings-1", "busy-1"))
    # Busy-only calendars stay a subset check.
    assert sharing_approvals.allows(approvals, listed("bookings-1"))
    assert not sharing_approvals.allows(approvals, listed("busy-1", "bookings-1"))
    assert not sharing_approvals.allows(approvals, listed("busy-1"))
    assert not sharing_approvals.allows(approvals, listed("bookings-1", "busy-1", source_uid="busy-1"))
    # Full-detail shares keep the plain subset check.
    full = {grant_id: [Approval("full", "read_write", approval.sources, "bookings-1")]}
    assert sharing_approvals.allows(full, {**listed("busy-1", "bookings-1"), "mode": "full"})


def test_approval_records_are_never_synced_or_served_over_dav():
    assert TYPE not in config.COL_TYPES
    assert TYPE not in config.DAV_DISCOVERY_TYPES
