import pytest

from .dav_xml import D
from .test_dav import BASE, FULL_ID, property_values, propfind, request, rows

HOME = f"{BASE}notes/{FULL_ID}/"
NOTES = HOME + "notes-4/"
NOTE = NOTES + "meeting-4f2ac9.md"
MARKDOWN = '---\ntitle: "Meeting"\nmodified: 2026-12-11T00:00:00.000Z\n---\n# Agenda\r\n1. café\n'


def put(client, body, **headers):
    return request(client, "PUT", NOTE, account="full", body=body, headers={"Content-Type": "text/markdown", **headers})


def test_notes_webdav_discovery_reads_and_conditional_writes(mixed_wire):
    client, store = mixed_wire
    assert put(client, MARKDOWN, **{"If-None-Match": "*"}).status_code == 201
    assert store.calls[0][1:6] == ("notes-4", "meeting-4f2ac9.md", "PUT", "meeting-4f2ac9.md", MARKDOWN)
    props = "<d:resourcetype/><d:getetag/><d:getcontenttype/><d:getcontentlength/>"
    assert set(rows(propfind(client, BASE, props, depth="1", account="full"))) == {BASE, HOME}
    assert set(rows(propfind(client, HOME, props, depth="1", account="full"))) == {HOME, NOTES}
    listing = propfind(client, NOTES, props, depth="1", account="full")
    assert listing.headers["dav"] == "1"
    assert set(rows(listing)) == {NOTES, NOTE}
    properties = property_values(rows(listing)[NOTE])
    assert properties[D + "getcontenttype"].text == "text/markdown; charset=utf-8"
    assert int(properties[D + "getcontentlength"].text) == len(MARKDOWN.encode())

    response = request(client, "GET", NOTE, account="full")
    assert response.content == MARKDOWN.encode()
    etag = response.headers["etag"]
    assert property_values(rows(propfind(client, NOTE, props, account="full"))[NOTE])[D + "getetag"].text == etag
    assert request(client, "GET", NOTE, account="full", headers={"If-None-Match": etag}).status_code == 304
    replayed = put(client, MARKDOWN, **{"If-None-Match": "*"})
    assert replayed.status_code == 201 and replayed.headers["etag"] == etag
    assert put(client, "Changed body", **{"If-None-Match": "*"}).status_code == 412
    assert put(client, "Changed body").status_code == 428
    assert put(client, "Changed body", **{"If-Match": '"wrong"'}).status_code == 412
    changed = put(client, "", **{"If-Match": etag})
    assert changed.status_code == 204 and changed.headers["etag"] != etag
    assert request(client, "GET", NOTE, account="full").content == b""
    assert request(
        client, "DELETE", NOTE, account="full", headers={"If-Match": changed.headers["etag"]},
    ).status_code == 204
    assert request(client, "GET", NOTE, account="full").status_code == 404


@pytest.mark.parametrize("method", ("LOCK", "MOVE", "COPY", "REPORT", "MKCOL"))
def test_notes_support_webdav_class_one_methods(mixed_wire, method):
    client, store = mixed_wire
    assert request(client, method, NOTE, account="full").status_code == 405
    assert not store.calls


def test_read_only_blocks_mutations_even_when_stale(mixed_wire):
    client, store = mixed_wire
    assert put(client, MARKDOWN, **{"If-None-Match": "*"}).status_code == 201
    snapshot = store.snapshots[FULL_ID]
    snapshot["accessLevel"] = "read_only"
    privileges = propfind(client, NOTES, "<d:current-user-privilege-set/>", account="full")
    assert rows(privileges)[NOTES].find(f".//{D}read") is not None
    assert rows(privileges)[NOTES].find(f".//{D}bind") is None
    allowed = request(client, "OPTIONS", NOTE, account="full").headers["allow"]
    assert "PUT" not in allowed and "DELETE" not in allowed
    assert request(client, "GET", NOTE, account="full").status_code == 200
    snapshot["fresh"] = False
    assert request(client, "GET", NOTE, account="full").status_code == 503
    assert put(client, "Updated").status_code == 403
    assert request(client, "DELETE", NOTE, account="full").status_code == 403
    assert request(client, "MKCOL", HOME + "new/", account="full").status_code == 403
    assert len(store.calls) == 1
