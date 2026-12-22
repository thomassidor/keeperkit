// Slows down guessing, per key (usually the caller's address, from http.js clientAddress): after each wrong
// try the next must wait 1 s, 2 s, 4 s … up to maxDelayMs, and after `max` wrong tries within windowMs the
// key waits for the window to end. A right try forgets the key. Kept in memory.
//
//   const limiter = createLimiter()
//   const wait = limiter.wait(ip); if (wait) return 429 with Math.ceil(wait / 1000)
//   ok ? limiter.ok(ip) : limiter.fail(ip)

export function createLimiter({ max = 10, windowMs = 15 * 60e3, backoffMs = 1000, maxDelayMs = 60e3, now = Date.now } = {}) {
  const tries = new Map();   // key -> { first, count, last }
  let swept = -Infinity;

  const fresh = (key) => {
    const t = tries.get(key);
    if (t && now() - t.first > windowMs) { tries.delete(key); return null; }
    return t || null;
  };

  return {
    /** Milliseconds the key must wait before its next try; 0 when it may try now. */
    wait(key) {
      const t = fresh(key);
      if (!t) return 0;
      const backoff = Math.min(maxDelayMs, backoffMs * 2 ** (t.count - 1)) - (now() - t.last);
      const blocked = t.count >= max ? windowMs - (now() - t.first) : 0;
      return Math.max(0, backoff, blocked);
    },
    fail(key) {
      // forget keys whose window has passed, so the map can't grow without end; at most once a minute, as going
      // through them all on every wrong try would let many addresses keep the server busy
      if (tries.size > 10000 && now() - swept > 60e3) {
        swept = now();
        for (const [k, t] of tries) if (now() - t.first > windowMs) tries.delete(k);
      }
      const t = fresh(key);
      if (t) { t.count++; t.last = now(); } else tries.set(key, { first: now(), count: 1, last: now() });
    },
    ok(key) { tries.delete(key); },
  };
}
