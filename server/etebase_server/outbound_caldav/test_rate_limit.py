from . import rate_limit
from .test_dav import BASE, request
from .test_dav import wire  # noqa: F401


def test_recipient_rate_limit_is_per_grant_and_refills(wire, monkeypatch):
    client, _ = wire
    now_ms = 100_000
    monkeypatch.setattr(rate_limit, "local_buckets", rate_limit.LocalBuckets(clock=lambda: now_ms * 1_000_000))
    for _ in range(10):
        assert client.request("OPTIONS", BASE).status_code == 401
    for _ in range(rate_limit.BURST):
        assert request(client, "OPTIONS", BASE, account="full").status_code == 200
    exhausted = request(client, "OPTIONS", BASE, account="full")
    assert exhausted.status_code == 429
    assert exhausted.headers["retry-after"] == "1"
    assert "no-store" in exhausted.headers["cache-control"]
    assert request(client, "OPTIONS", BASE, account="scheduler").status_code == 200
    now_ms += rate_limit.INTERVAL_MS - 1
    assert request(client, "OPTIONS", BASE, account="full").status_code == 429
    now_ms += 1
    assert request(client, "OPTIONS", BASE, account="full").status_code == 200
    assert request(client, "OPTIONS", BASE, account="full").status_code == 429
