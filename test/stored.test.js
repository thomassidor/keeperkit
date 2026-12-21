// Sessions kept on the server: one per browser, ended one at a time, in SQLite or in memory, with a CSRF token,
// and through createUsers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createStoredSessions, createUsers, newSecret } from '../src/auth/index.js';

const req = (cookie = '', headers = {}) => ({ headers: { cookie, ...headers }, socket: {} });
const cookieOf = (set) => set.split(';')[0];

for (const where of ['sqlite', 'memory']) {
  test(`${where}: a session per browser; signing out ends that one only; the cookie holds no more than a random token`, () => {
    const db = where === 'sqlite' ? new DatabaseSync(':memory:') : null;
    const endedIds = [];
    const s = createStoredSessions({ db, cookieName: 'app', days: 30, onEnd: (x, why) => endedIds.push([x.id, why]) });
    const set = s.issue(req('', { 'user-agent': 'Phone' }), { subject: 'u1', version: 2 });
    assert.match(set, /^app=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    const a = req(cookieOf(set)), b = req(cookieOf(s.issue(req(), { subject: 'u1', version: 2 })));
    const sa = s.read(a);
    assert.equal(sa.subject, 'u1');
    assert.equal(sa.version, 2);
    assert.equal(sa.userAgent, 'Phone');
    assert.match(sa.csrf, /^[\w-]{32}$/);
    assert.notEqual(sa.id, cookieOf(set).split('=')[1], 'the id is the hash, not the token');
    assert.equal(s.list('u1').length, 2);

    assert.match(s.clear(a), /Max-Age=0/);
    assert.equal(s.read(a), null, 'this browser is signed out');
    assert.ok(s.read(b), 'the other is not');
    assert.deepEqual(endedIds, [[sa.id, 'signed-out']]);
    assert.equal(s.read(req('app=not-a-token')), null);
    assert.equal(s.read(req(`app=${'x'.repeat(43)}`)), null);

    s.issue(req(), { subject: 'u1' });
    assert.equal(s.endAll('u1', { except: s.read(b).id }), 1);
    assert.ok(s.read(b));
    assert.equal(s.end(s.read(b).id), true);
    assert.equal(s.read(b), null);
    assert.equal(s.end('nope'), false);
  });
}

test('the CSRF token is compared in constant time, and only the right one matches', () => {
  const s = createStoredSessions();
  const session = s.read(req(cookieOf(s.issue(req(), { subject: 'u1' }))));
  assert.equal(s.csrfMatches(session, session.csrf), true);
  assert.equal(s.csrfMatches(session, `${session.csrf}x`), false);
  assert.equal(s.csrfMatches(session, undefined), false);
  assert.equal(s.csrfMatches(null, session.csrf), false);
});

test('a session ends when it expires, renew gives it more days, and Secure can be forced', () => {
  let t = Date.parse('2026-12-21T10:00:00Z');
  const ended = [];
  const s = createStoredSessions({ db: new DatabaseSync(':memory:'), days: 1, now: () => t, secure: true, cookieName: '__Host-app', onEnd: (_x, why) => ended.push(why) });
  const set = s.issue(req(), { subject: 'u1' });
  assert.match(set, /; Secure$/, 'forced, for a __Host- cookie behind a proxy that says nothing');
  const browser = req(cookieOf(set));
  t += 20 * 36e5;
  assert.match(s.renew(browser, { days: 1 }), /^__Host-app=[\w-]{43}; .*Max-Age=86400/);
  t += 20 * 36e5;
  assert.ok(s.read(browser), 'renewed: 40 hours in, a 1-day session still works');
  t += 25 * 36e5;
  assert.equal(s.read(browser), null);
  assert.deepEqual(ended, ['expired']);
  assert.equal(s.renew(browser), null);
});

test('createUsers on stored sessions: the same sign-in, and a new password ends the kept sessions (onEnd too)', async () => {
  const db = new DatabaseSync(':memory:');
  const endedFor = [];
  const sessions = createStoredSessions({ db, cookieName: 'app', onEnd: (x) => endedFor.push(x.subject) });
  const users = createUsers(db, { secret: newSecret(), roles: ['viewer', 'admin'], sessions, days: { admin: 30 } });
  await users.add({ name: 'Ada', role: 'admin', login: 'ada', password: 'a long password' });
  const phone = req(cookieOf(users.cookieFor(req(), await users.signInWithPassword('ada', 'a long password'))));
  const laptop = req(cookieOf(users.cookieFor(req(), await users.signInWithPassword('ada', 'a long password'))));
  const me = users.fromRequest(phone);
  assert.equal(me.name, 'Ada');
  assert.match(me.session.csrf, /^[\w-]{32}$/);
  assert.equal(sessions.list(`u${me.id}`).length, 2);

  assert.match(users.clearCookie(phone), /Max-Age=0/);
  assert.equal(users.fromRequest(phone), null, 'signing out on the phone');
  assert.ok(users.fromRequest(laptop), 'leaves the laptop signed in');

  await users.setPassword(me.id, 'another long password');
  assert.equal(users.fromRequest(laptop), null);
  assert.equal(sessions.list(`u${me.id}`).length, 0, 'the rows are gone, not only refused');
  assert.deepEqual(endedFor, [`u${me.id}`, `u${me.id}`]);
  assert.equal(users.renewCookie(laptop), null);
});
