from .dav_xml import A, D
from .test_dav import BASE, FULL_ID, property_values, propfind, request, rows
from .test_dav import mixed_wire, wire  # noqa: F401

HOME = f"{BASE}addressbooks/{FULL_ID}/"
BOOK = HOME + "contacts-3/"
NS = 'xmlns:d="DAV:" xmlns:a="urn:ietf:params:xml:ns:carddav"'


def card(uid, name="Synthetic Person"):
    return "\r\n".join(("BEGIN:VCARD", "VERSION:3.0", f"UID:{uid}", f"FN:{name}", "N:Person;Synthetic;;;", "END:VCARD", ""))


def card_report(client, name, elements):
    return request(
        client, "REPORT", BOOK, account="full", depth="1",
        body=f'<a:{name} {NS}><d:prop><d:getetag/><a:address-data/></d:prop>{elements}</a:{name}>',
    )


def test_carddav_discovery_queries_and_conditional_writes(mixed_wire):
    client, store = mixed_wire
    redirect = client.request("PROPFIND", "/.well-known/carddav", follow_redirects=False)
    assert redirect.status_code == 307
    assert redirect.headers["location"] == BASE
    assert "no-store" in redirect.headers["cache-control"]
    principal = BASE + f"principals/{FULL_ID}/"
    discovery = request(
        client, "PROPFIND", principal, account="full", depth="0",
        body=f"<d:propfind {NS}><d:prop><a:addressbook-home-set/></d:prop></d:propfind>",
    )
    assert property_values(rows(discovery)[principal])[A + "addressbook-home-set"].findtext(D + "href") == HOME

    listing = propfind(client, HOME, "<d:resourcetype/><d:supported-report-set/>", depth="1", account="full")
    assert listing.headers["dav"] == "1, addressbook"
    assert set(rows(listing)) == {HOME, BOOK}
    book = property_values(rows(listing)[BOOK])
    assert book[D + "resourcetype"].find(A + "addressbook") is not None
    assert {node[0][0].tag for node in book[D + "supported-report-set"]} == {
        A + "addressbook-query", A + "addressbook-multiget",
    }

    first, second = BOOK + "person.vcf", BOOK + "other.vcf"
    body = card("A-person", "Renée & friends")
    for path, content in ((first, body), (second, card("B-person"))):
        reply = request(
            client, "PUT", path, body=content, account="full",
            headers={"Content-Type": "text/vcard", "If-None-Match": "*"},
        )
        assert reply.status_code == 201
    assert all(call[1] == "contacts-3" for call in store.calls)
    assert set(rows(card_report(client, "addressbook-query", "<a:filter/>"))) == {first, second}
    filtered = rows(card_report(
        client, "addressbook-query",
        '<a:filter><a:prop-filter name="UID"><a:text-match match-type="equals">'
        'a-person</a:text-match></a:prop-filter></a:filter>',
    ))
    assert set(filtered) == {first}
    assert property_values(filtered[first])[A + "address-data"].text == body
    overseas = f"{BASE}addressbooks/other/contacts-1/person.vcf"
    fetched = rows(card_report(
        client, "addressbook-multiget", f"<d:href>{first}</d:href><d:href>{overseas}</d:href>",
    ))
    assert fetched[overseas].findtext(D + "status") == "HTTP/1.1 404 Not Found"
    assert property_values(fetched[first])[A + "address-data"].text == body
    denied = card_report(
        client, "addressbook-query",
        '<a:filter><a:prop-filter name="FN"><a:text-match match-type="equals">'
        'Synthetic Person</a:text-match></a:prop-filter></a:filter>',
    )
    assert denied.status_code == 403
    assert "Synthetic Person" not in denied.text

    received = request(client, "GET", first, account="full")
    assert received.headers["content-type"] == "text/vcard; charset=utf-8"
    assert received.content == body.encode()
    assert request(client, "DELETE", first, account="full", headers={"If-Match": '"wrong"'}).status_code == 412
    assert request(
        client, "PUT", first, account="full", body=card("A-person", "Renamed"),
        headers={"Content-Type": "text/vcard", "If-Match": received.headers["etag"]},
    ).status_code == 204
    changed = request(client, "GET", first, account="full")
    assert changed.headers["etag"] != received.headers["etag"]
    assert request(
        client, "DELETE", first, account="full", headers={"If-Match": changed.headers["etag"]},
    ).status_code == 204
    assert request(client, "GET", first, account="full").status_code == 404
