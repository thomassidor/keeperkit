// A cap on password checks: a few at a time, a short queue behind them, and a limit per key (usually the caller's
// address, from http.js limitKey) on how much of that one caller may take. Each check costs scrypt's memory and
// CPU, so guesses sent all at once, from many addresses, can't run the server out of either. A check beyond the
// queue is refused at once (busy, 503), never held; nobody is locked out for longer than the queue takes to drain.
//
//   const checks = createCheckQueue({ running: 2, waiting: 16, perKey: 2 })
//   const ok = await checks.run(() => checkPassword(password, hash), limitKey(req, trustProxy))

const busy = () => Object.assign(new Error('Too many sign-ins at once. Try again in a moment.'), { status: 503, code: 'busy' });

export function createCheckQueue({ running = 2, waiting = 16, perKey = 2 } = {}) {
  if (!(running >= 1) || !(waiting >= 0) || !(perKey >= 1)) throw new Error('running and perKey need at least 1, waiting at least 0.');
  let active = 0;
  const queue = [];          // resolvers of checks waiting for a turn, oldest first
  const byKey = new Map();   // key -> checks running or waiting

  const done = (key) => {
    const left = byKey.get(key) - 1;
    if (left > 0) byKey.set(key, left); else byKey.delete(key);
    const next = queue.shift();
    if (next) next();        // hands the turn on, so `active` stays the same
    else active--;
  };

  return {
    /** Runs check() when there is room, and gives its result; throws `busy` (status 503) at once when there is none. */
    async run(check, key = '') {
      key = String(key);
      const mine = byKey.get(key) || 0;
      if (mine >= perKey) throw busy();
      if (active >= running) {
        if (queue.length >= waiting) throw busy();
        byKey.set(key, mine + 1);
        await new Promise((resolve) => queue.push(resolve));
      } else {
        byKey.set(key, mine + 1);
        active++;
      }
      try { return await check(); } finally { done(key); }
    },
    /** How many checks are running and waiting now. */
    get size() { return { running: active, waiting: queue.length }; },
  };
}
