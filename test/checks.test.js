// The cap on password checks: turns, the queue, the limit per key, and createUsers taking turns.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createCheckQueue, createUsers, newSecret } from '../src/auth/index.js';

// a check that ends when its gate is opened
const gated = () => {
  let open;
  const gate = new Promise((r) => { open = r; });
  return { check: () => gate, open: (v = true) => open(v) };
};

test('checks take turns: running at a time, waiting behind them, the rest refused at once', async () => {
  const checks = createCheckQueue({ running: 1, waiting: 1, perKey: 5 });
  const a = gated(), b = gated();
  const ra = checks.run(a.check, 'x');
  const rb = checks.run(b.check, 'y');
  assert.deepEqual(checks.size, { running: 1, waiting: 1 });
  await assert.rejects(checks.run(() => true, 'z'), (e) => e.code === 'busy' && e.status === 503);
  a.open('a');
  assert.equal(await ra, 'a');
  assert.deepEqual(checks.size, { running: 1, waiting: 0 });   // b has the turn
  b.open('b');
  assert.equal(await rb, 'b');
  assert.deepEqual(checks.size, { running: 0, waiting: 0 });
  assert.equal(await checks.run(() => 'free'), 'free');
});

test('one key cannot take every turn, and a failing check hands its turn on', async () => {
  const checks = createCheckQueue({ running: 1, waiting: 8, perKey: 2 });
  const a = gated();
  const ra = checks.run(a.check, 'guesser');
  const rb = checks.run(() => { throw new Error('bad hash'); }, 'guesser');
  await assert.rejects(checks.run(() => true, 'guesser'), { code: 'busy' });
  const rc = checks.run(() => 'admin', 'admin');   // another address still gets in line
  a.open(false);
  assert.equal(await ra, false);
  await assert.rejects(rb, /bad hash/);
  assert.equal(await rc, 'admin');
  assert.deepEqual(checks.size, { running: 0, waiting: 0 });
  assert.equal(await checks.run(() => 'again', 'guesser'), 'again');
});

test('checks without a key count only towards the totals', async () => {
  const checks = createCheckQueue({ running: 1, waiting: 3, perKey: 1 });
  const a = gated();
  const runs = [checks.run(a.check), checks.run(() => 2), checks.run(() => 3, ''), checks.run(() => 4, undefined)];
  await assert.rejects(checks.run(() => 5), { code: 'busy' });   // the queue is full, not a key
  a.open(1);
  assert.deepEqual(await Promise.all(runs), [1, 2, 3, 4]);
});

test('the settings are checked', () => {
  assert.throws(() => createCheckQueue({ running: 0 }));
  assert.throws(() => createCheckQueue({ perKey: 0 }));
  assert.throws(() => createCheckQueue({ waiting: -1 }));
});

test('createUsers checks passwords through the cap, and false turns it off', async () => {
  const seen = [];
  const checks = { run: (f, key) => { seen.push(key); return f(); } };
  const users = createUsers(new DatabaseSync(':memory:'), { secret: newSecret(), checks });
  const { user: u } = await users.add({ name: 'Bo', role: 'admin', login: 'bo', password: 'a long password' });
  assert.equal((await users.signInWithPassword('bo', 'a long password', { key: '10.0.0.1' })).id, u.id);
  assert.equal(await users.signInWithPassword('nobody', 'a long password', { key: '10.0.0.2' }), null);
  assert.deepEqual(seen, ['10.0.0.1', '10.0.0.2']);

  const full = { run: () => { throw Object.assign(new Error('busy'), { status: 503, code: 'busy' }); } };
  const busy = createUsers(new DatabaseSync(':memory:'), { secret: newSecret(), checks: full });
  await busy.add({ name: 'Bo', role: 'admin', login: 'bo', password: 'a long password' });
  await assert.rejects(busy.signInWithPassword('bo', 'a long password'), { code: 'busy' });

  const off = createUsers(new DatabaseSync(':memory:'), { secret: newSecret(), checks: false });
  await off.add({ name: 'Bo', role: 'admin', login: 'bo', password: 'a long password' });
  assert.ok(await off.signInWithPassword('bo', 'a long password'));
});
