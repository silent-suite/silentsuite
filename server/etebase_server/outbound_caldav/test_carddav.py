from .dav_xml import A, D
from .test_dav import BASE, FULL_ID, property_values, propfind, request, rows

HOME = f"{BASE}addressbooks/{FULL_ID}/"
BOOK = HOME + "contacts-3/"
NS = 'xmlns:d="DAV:" xmlns:a="urn:ietf:params:xml:ns:carddav"'


def card(uid, name="Synthetic Person", *, version="3.0"):
    return "\r\n".join((
        "BEGIN:VCARD", f"VERSION:{version}", f"UID:{uid}", f"FN:{name}", "N:Person;Synthetic;;;", "END:VCARD", "",
    ))


def card_report(client, name, elements, *, address_data="<a:address-data/>"):
    return request(
        client, "REPORT", BOOK, account="full", depth="1",
        body=f'<a:{name} {NS}><d:prop><d:getetag/>{address_data}</d:prop>{elements}</a:{name}>',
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


def test_carddav_preserves_both_advertised_versions(mixed_wire):
    client, store = mixed_wire
    discovered = request(
        client, "PROPFIND", BOOK, account="full", depth="0",
        body=f"<d:propfind {NS}><d:prop><a:supported-address-data/></d:prop></d:propfind>",
    )
    supported = property_values(rows(discovered)[BOOK])[A + "supported-address-data"]
    assert [entry.get("version") for entry in supported] == ["3.0", "4.0"]
    three, four = BOOK + "three.vcf", BOOK + "four.vcf"
    bodies = {three: card("v3"), four: card("urn:uuid:synthetic-v4", version="4.0")}
    for path, body in bodies.items():
        result = request(client, "PUT", path, account="full", body=body, headers={"Content-Type": "text/vcard"})
        assert result.status_code == 201
        assert request(client, "GET", path, account="full").content == body.encode()
    discovered = rows(card_report(client, "addressbook-query", "<a:filter/>"))
    assert {path: property_values(row)[A + "address-data"].text for path, row in discovered.items()} == bodies

    hrefs = f"<d:href>{three}</d:href><d:href>{four}</d:href>"
    selected = rows(card_report(client, "addressbook-multiget", hrefs, address_data='<a:address-data version="4.0"/>'))
    assert property_values(selected[four])[A + "address-data"].text == bodies[four]
    assert A + "address-data" not in property_values(selected[three])
    assert D + "getetag" in property_values(selected[three])
    assert card_report(
        client, "addressbook-multiget", hrefs, address_data='<a:address-data version="2.1"/>',
    ).status_code == 403
    for invalid in (
        card("legacy", version="2.1"),
        bodies[four].replace("UID:urn:uuid:synthetic-v4\r\n", ""),
        bodies[four] + bodies[three],
    ):
        response = request(client, "PUT", BOOK + "invalid.vcf", account="full", body=invalid,
                           headers={"Content-Type": "text/vcard"})
        assert response.status_code == 403
    assert len(store.calls) == 2
