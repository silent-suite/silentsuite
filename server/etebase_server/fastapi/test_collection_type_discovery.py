"""Collection discovery for the proposed external calendar type."""

from etebase_server.django import models
from etebase_server.fastapi import test_list_limits
from etebase_server.fastapi.conftest import decode_response, msgpack_post
from etebase_server.fastapi.test_list_limits import COLLECTION_PREFIX, _add_collection, _token, _uid

client = test_list_limits.client

# These stand in for the opaque type bytes the SDK sends for one account.
CALENDAR_TYPE = b"etebase.vevent"
EXTERNAL_CALENDAR_TYPE = b"silentsuite.external.vevent.v1"


def _create_collection(client, headers, collection_type):
    uid = _uid("col")
    response = msgpack_post(
        client,
        f"{COLLECTION_PREFIX}/",
        {
            "collectionType": collection_type,
            "collectionKey": b"\x01" * 32,
            "item": {
                "uid": uid,
                "version": 1,
                "content": {"uid": _uid("rev"), "meta": b"{}", "deleted": False, "chunks": []},
            },
        },
        headers=headers,
    )
    assert response.status_code == 201, response.content
    return uid


def _list_collection_types(client, headers, *collection_types):
    response = msgpack_post(
        client,
        f"{COLLECTION_PREFIX}/list_multi/",
        {"collectionTypes": list(collection_types)},
        headers=headers,
    )
    assert response.status_code == 200, response.content
    page = decode_response(response)
    assert page["done"]
    return {entry["item"]["uid"]: entry["collectionType"] for entry in page["data"]}


def test_list_multi_keeps_owner_private_external_calendar_out_of_old_type_filter(client, user_factory):
    owner = user_factory("type-discovery-owner", email="type-discovery-owner@example.com")
    headers = {"Authorization": f"Token {_token(owner)}"}
    calendar_uid = _create_collection(client, headers, CALENDAR_TYPE)
    replica_uid = _create_collection(client, headers, EXTERNAL_CALENDAR_TYPE)

    replica = models.Collection.objects.get(uid=replica_uid)
    assert replica.owner_id == owner.pk
    membership = replica.members.select_related("collectionType").get()
    assert membership.user_id == owner.pk
    assert membership.accessLevel == models.AccessLevels.ADMIN
    assert membership.collectionType is not None
    assert membership.collectionType.owner_id == owner.pk
    assert bytes(membership.collectionType.uid) == EXTERNAL_CALENDAR_TYPE

    # Older memberships may have no type. The API includes them regardless of
    # the requested types and sends null as their membership type.
    legacy = _add_collection(owner)
    legacy.members.filter(user=owner).update(collectionType=None)
    assert _list_collection_types(client, headers) == {legacy.uid: None}
    assert _list_collection_types(client, headers, CALENDAR_TYPE) == {
        calendar_uid: CALENDAR_TYPE,
        legacy.uid: None,
    }
    assert _list_collection_types(client, headers, EXTERNAL_CALENDAR_TYPE) == {
        replica_uid: EXTERNAL_CALENDAR_TYPE,
        legacy.uid: None,
    }

    other_user = user_factory("type-discovery-other", email="type-discovery-other@example.com")
    other_headers = {"Authorization": f"Token {_token(other_user)}"}
    assert _list_collection_types(client, other_headers, EXTERNAL_CALENDAR_TYPE) == {}
