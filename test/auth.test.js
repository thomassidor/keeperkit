// Sign-in: password hashes, codes, session cookies, the limiter and users in SQLite (node:sqlite), including
// a table and cookies made the way familykeeper made them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPassword, checkPassword, needsRehash, parseHash, makeCode, normalizeCode, createSessions, createStoredSessions, newSecret, loadSecret, createLimiter, createUsers } from '../src/auth/index.js';

const req = (cookie = '', extra = {}) => ({ headers: { cookie, ...extra }, socket: {} });
const cookieOf = (setCookie) => setCookie.split(';')[0];

test('password hashes: made, checked, and older formats still read', async () => {
  const h = await hashPassword('correct horse battery');
  assert.match(h, /^scrypt:32768:8:3:[\w-]+:[\w-]+$/);
  assert.equal(h.includes('$'), false);
  assert.equal(await checkPassword('correct horse battery', h), true);
  assert.equal(await checkPassword('wrong', h), false);
  assert.equal(await checkPassword('x', 'not a hash'), false);
  assert.equal(await checkPassword(undefined, h), false);
  // as tallykeeper wrote them: standard base64, and "$" in older ones
  const salt = crypto.randomBytes(16), key = crypto.scryptSync('pw-in-old-format', salt, 32, { N: 2 ** 14, r: 8, p: 1 });
  const old = `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
  assert.ok(parseHash(old));
  assert.equal(await checkPassword('pw-in-old-format', old), true);
  assert.equal(needsRehash(old), true, 'N 2^14 is weaker than today');
  assert.equal(needsRehash(h), false);
  const made = (N, p) => old.replace('$16384$8$1$', `$${N}$8$${p}$`);
  assert.equal(needsRehash(made(2 ** 15, 1)), true, 'the settings until 0.9.1');
  assert.equal(needsRehash(made(2 ** 17, 1)), false, 'as strong, with more memory');
  assert.equal(parseHash('scrypt:3:8:1:aaaaaaaaaaaaaaaaaaaaaa:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), null, 'N must be a power of two');
});

test('a wrong password takes the same work for an old hash, a new one and a name nobody has; an old one is made again', async () => {
  const db = new DatabaseSync(':memory:');
  const users = createUsers(db, { secret: newSecret() });
  const password = 'a long password';
  const old = { p1: { N: 2 ** 15, r: 8, p: 1 }, n14: { N: 2 ** 14, r: 8, p: 1 } };
  for (const login of ['new', ...Object.keys(old)]) {
    const { user } = await users.add({ name: login, login, password });
    if (old[login]) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password, old[login]), user.id);
  }
  // the work scrypt did, and the most memory one run took
  const original = crypto.scrypt;
  let work = 0, memory = 0;
  crypto.scrypt = (...a) => { const { N, r, p } = a[3]; work += N * r * p; memory = Math.max(memory, 128 * N * r); return original(...a); };
  const spent = async (login, pw) => { work = 0; const who = await users.signInWithPassword(login, pw); return { who: who?.name ?? null, work }; };
  try {
    const full = 2 ** 15 * 8 * 3;
    for (const login of ['nobody', 'new', 'p1', 'n14']) assert.deepEqual(await spent(login, 'wrong password'), { who: null, work: full }, login);
    for (const login of Object.keys(old)) {
      assert.equal((await spent(login, password)).who, login);
      assert.deepEqual(await spent(login, password), { who: login, work: full }, 'made again the first time');
    }
    assert.equal(memory, 32 * 2 ** 20);
  } finally { crypto.scrypt = original; }
});

test('codes: readable, random, and typed in any case or spacing', () => {
  const c = makeCode();
  assert.match(c, /^[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}$/);
  assert.notEqual(makeCode(), c);
  assert.equal(normalizeCode(` ${c.toUpperCase().replace(/-/g, ' ')} `), c.replace(/-/g, ''));
});

test('sessions: a signed cookie that can not be changed, ends when it expires, and is Secure over HTTPS', () => {
  const s = createSessions({ secret: newSecret(), cookieName: 'app_session', days: 90 });
  const set = s.issue(req(), { subject: 'u7', version: 3 });
  assert.match(set, /^app_session=u7\.\d+\.3\.[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=7776000$/);
  const got = s.read(req(cookieOf(set)));
  assert.equal(got.subject, 'u7');
  assert.equal(got.version, 3);
  assert.equal(s.read(req(cookieOf(set).replace('u7.', 'u8.'))), null, 'another subject');
  assert.equal(s.read(req(cookieOf(set).replace('.3.', '.4.'))), null, 'another version');
  assert.equal(s.read(req(`${cookieOf(set)}é`)), null, 'non-ASCII in the signature does not throw');
  assert.equal(s.read(req()), null);
  assert.equal(createSessions({ secret: newSecret(), cookieName: 'app_session' }).read(req(cookieOf(set))), null, 'another secret');
  const expired = s.issue(req(), { subject: 'u7', days: -1 });
  assert.equal(s.read(req(cookieOf(expired))), null);
  assert.match(s.issue(req('', { 'x-forwarded-proto': 'https' }), { subject: 'u1' }), /; Secure$/);
  assert.match(s.clear(req()), /^app_session=; .*Max-Age=0/);
  assert.throws(() => s.issue(req(), { subject: 'a.b' }), /subject/);
  assert.throws(() => createSessions({ secret: 'short' }), /secret/);
});

test('the limiter: a wait that doubles after each wrong try, a block after too many, forgotten after a right one', () => {
  let t = 0;
  const l = createLimiter({ max: 4, windowMs: 60e3, backoffMs: 1000, maxDelayMs: 4000, now: () => t });
  assert.equal(l.wait('ip'), 0);
  l.fail('ip');
  assert.equal(l.wait('ip'), 1000);
  t += 1000; l.fail('ip');
  assert.equal(l.wait('ip'), 2000);
  t += 2000; l.fail('ip');
  assert.equal(l.wait('ip'), 4000);
  t += 4000; l.fail('ip');
  assert.equal(l.wait('ip'), 60e3 - 7000, 'four wrong tries: wait for the window');
  assert.equal(l.wait('other'), 0);
  l.ok('ip');
  assert.equal(l.wait('ip'), 0);
});

const roles = ['viewer', 'contributor', 'admin'];

test('users with personal codes: sign in, cookies, roles, and a new code or turning off signs them out', async () => {
  const db = new DatabaseSync(':memory:');
  const users = createUsers(db, { secret: newSecret(), roles, cookieName: 'fam', days: { viewer: 90, admin: 30 } });
  assert.equal(users.countAtLeast('admin'), 0);
  const { user: ada, code } = await users.add({ name: '  Ada   Lovelace ', role: 'admin' }, 'cli');
  assert.equal(ada.name, 'Ada Lovelace');
  assert.equal(ada.hasCode, true);
  assert.equal(ada.createdBy, 'cli');
  assert.equal(JSON.stringify(ada).includes('code_hash'), false, 'no secrets in the view');
  assert.equal(users.countAtLeast('admin'), 1);
  assert.equal(users.countAtLeast('viewer'), 1, 'an admin is at least a viewer');

  const signedIn = await users.signInWithCode(code.toUpperCase().replace(/-/g, ' '));
  assert.equal(signedIn.id, ada.id);
  assert.ok(signedIn.lastSeenAt);
  assert.equal(await users.signInWithCode('aaaa-bbbb-cccc'), null);
  assert.equal(await users.signInWithCode(''), null);

  const set = users.cookieFor(req(), signedIn);
  assert.match(set, /Max-Age=2592000/, 'an admin cookie lasts 30 days');
  const browser = req(cookieOf(set));
  assert.equal(users.fromRequest(browser).name, 'Ada Lovelace');
  assert.equal(users.atLeast(users.fromRequest(browser).role, 'contributor'), true);
  assert.equal(users.atLeast('viewer', 'contributor'), false);
  assert.equal(users.atLeast('viewer', 'no-such-role'), false);

  users.update(ada.id, { role: 'viewer' });
  assert.equal(users.fromRequest(browser).role, 'viewer', 'a new role counts at once');
  const { code: code2 } = users.resetCode(ada.id);
  assert.equal(users.fromRequest(browser), null, 'a new code ends the sessions');
  assert.equal(await users.signInWithCode(code), null, 'the old code stops working');
  const again = req(cookieOf(users.cookieFor(req(), await users.signInWithCode(code2))));
  assert.ok(users.fromRequest(again));
  users.setDisabled(ada.id, true);
  assert.equal(users.fromRequest(again), null);
  assert.equal(await users.signInWithCode(code2), null);
  users.setDisabled(ada.id, false);
  assert.ok(await users.signInWithCode(code2));
  assert.equal(users.actorName(`user:${ada.id}`), 'Ada Lovelace');
  assert.equal(users.actorName('cli'), 'cli');
  await assert.rejects(users.add({ name: '' }), (e) => e.status === 400);
  await assert.rejects(users.add({ name: 'X', role: 'boss' }), (e) => e.status === 400 && /viewer, contributor, admin/.test(e.message));
  assert.throws(() => users.update(999, { name: 'x' }), (e) => e.status === 404);
});

test('users with a login name and password: case-blind login, unique names, rehash of weak hashes', async () => {
  const db = new DatabaseSync(':memory:');
  const users = createUsers(db, { secret: newSecret(), roles: ['member', 'admin'] });
  const { user, code } = await users.add({ name: 'Bo', login: 'Bo@Example.com', password: 'a long password' });
  assert.equal(code, null, 'no code when there is a password');
  assert.equal(user.login, 'bo@example.com');
  assert.equal(user.hasPassword, true);
  assert.equal((await users.signInWithPassword('BO@example.com ', 'a long password')).id, user.id);
  assert.equal(await users.signInWithPassword('bo@example.com', 'wrong password'), null);
  assert.equal(await users.signInWithPassword('nobody@example.com', 'a long password'), null);
  await assert.rejects(users.add({ name: 'Bob', login: 'bo@example.com', password: 'another password' }), (e) => e.status === 409);
  await assert.rejects(users.add({ name: 'C', login: 'cc', password: 'short' }), (e) => e.status === 400 && /10 characters/.test(e.message));
  await assert.rejects(users.add({ name: 'C', password: 'long enough password' }), /login name/);

  const browser = req(cookieOf(users.cookieFor(req(), user)));
  assert.ok(users.fromRequest(browser));
  await users.setPassword(user.id, 'a newer long password');
  assert.equal(users.fromRequest(browser), null, 'a new password ends the sessions');
  assert.ok(await users.signInWithPassword('bo@example.com', 'a newer long password'));

  // a weak hash (as an older app made it) is made again at sign-in
  const salt = crypto.randomBytes(16), key = crypto.scryptSync('legacy password!', salt, 32, { N: 2 ** 14, r: 8, p: 1 });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(`scrypt:16384:8:1:${salt.toString('base64')}:${key.toString('base64')}`, user.id);
  assert.ok(await users.signInWithPassword('bo@example.com', 'legacy password!'));
  assert.match(db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id).password_hash, /^scrypt:32768:8:3:/);
  assert.equal(users.list().length, 1);
});

test("familykeeper's users table, codes and cookies carry over with the same secret", async () => {
  const db = new DatabaseSync(':memory:');
  // the table as familykeeper's migration 5 made it, with columns of its own added later
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, note TEXT, code_lookup TEXT UNIQUE,
    code_hash TEXT, session_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, created_by TEXT, disabled_at TEXT,
    last_seen_at TEXT, person_id TEXT, email TEXT, digest INTEGER NOT NULL DEFAULT 0)`);
  const secret = crypto.randomBytes(32).toString('hex');
  // a code stored the way familykeeper's server/auth.mjs did it
  const code = 'abcd-efgh-jkmn', normal = 'abcdefghjkmn';
  const lookup = crypto.createHmac('sha256', secret).update(`user-code:${normal}`).digest('hex');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare("INSERT INTO users (name, role, code_lookup, code_hash, created_at, person_id) VALUES ('Vera', 'viewer', ?, ?, 'x', 'I12')")
    .run(lookup, `${salt}:${crypto.scryptSync(normal, salt, 32).toString('hex')}`);
  // and a session cookie it issued
  const body = `u1.${Date.now() + 864e5}.1`;
  const old = `ft_session=${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;

  const users = createUsers(db, { secret, roles, cookieName: 'ft_session' });
  const vera = await users.signInWithCode(code);
  assert.equal(vera?.name, 'Vera');
  assert.equal(vera.row.person_id, 'I12', "the app's own columns come back in row");
  assert.equal('code_hash' in vera.row, false);
  assert.equal(users.fromRequest(req(old))?.name, 'Vera', 'a session from before still counts');
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  assert.ok(cols.includes('login') && cols.includes('password_hash'), 'the missing columns were added');
});

test('the first admin: a setup code at every start until they choose a password, then nothing', async () => {
  const db = new DatabaseSync(':memory:');
  const users = createUsers(db, { secret: newSecret(), roles: ['member', 'admin'], cookieName: 'app' });
  const first = await users.ensureAdmin({ login: 'Admin@Example.com', name: 'Thomas' });
  assert.equal(first.user.role, 'admin');
  assert.equal(first.user.login, 'admin@example.com');
  assert.equal(first.user.hasPassword, false);
  assert.equal(first.user.hasSetupCode, true);
  assert.ok(Date.parse(first.expiresAt) - Date.now() > 23.9 * 36e5, 'lasts 24 hours');
  assert.match(first.setupCode, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  assert.equal(first.user.hasCode, false, 'no personal code: a setup code is not a way to sign in for good');

  // the next start: the same admin, a new code; the old one stops working
  const second = await users.ensureAdmin({ login: 'admin@example.com' });
  assert.equal(second.user.id, first.user.id);
  assert.equal(users.list().length, 1);
  assert.equal(await users.signInWithSetupCode(first.setupCode), null);

  const me = await users.signInWithSetupCode(second.setupCode.toUpperCase());
  assert.equal(me.mustSetPassword, true);
  const set = users.cookieFor(req(), me);
  const maxAge = Number(/Max-Age=(\d+)/.exec(set)[1]);
  assert.ok(maxAge > 23.9 * 3600 && maxAge <= 24 * 3600, 'the setup session lasts as long as the code');
  const browser = req(cookieOf(set));
  assert.equal(users.fromRequest(browser).mustSetPassword, true, 'the app allows nothing but choosing a password');
  assert.equal(await users.signInWithPassword('admin@example.com', 'anything at all'), null);

  const after = await users.setPassword(me.id, 'my own long password');
  assert.equal(after.hasSetupCode, false);
  assert.equal(after.mustSetPassword, false);
  assert.equal(users.fromRequest(browser), null, 'the setup session ends');
  assert.equal(await users.signInWithSetupCode(second.setupCode), null, 'the code is retired');
  const signedIn = await users.signInWithPassword('admin@example.com', 'my own long password');
  assert.equal(signedIn.mustSetPassword, false);
  assert.equal(users.fromRequest(req(cookieOf(users.cookieFor(req(), signedIn)))).mustSetPassword, false);
  assert.equal(await users.ensureAdmin({ login: 'admin@example.com' }), null, 'an admin with a password: nothing to do');
});

test('setup codes for people added later, and for a reset; they expire', async () => {
  const db = new DatabaseSync(':memory:');
  const users = createUsers(db, { secret: newSecret(), roles: ['member', 'admin'], setupHours: 48 });
  const { user, setupCode, expiresAt, code } = await users.add({ name: 'Bo', login: 'bo@example.com', setup: true }, 'user:1');
  assert.equal(code, null);
  assert.ok(Date.parse(expiresAt) - Date.now() > 47.9 * 36e5, 'setupHours');
  assert.equal(user.hasSetupCode, true);
  await assert.rejects(users.add({ name: 'NoLogin', setup: true }), (e) => e.status === 400);
  const bo = await users.signInWithSetupCode(setupCode);
  await users.setPassword(bo.id, 'bo has a long password');

  // forgot it: the admin hands over a new setup code; the old password still works until a new one is set
  const reset = users.issueSetupCode(bo.id, { hours: 1 });
  assert.ok(await users.signInWithPassword('bo@example.com', 'bo has a long password'));
  assert.equal((await users.signInWithSetupCode(reset.setupCode)).mustSetPassword, true);

  // an expired code signs no one in, and its session stops working
  const browser = req(cookieOf(users.cookieFor(req(), await users.signInWithSetupCode(reset.setupCode))));
  db.prepare('UPDATE users SET setup_expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), bo.id);
  assert.equal(await users.signInWithSetupCode(reset.setupCode), null);
  assert.equal(users.fromRequest(browser), null);
  assert.equal(users.get(bo.id).hasSetupCode, false);
  users.setDisabled(bo.id, true);
  const again = users.issueSetupCode(bo.id);
  assert.equal(await users.signInWithSetupCode(again.setupCode), null, 'a user turned off can not use one');

  assert.throws(() => users.issueSetupCode((users.list().find((u) => u.login === null) || { id: 999 }).id), (e) => e.status === 404 || e.status === 400);
  const secretCols = Object.keys(users.get(bo.id).row).filter((k) => /setup_(lookup|hash)/.test(k));
  assert.deepEqual(secretCols, [], 'setup codes are never shown');
});

test('ensureAdmin gives an admin without a login name the one asked for, and refuses a login someone else has', async () => {
  const db = new DatabaseSync(':memory:');
  const users = createUsers(db, { secret: newSecret(), roles: ['member', 'admin'] });
  const { user: old } = await users.add({ name: 'Old admin', role: 'admin' });
  await users.add({ name: 'Member', login: 'taken@example.com', password: 'a long password!' });
  const r = await users.ensureAdmin({ login: 'boss@example.com' });
  assert.equal(r.user.id, old.id);
  assert.equal(r.user.login, 'boss@example.com');
  const db2 = new DatabaseSync(':memory:');
  const u2 = createUsers(db2, { secret: newSecret(), roles: ['member', 'admin'] });
  await u2.add({ name: 'Member', login: 'taken@example.com', password: 'a long password!' });
  await assert.rejects(u2.ensureAdmin({ login: 'taken@example.com' }), (e) => e.status === 409);
  await assert.rejects(u2.ensureAdmin({}), (e) => e.status === 400);
});

test("an app's own secret columns stay out of user.row", async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL,
    calendar_key TEXT, email TEXT)`);
  const users = createUsers(db, { secret: newSecret(), roles, secretColumns: ['calendar_key'] });
  const { user, code } = await users.add({ name: 'Ada', role: 'admin' });
  db.prepare('UPDATE users SET calendar_key = ?, email = ? WHERE id = ?').run('k3y', 'ada@example.com', user.id);
  const me = users.fromRequest(req(cookieOf(users.cookieFor(req(), await users.signInWithCode(code)))));
  for (const u of [users.get(user.id), users.list()[0], me]) {
    assert.equal('calendar_key' in u.row, false);
    assert.equal(u.row.email, 'ada@example.com', 'other columns of the app still come back');
    assert.equal(JSON.stringify(u).includes('k3y'), false);
  }
});

test('errors carry a code and what the rule was, for an app that words its own messages', async () => {
  const users = createUsers(new DatabaseSync(':memory:'), { secret: newSecret(), roles, minPasswordLength: 12 });
  const is = (code, more = {}) => (e) => e.code === code && Object.entries(more).every(([k, v]) => JSON.stringify(e[k]) === JSON.stringify(v));
  await assert.rejects(users.add({ name: ' ' }), is('name_missing', { status: 400 }));
  await assert.rejects(users.add({ name: 'x'.repeat(81) }), is('name_too_long', { max: 80 }));
  await assert.rejects(users.add({ name: 'X', role: 'boss' }), is('bad_role', { roles }));
  await assert.rejects(users.add({ name: 'X', login: 'a b' }), is('bad_login'));
  await assert.rejects(users.add({ name: 'X', password: 'long enough password' }), is('login_missing'));
  await assert.rejects(users.add({ name: 'X', login: 'xx', password: 'short' }), is('password_too_short', { min: 12 }));
  await users.add({ name: 'Bo', login: 'bo' });
  await assert.rejects(users.add({ name: 'Bo 2', login: 'BO' }), is('login_taken', { status: 409 }));
  assert.throws(() => users.get(1) && users.update(99, {}), is('no_user', { status: 404 }));
});

test('renewCookie: a session in use is renewed after a day, so it lasts longer than its days', async () => {
  const secret = newSecret();
  const users = createUsers(new DatabaseSync(':memory:'), { secret, roles, cookieName: 'fam', days: { viewer: 90, admin: 30 } });
  const { code } = await users.add({ name: 'Ada', role: 'admin' });
  const fresh = cookieOf(users.cookieFor(req(), await users.signInWithCode(code)));
  assert.equal(users.renewCookie(req(fresh)), null, 'issued just now');
  // the same session, issued two days ago (28 of its 30 days left)
  const [subject, , version] = fresh.split('=')[1].split('.');
  const old = cookieOf(createSessions({ secret, cookieName: 'fam' }).issue(req(), { subject, version: Number(version), days: 28 }));
  const renewed = users.renewCookie(req(old));
  assert.match(renewed, /^fam=u\d+\.\d+\.\d+\.\d+\.[\w-]+; .*Max-Age=2592000/, 'with when they signed in');
  assert.ok(users.fromRequest(req(cookieOf(renewed))));
  assert.equal(users.renewCookie(req(old), { afterDays: 3 }), null);
  assert.equal(users.renewCookie(req('')), null);
  assert.equal(users.renewCookie(req('fam=nonsense')), null);
  users.signOutEverywhere(Number(subject.slice(1)));
  assert.equal(users.renewCookie(req(old)), null, 'a session that ended is not brought back');
});

for (const kind of ['signed', 'stored']) {
  test(`renewCookie: a ${kind} session in use ends a year after signing in, or after maxDays`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T12:00:00Z') });
    /** Uses a session every day; how many days it lasted. */
    const lasts = async (options) => {
      const secret = newSecret(), db = new DatabaseSync(':memory:');
      const users = createUsers(db, { secret, cookieName: 'fam', days: 30, ...options, ...(kind === 'stored' ? { sessions: createStoredSessions({ db, cookieName: 'fam' }) } : {}) });
      const { code } = await users.add({ name: 'Ada' });
      let jar = cookieOf(users.cookieFor(req(), await users.signInWithCode(code)));
      for (let day = 0; day < 800; day++) {
        if (!users.fromRequest(req(jar))) return day;
        const renewed = users.renewCookie(req(jar), { afterDays: 1 });
        if (renewed) {
          jar = cookieOf(renewed);
          assert.equal(users.renewCookie(req(jar)), null, 'not again at the next request');
        }
        t.mock.timers.tick(864e5 + 1000);
      }
      return Infinity;
    };
    const about = (days, want) => assert.ok(Math.abs(days - want) <= 2, `${days} days, not ${want}`);
    about(await lasts({}), 365);
    about(await lasts({ maxDays: 100 }), 100);
    about(await lasts({ maxDays: 10 }), 10);   // less than days
    assert.equal(await lasts({ maxDays: null }), Infinity);
  });
}

test('a signed cookie from before renewals said when they began still works, and maxDays is checked', () => {
  const secret = newSecret(), s = createSessions({ secret, cookieName: 'app' });
  const old = s.issue(req(), { subject: 'u1', version: 3 });
  assert.match(old, /^app=u1\.\d+\.3\.[\w-]+;/, 'a first cookie is as it was');
  assert.equal(s.read(req(cookieOf(old))).start, null);
  const again = cookieOf(s.issue(req(), { subject: 'u1', version: 3, start: 1000 }));
  assert.equal(s.read(req(again)).start, 1000);
  assert.equal(s.read(req(again.replace('.1000.', '.9000.'))), null, 'signed too');
  assert.equal(s.read(req(again.replace('.1000.', '.'))), null);
  for (const maxDays of [0, -1, 'x', undefined]) {
    const make = () => createUsers(new DatabaseSync(':memory:'), { secret, maxDays });
    if (maxDays === undefined) assert.ok(make()); else assert.throws(make, /maxDays/);
  }
});

test('loadSecret: made once, kept, and never replaced when the file is broken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-'));
  try {
    const file = path.join(dir, 'data', 'session.secret');
    const s = loadSecret(file);
    assert.match(s, /^[0-9a-f]{64}$/);
    assert.equal(loadSecret(file), s);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.writeFileSync(file, 'short\n');
    assert.throws(() => loadSecret(file), /holds no secret/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'short\n', 'left as it was');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
