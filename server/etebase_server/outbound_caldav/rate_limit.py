"""One token bucket per authenticated DAV grant."""

import asyncio
import time
from collections import OrderedDict
from threading import Lock

from redis.exceptions import RedisError

from etebase_server.fastapi.redis import redisw

INTERVAL_MS = 100
# Some CalDAV clients repeat discovery before every booking operation.
BURST = 100
REFILL_MS = INTERVAL_MS * BURST
MAX_LOCAL_BUCKETS = 4096

# A bucket can be represented by the millisecond when it will be full again.
# Redis time keeps this independent of the clocks of individual workers.
TAKE_TOKEN = """
local now = redis.call('TIME')
local now_ms = now[1] * 1000 + math.floor(now[2] / 1000)
local interval_ms = tonumber(ARGV[1])
local refill_ms = tonumber(ARGV[2])
local full_at = tonumber(redis.call('GET', KEYS[1])) or now_ms
local next_full_at = math.max(full_at, now_ms) + interval_ms
if next_full_at > now_ms + refill_ms then
    return 0
end
redis.call('SET', KEYS[1], next_full_at, 'PX', refill_ms)
return 1
"""


class LocalBuckets:
    def __init__(self, clock=time.monotonic_ns):
        self.buckets = OrderedDict()
        self.lock = Lock()
        self.clock = clock

    def take(self, grant_id):
        with self.lock:
            now = self.clock() // 1_000_000
            while self.buckets:
                oldest = next(iter(self.buckets))
                if self.buckets[oldest][0] > now - REFILL_MS:
                    break
                self.buckets.popitem(last=False)
            last = self.buckets.get(grant_id)
            if last is None and len(self.buckets) >= MAX_LOCAL_BUCKETS:
                return False
            full_at = max(last[1], now) if last else now
            next_full_at = full_at + INTERVAL_MS
            if next_full_at > now + REFILL_MS:
                return False
            self.buckets[grant_id] = (now, next_full_at)
            self.buckets.move_to_end(grant_id)
            return True


local_buckets = LocalBuckets()


async def take(grant_id):
    """Return True or False for a bucket decision, or None if Redis is unavailable."""
    if not redisw.is_active:
        return local_buckets.take(grant_id)
    try:
        async with asyncio.timeout(0.35):
            return bool(await redisw.redis.eval(
                TAKE_TOKEN, 1, f"outbound-dav:bucket:{grant_id}", INTERVAL_MS, REFILL_MS
            ))
    except (RedisError, TimeoutError):
        return None
