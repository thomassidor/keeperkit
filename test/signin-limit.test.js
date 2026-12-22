// The limit on guessing at sign-in (signin-limit.js), by address and by account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createLimiter, createSignInLimit, createUsers, newSecret } from '../src/auth/index.js';

const secret = newSecret();
const MIN = 60e3;

/** A limit on a clock of its own, with accounts whose password is "right". */
function setup(options = {}) {
  const clock = { t: 1_800_000_000_000 };
  const limit = createSignInLimit({ secret, now: () => clock.t, ...options });
  const from = (address, cookies = []) => ({ headers: { cookie: cookies.map((c) => c.split(';')[0]).join('; ') }, socket: { remoteAddress: address } });
  let checked = 0;
  const attempt = (address, login, password, cookies) => limit.run(from(address, cookies), login, async () => { checked++; return password === 'right' && login !== 'nobody' ? { login } : null; });
  /** Wrong tries, each from an address of its own, until one must wait: how many were checked, and the wait. */
  const spread = async (login, n = 1000, net = '10.0') => {
    for (let i = 0; i < n; i++) {
      const { wait } = await attempt(`${net}.${i >> 8}.${i & 255}`, login, 'wrong');
      if (wait) return { tries: i, wait };
    }
    return { tries: n, wait: 0 };
  };
  return { clock, limit, from, attempt, spread, get checked() { return checked; } };
}

test('a right sign-in to one account gives no fresh tries at another', async () => {
  const s = setup();
  let guesses = 0;
  for (let i = 0; i < 200; i++) {
    const { wait } = await s.attempt('192.0.2.1', 'bo', 'wrong');
    if (!wait) guesses++;
    await s.attempt('192.0.2.1', 'mallory', 'right');   // without its cookie
    s.clock.t += 1000;
  }
  assert.ok(guesses <= 10, `${guesses} guesses in 200 seconds`);
  // nor does it with the cookie: it is for mallory's account only
  const { cookies } = await s.attempt('192.0.2.2', 'mallory', 'right');
  for (let i = 0; i < 10; i++) { await s.attempt('192.0.2.2', 'bo', 'wrong', cookies); s.clock.t += MIN; }
  assert.ok((await s.attempt('192.0.2.2', 'bo', 'right', cookies)).wait > 0);
  assert.equal((await s.attempt('192.0.2.2', 'mallory', 'right', cookies)).wait, 0);
});

test('a right sign-in forgets the wrong tries at that same account', async () => {
  const s = setup();
  for (let i = 0; i < 9; i++) { assert.equal((await s.attempt('192.0.2.1', 'bo', 'wrong')).wait, 0); s.clock.t += MIN; }
  assert.ok((await s.attempt('192.0.2.1', 'Bo ', 'right')).who, 'the name as the users table reads it');
  for (let i = 0; i < 9; i++) { assert.equal((await s.attempt('192.0.2.1', 'bo', 'wrong')).wait, 0); s.clock.t += MIN / 2 + i * 5000; }
});

test('guesses at one account are slowed wherever they come from, and never locked', async () => {
  const s = setup();
  assert.deepEqual(await s.spread('bo'), { tries: 20, wait: 30e3 });
  const before = s.checked;
  assert.equal((await s.attempt('192.0.2.1', 'bo', 'right')).wait, 30e3, 'a stranger waits, even with the right password');
  assert.equal(s.checked, before, 'and it is not checked');
  assert.equal((await s.attempt('192.0.2.1', 'ada', 'right')).wait, 0, 'another account is untouched');
  s.clock.t += 30e3;
  assert.ok((await s.attempt('192.0.2.1', 'bo', 'right')).who);
  // an hour of guessing from new addresses: 120 more
  let guesses = 0;
  for (let i = 0; i < 3600; i++) { s.clock.t += 1000; if (!(await s.attempt(`10.9.${i >> 8}.${i & 255}`, 'bo', 'wrong')).wait) guesses++; }
  assert.ok(guesses >= 119 && guesses <= 122, `${guesses} guesses in an hour`);
});

test('tries sent all at once count too', async () => {
  const s = setup();
  let go;
  const gate = new Promise((r) => { go = r; });
  const all = Array.from({ length: 100 }, (_, i) => s.limit.run(s.from(`10.1.0.${i}`), 'bo', () => gate));
  go(null);
  assert.equal((await Promise.all(all)).filter((r) => !r.wait).length, 20);
});

test('one address cannot use up an account for others', async () => {
  const s = setup();
  for (let i = 0; i < 6 * 3600; i++) {   // six hours, a try each second
    await s.attempt('192.0.2.66', 'bo', 'wrong');
    s.clock.t += 1000;
    if (i % 60 === 0) assert.equal((await s.attempt(`10.2.${i / 60 >> 8}.${(i / 60) & 255}`, 'bo', 'right')).wait, 0);
  }
});

test('a browser that signed in before is not held up by strangers, at its own address or a new one', async () => {
  const s = setup();
  const { cookies } = await s.attempt('192.0.2.1', 'bo', 'right');
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^known_browser=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000$/);
  assert.equal(cookies[0].includes('bo'), false);
  await s.spread('bo');
  assert.ok((await s.attempt('198.51.100.7', 'bo', 'right')).wait > 0, 'a new browser at a new address waits');
  assert.ok((await s.attempt('198.51.100.7', 'bo', 'right', cookies)).who, 'the known browser does not');
  assert.ok((await s.attempt('192.0.2.1', 'bo', 'right')).who, 'nor does the known address, without the cookie');
  // a stranger at the same address blocks the address, not the browser
  for (let i = 0; i < 10; i++) { await s.attempt('198.51.100.7', 'ada', 'wrong'); s.clock.t += MIN; }
  assert.ok((await s.attempt('198.51.100.7', 'bo', 'right')).wait > 0);
  assert.ok((await s.attempt('198.51.100.7', 'bo', 'right', cookies)).who);
  // the cookie lasts through a restart: another limit with the same secret
  const later = createSignInLimit({ secret, now: () => s.clock.t });
  for (let i = 0; i < 20; i++) await later.run(s.from(`10.3.0.${i}`), 'bo', () => null);
  assert.ok((await later.run(s.from('198.51.100.9'), 'bo', () => true)).wait > 0);
  assert.equal((await later.run(s.from('198.51.100.9', cookies), 'bo', () => true)).wait, 0);
});

test('a known browser has a limit too, however many cookies there are, and a made-up or old cookie is nothing', async () => {
  const s = setup();
  const { cookies } = await s.attempt('192.0.2.1', 'bo', 'right');
  let guesses = 0;
  for (let i = 0; i < 100; i++) { if (!(await s.attempt(`10.4.0.${i}`, 'bo', 'wrong', cookies)).wait) guesses++; s.clock.t += 5000; }
  assert.ok(guesses <= 10, `${guesses} guesses from one browser`);
  // someone who knew the password once and kept a hundred cookies
  const kept = [];
  for (let i = 0; i < 100; i++) kept.push((await s.attempt(`10.5.0.${i}`, 'ada', 'right')).cookies);
  let tries = 0;
  for (const [i, c] of kept.entries()) if (!(await s.attempt(`10.6.0.${i}`, 'ada', 'wrong', c)).wait) tries++;
  assert.equal(tries, 20);

  await s.spread('cy');
  const [name, value] = cookies[0].split(';')[0].split('=');
  for (const bad of [value, `${value}x`, 'a.b.c', '~~~', `${'a'.repeat(22)}.9999999999999.${'b'.repeat(43)}`, '']) {
    assert.ok((await s.attempt('198.51.100.1', 'cy', 'right', [`${name}=${bad}`])).wait > 0, bad);
  }
  s.clock.t += 366 * 864e5;
  await s.spread('bo');
  assert.ok((await s.attempt('198.51.100.1', 'bo', 'right', cookies)).wait > 0, 'an old cookie');
});

test('one browser stays known to the last five accounts it signed in to', async () => {
  const s = setup();
  let cookies = [];
  for (const login of ['a1', 'a2', 'a3', 'a2', 'a4', 'a5', 'a6']) ({ cookies } = await s.attempt('192.0.2.1', login, 'right', cookies));
  assert.equal(cookies[0].split(';')[0].split('~').length, 5);
  for (const login of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) {
    await s.spread(login);
    assert.equal((await s.attempt('198.51.100.1', login, 'right', cookies)).wait > 0, login === 'a1', login);
  }
});

test('a name nobody has gets the same answers as one that exists', async () => {
  const run = async (login) => {
    const s = setup();
    const answers = [];
    for (let i = 0; i < 40; i++) { answers.push(await s.attempt('192.0.2.1', login, 'wrong')); s.clock.t += 7000; }
    answers.push(await s.spread(login), await s.attempt('192.0.2.9', login, 'wrong'));
    return { answers, checked: s.checked };
  };
  assert.deepEqual(await run('nobody'), await run('bo'));
});

test('a check that throws (busy) counts as no try', async () => {
  const s = setup();
  for (let i = 0; i < 50; i++) {
    await assert.rejects(s.limit.run(s.from('192.0.2.1'), 'bo', () => { throw Object.assign(new Error('busy'), { status: 503 }); }), /busy/);
  }
  assert.ok((await s.attempt('192.0.2.1', 'bo', 'right')).who);
  assert.equal((await s.spread('bo')).tries, 20);
});

test('with createUsers: codes are limited by address, and a right one clears no wrong tries', async () => {
  const users = createUsers(new DatabaseSync(':memory:'), { secret, roles: ['viewer', 'admin'] });
  const { code } = await users.add({ name: 'Mallory', login: 'mallory' });
  const { setupCode } = await users.add({ name: 'Cy', login: 'cy', setup: true });
  await users.add({ name: 'Bo', login: 'bo', password: 'a long password' });
  const s = setup();
  const withCode = (address, typed) => s.limit.run(s.from(address), null, () => users.signInWithCode(typed));
  let guesses = 0;
  for (let i = 0; i < 100; i++) {
    if (!(await withCode('192.0.2.1', 'aaaa-bbbb-cccc')).wait) guesses++;
    await withCode('192.0.2.1', code);
    s.clock.t += 1000;
  }
  assert.ok(guesses <= 10, `${guesses} guesses`);
  // no account to use up: strangers' wrong codes hold up nobody else
  for (let i = 0; i < 100; i++) await withCode(`10.7.0.${i}`, 'aaaa-bbbb-cccc');
  const own = await withCode('192.0.2.2', code);
  assert.equal(own.who.name, 'Mallory');
  // the browser is known to the account the code was for
  await s.spread('mallory');
  assert.equal((await s.attempt('198.51.100.1', 'mallory', 'right', own.cookies)).wait, 0);

  // one form for both: a setup code of one's own with another's name typed is no sign-in to that one
  const either = (login, typed) => s.limit.run(s.from('192.0.2.3'), login, async (key) => await users.signInWithSetupCode(typed) || users.signInWithPassword(login, typed, { key }));
  for (let i = 0; i < 9; i++) { assert.equal((await either('bo', 'wrong')).wait, 0); s.clock.t += MIN; }
  const cy = await either('bo', setupCode);
  assert.equal(cy.who.login, 'cy');
  await either('bo', 'wrong');
  s.clock.t += MIN;
  assert.ok((await either('bo', 'a long password')).wait > 0, 'ten wrong tries, none forgotten');
  await s.spread('bo');
  assert.ok((await s.attempt('198.51.100.2', 'bo', 'right', cy.cookies)).wait > 0, 'nor is the browser known to it');
});

test('remember(): after a passkey sign-in the browser is known too', async () => {
  const s = setup();
  const cookies = s.limit.remember(s.from('192.0.2.1'), 'bo');
  await s.spread('bo');
  assert.ok((await s.attempt('198.51.100.1', 'bo', 'right', cookies)).who);
  assert.deepEqual(s.limit.remember(s.from('192.0.2.1'), null), []);
});

test('the options are checked, and the cookie takes a __Host- name', () => {
  assert.throws(() => createSignInLimit(), /secret/);
  assert.throws(() => createSignInLimit({ secret: 'short' }), /secret/);
  assert.throws(() => createSignInLimit({ secret, accountTries: 0 }), /accountTries/);
  const s = setup({ cookieName: '__Host-known', secure: true, sameSite: 'Strict' });
  assert.match(s.limit.remember(s.from('192.0.2.1'), 'bo')[0], /^__Host-known=.*Path=\/; HttpOnly; SameSite=Strict; .*Secure$/);
});

test('the limiter with parts: a right try at one forgets only that one', () => {
  let t = 0;
  const l = createLimiter({ max: 4, now: () => t });
  const fail = (part) => { l.fail('ip', part); t += MIN; };
  fail('a'); fail('b'); fail('b');
  l.ok('ip', 'b');
  l.ok('ip', 'c');
  fail('a'); fail('a');
  assert.equal(l.wait('ip'), 0, 'three left, all at a');
  fail('b');
  assert.ok(l.wait('ip') > 0);
  l.ok('ip');
  assert.equal(l.wait('ip'), 0);
});
