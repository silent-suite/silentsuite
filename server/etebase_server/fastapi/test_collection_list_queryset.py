"""The collection list batches its page's graph while preserving the wire response."""

from django.db import connection
from django.test.utils import CaptureQueriesContext

from etebase_server.django import models
from etebase_server.fastapi.dependencies import get_collection_queryset
from etebase_server.fastapi.routers.collection import CollectionOut, collection_list_common
from etebase_server.fastapi.test_list_limits import _add_collection, _add_member, _uid
from etebase_server.fastapi.utils import Context


def test_shared_and_removed_memberships_across_pages(user_factory):
    reader = user_factory()
    owner = user_factory("owner", email="owner@example.com")
    start = models.Stoken.objects.create()
    removed = _add_collection(owner)
    removed_token = models.Stoken.objects.create()
    models.CollectionMemberRemoved.objects.create(collection=removed, user=reader, stoken=removed_token)

    shared = _add_collection(owner)
    membership = _add_member(shared, reader, models.AccessLevels.READ_ONLY)
    membership.encryptionKey = b"reader-specific key"
    membership.save(update_fields=["encryptionKey"])
    # Another member's newer token changes the collection token, but the
    # reader's page cursor still follows the reader-scoped list query.
    shared.members.filter(user=owner).update(stoken=models.Stoken.objects.create())
    own = _add_collection(reader)
    later_removed = _add_collection(owner)
    models.CollectionMemberRemoved.objects.create(
        collection=later_removed, user=reader, stoken=models.Stoken.objects.create()
    )
    for uid in ("z", "a"):
        chunk = models.CollectionItemChunk.objects.create(collection=shared, uid=_uid(uid), chunkFile=f"unused/{uid}")
        models.RevisionChunkRelation.objects.create(revision=shared.main_item.content, chunk=chunk)

    def page(cursor):
        return collection_list_common(get_collection_queryset(reader), reader, cursor, 1, "medium")

    first = page(start.uid)
    expected_shared = CollectionOut.from_orm_context(shared, Context(reader, "medium"))
    assert first.data == [expected_shared]
    assert first.data[0].collectionKey == b"reader-specific key"
    assert first.data[0].stoken != first.stoken
    assert first.stoken == membership.stoken.uid
    assert not first.done
    assert [row.uid for row in first.removedMemberships] == [removed.uid]

    second = page(first.stoken)
    assert second.data == [CollectionOut.from_orm_context(own, Context(reader, "medium"))]
    assert second.stoken == own.stoken
    assert second.done
    assert [row.uid for row in second.removedMemberships] == [later_removed.uid]


def test_collection_list_queries_scale_only_with_row_token_reads(user_factory):
    owner = user_factory()
    for _ in range(10):
        _add_collection(owner)

    for size in (1, 10):
        queryset = get_collection_queryset(owner)
        with CaptureQueriesContext(connection) as queries:
            page = collection_list_common(queryset, owner, None, size, "medium")
        assert len(page.data) == size
        # Page, cursor, memberships, main items, revisions and chunks are
        # batched. Each returned row still resolves its own stoken in two reads.
        assert len(queries) <= 6 + 2 * size
