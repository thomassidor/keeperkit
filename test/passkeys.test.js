// Passkeys: the WebAuthn checks (from Tallykeeper's tests), and passkeys in createUsers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as webauthn from '../src/auth/webauthn.js';
import { createPasskeyStore } from '../src/auth/passkeys.js';
import { createUsers, newSecret } from '../src/auth/index.js';

// A tiny CBOR encoder, for building what an authenticator sends.
function enc(v) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b;
  };
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [enc(k), enc(x)])]);
  throw new Error('cannot encode');
}

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (b) => crypto.createHash('sha256').update(b).digest();

// A software authenticator holding one key: ES256 (P-256) or EdDSA (Ed25519).
function authenticator(kind = 'es256', { rpId = '127.0.0.1', counter = 0 } = {}) {
  let handle = null;   // the user handle the site gave at create
  const { publicKey, privateKey } = kind === 'es256'
    ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = kind === 'es256'
    ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]])
    : new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]]);
  const credId = crypto.randomBytes(16);
  let count = counter;
  const ad = (flags, extra = Buffer.alloc(0)) => {
    const c = Buffer.alloc(4); c.writeUInt32BE(count);
    return Buffer.concat([sha(Buffer.from(rpId)), Buffer.from([flags]), c, extra]);
  };
  const client = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64u(credId),
    create(challenge, origin, { flags = 0x45, userHandle = null } = {}) {
      handle = userHandle;
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      const authData = ad(flags, Buffer.concat([Buffer.alloc(16), len, credId, enc(cose)]));
      const att = enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
      return { clientDataJSON: b64u(client('webauthn.create', challenge, origin)), attestationObject: b64u(att) };
    },
    get(challenge, origin, { flags = 0x05, step = 1 } = {}) {
      count += counter ? step : 0;
      const authData = ad(flags);
      const cd = client('webauthn.get', challenge, origin);
      const data = Buffer.concat([authData, sha(cd)]);
      const signature = kind === 'es256' ? crypto.sign('sha256', data, privateKey) : crypto.sign(null, data, privateKey);
      return { id: b64u(credId), clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(signature), ...(handle ? { userHandle: handle } : {}) };
    },
  };
}

test('registration and login verify, for ES256 and EdDSA', () => {
  for (const kind of ['es256', 'ed25519']) {
    const a = authenticator(kind, { rpId: 'stats.example' });
    const opts = { challenge: 'c1', origin: 'https://stats.example', rpId: 'stats.example' };
    const reg = webauthn.verifyRegistration(a.create('c1', opts.origin), opts);
    assert.equal(reg.credId, a.id);
    assert.equal(reg.alg, kind === 'es256' ? -7 : -8);
    const stored = { public_key: reg.publicKey, alg: reg.alg, sign_count: 0 };
    const opts2 = { ...opts, challenge: 'c2' };
    assert.equal(webauthn.verifyAssertion(a.get('c2', opts.origin), stored, opts2), 0);

    assert.throws(() => webauthn.verifyAssertion(a.get('c2', 'https://evil.example'), stored, opts2), /wrong origin/);
    assert.throws(() => webauthn.verifyAssertion(a.get('other', opts.origin), stored, opts2), /challenge/);
    assert.throws(() => webauthn.verifyAssertion(a.get('c2', opts.origin, { flags: 0x01 }), stored, opts2), /verify the user/);
    assert.throws(() => webauthn.verifyAssertion(a.get('c2', opts.origin), stored, { ...opts2, rpId: 'other.example' }), /another site/);
    const forged = { ...a.get('c2', opts.origin), signature: b64u(crypto.randomBytes(70)) };
    assert.throws(() => webauthn.verifyAssertion(forged, stored, opts2));
    assert.throws(() => webauthn.verifyRegistration(a.create('c1', opts.origin), { ...opts, challenge: 'c9' }), /challenge/);
  }
});

test('a sign counter that goes back is refused', () => {
  const a = authenticator('es256', { rpId: 'x.test', counter: 5 });
  const o = { challenge: 'c', origin: 'https://x.test', rpId: 'x.test' };
  const reg = webauthn.verifyRegistration(a.create('c', o.origin), o);
  const stored = { public_key: reg.publicKey, alg: reg.alg, sign_count: 5 };
  assert.equal(webauthn.verifyAssertion(a.get('c', o.origin), stored, o), 6);
  assert.throws(() => webauthn.verifyAssertion(a.get('c', o.origin, { step: -2 }), { ...stored, sign_count: 6 }, o), /counter/);
});

test('CBOR: bad input throws instead of reading past the end', () => {
  assert.throws(() => webauthn.cbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff])), /ends early/);
  assert.throws(() => webauthn.cbor(Buffer.from([0x9f])), /indefinite/);
  assert.deepEqual(webauthn.cbor(enc(new Map([[1, 'a'], [-2, Buffer.from([1])]])))[0], new Map([[1, 'a'], [-2, Buffer.from([1])]]));
});


const ORIGIN = 'https://family.example';
const setup = async () => {
  const db = new DatabaseSync(':memory:');
  const users = createUsers(db, { secret: newSecret(), passkeys: { name: 'Familykeeper' } });
  const { user } = await users.add({ name: 'Ada', role: 'admin', login: 'ada', password: 'a long password' });
  return { db, users, user };
};
const add = (users, userId, a, label) => {
  const o = users.registrationOptions(userId, { origin: ORIGIN });
  return { o, p: users.register(userId, a.create(o.challenge, ORIGIN, { userHandle: o.user.id }), { origin: ORIGIN, name: label }) };
};

test('createUsers: add a passkey, sign in with it once per challenge, remove it', async () => {
  const { users, user } = await setup();
  const a = authenticator('es256', { rpId: 'family.example' });
  const { o, p } = add(users, user.id, a, 'Laptop');
  assert.equal(o.rp.name, 'Familykeeper');
  assert.equal(o.rp.id, 'family.example');
  assert.equal(o.user.name, 'ada');
  assert.notEqual(o.user.id, webauthn.b64u(Buffer.from(String(user.id))), 'a random handle, not the id');
  assert.equal(Buffer.from(o.user.id, 'base64url').length, 32);
  assert.equal(o.authenticatorSelection.residentKey, 'required');
  assert.equal(p.name, 'Laptop');
  assert.deepEqual(users.listPasskeys(user.id).map((x) => x.name), ['Laptop']);

  const s = users.signInOptions({ origin: ORIGIN });
  const signed = a.get(s.challenge, ORIGIN);
  const who = users.signIn(signed, { origin: ORIGIN });
  assert.equal(who.id, user.id);
  assert.ok(who.lastSeenAt);
  assert.ok(users.listPasskeys(user.id)[0].lastUsedAt);
  assert.throws(() => users.signIn(signed, { origin: ORIGIN }), { code: 'passkey_expired' }, 'no replay');

  // a second passkey keeps the user's handle
  const b = authenticator('ed25519', { rpId: 'family.example' });
  assert.equal(add(users, user.id, b, 'Phone').o.user.id, o.user.id);
  assert.equal(users.listPasskeys(user.id).length, 2);

  // the same passkey twice is refused, and excluded in the options
  const again = users.registrationOptions(user.id, { origin: ORIGIN });
  assert.equal(again.excludeCredentials.length, 2);
  assert.throws(() => users.register(user.id, a.create(again.challenge, ORIGIN), { origin: ORIGIN }), { code: 'passkey_taken', status: 409 });

  assert.equal(users.removePasskey(user.id, p.id), true);
  assert.equal(users.signIn(a.get(users.signInOptions({ origin: ORIGIN }).challenge, ORIGIN), { origin: ORIGIN }), null);
  assert.equal(users.renamePasskey(user.id, users.listPasskeys(user.id)[0].id, ' Work phone '), true);
  assert.equal(users.listPasskeys(user.id)[0].name, 'Work phone');
});

test('createUsers: a passkey signs in no one turned off, unknown, from another site, or with another handle', async () => {
  const { users, user } = await setup();
  const a = authenticator('es256', { rpId: 'family.example' });
  add(users, user.id, a);
  const sign = (auth, origin = ORIGIN, extra = {}) => users.signIn({ ...auth.get(users.signInOptions({ origin: ORIGIN }).challenge, origin), ...extra }, { origin: ORIGIN });
  assert.equal(sign(authenticator('es256', { rpId: 'family.example' })), null, 'unknown passkey');
  assert.equal(sign(a, 'https://evil.example'), null, 'another origin');
  assert.equal(sign(a, ORIGIN, { userHandle: webauthn.b64u(crypto.randomBytes(32)) }), null, 'another handle');
  assert.ok(sign(a));
  users.setDisabled(user.id, true);
  assert.equal(sign(a), null, 'turned off');
  assert.throws(() => users.registrationOptions(user.id, { origin: ORIGIN }), { code: 'no_user' });
});

test('createUsers: a challenge is for its user, and passkeys need https', async () => {
  const { users, user } = await setup();
  const { user: bo } = await users.add({ name: 'Bo', role: 'viewer' });
  const o = users.registrationOptions(user.id, { origin: ORIGIN });
  const a = authenticator('es256', { rpId: 'family.example' });
  assert.throws(() => users.register(bo.id, a.create(o.challenge, ORIGIN), { origin: ORIGIN }), { code: 'passkey_expired' });
  const o2 = users.registrationOptions(user.id, { origin: ORIGIN });
  assert.throws(() => users.register(user.id, a.create(o2.challenge, ORIGIN, { flags: 0x41 }), { origin: ORIGIN }), { code: 'passkey_failed' });
  assert.throws(() => users.signInOptions({ origin: 'http://family.example' }), /https/);
  assert.ok(users.signInOptions({ origin: 'http://localhost:3000' }));
  assert.equal(createUsers(new DatabaseSync(':memory:'), { secret: newSecret() }).signIn, undefined, 'only when asked for');
});

test('a flood of sign-ins started keeps no one out: their challenges are signed, not kept', async () => {
  const { users, user } = await setup();
  const a = authenticator('es256', { rpId: 'family.example' });
  const adding = users.registrationOptions(user.id, { origin: ORIGIN });
  const mine = users.signInOptions({ origin: ORIGIN });
  for (let i = 0; i < 3000; i++) users.signInOptions({ origin: ORIGIN });
  assert.ok(users.register(user.id, a.create(adding.challenge, ORIGIN, { userHandle: adding.user.id }), { origin: ORIGIN }));
  assert.equal(users.signIn(a.get(mine.challenge, ORIGIN), { origin: ORIGIN }).id, user.id);
});

test('a challenge to sign in: only one of ours, for 5 minutes, and never one for adding a passkey', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users VALUES (1, 'Ada')");
  let t = Date.parse('2026-12-22T12:00:00Z'), on = true;
  const hooks = { user: (id) => (on ? db.prepare('SELECT * FROM users WHERE id = ?').get(id) : null), seen: (u) => u };
  const store = createPasskeyStore(db, { hooks, now: () => t });
  const a = authenticator('es256', { rpId: 'family.example' });
  const o = store.registrationOptions(1, { origin: ORIGIN });
  store.register(1, a.create(o.challenge, ORIGIN, { userHandle: o.user.id }), { origin: ORIGIN });
  const start = () => store.signInOptions({ origin: ORIGIN }).challenge;
  const sign = (challenge) => store.signIn(a.get(challenge, ORIGIN), { origin: ORIGIN });
  const expired = { code: 'passkey_expired', status: 400 };

  const late = start();
  t += 5 * 60e3 - 1;
  assert.ok(sign(late));
  const tooLate = start();
  t += 5 * 60e3;
  assert.throws(() => sign(tooLate), expired);

  const c = start(), b = Buffer.from(c, 'base64url');
  assert.notEqual(c, start());
  b.writeUIntBE(t + 864e5, 0, 6);
  assert.throws(() => sign(b.toString('base64url')), expired, 'its end is signed');
  for (const bad of ['', 'x', webauthn.b64u(crypto.randomBytes(56)), `${c}=`, 7, null]) assert.throws(() => sign(bad), expired);
  assert.throws(() => sign(store.registrationOptions(1, { origin: ORIGIN }).challenge), expired);
  const other = createPasskeyStore(db, { hooks, now: () => t });
  assert.throws(() => other.signIn(a.get(c, ORIGIN), { origin: ORIGIN }), expired, 'from before a restart');

  // what signed is spent, even when the user was off then
  const signed = a.get(c, ORIGIN);
  on = false;
  assert.equal(store.signIn(signed, { origin: ORIGIN }), null);
  on = true;
  assert.throws(() => store.signIn(signed, { origin: ORIGIN }), expired);
});

test('setPassword keeps the passkeys, and removes them when asked', async () => {
  const { users, user } = await setup();
  const { user: bo } = await users.add({ name: 'Bo', login: 'bo', password: 'a long password' });
  const a = authenticator('es256', { rpId: 'family.example' }), b = authenticator('es256', { rpId: 'family.example' });
  add(users, user.id, a); add(users, bo.id, b);
  const sign = (x) => users.signIn(x.get(users.signInOptions({ origin: ORIGIN }).challenge, ORIGIN), { origin: ORIGIN });
  await users.setPassword(user.id, 'another password');
  assert.ok(sign(a), 'kept by default');
  await assert.rejects(users.setPassword(user.id, 'short', { removePasskeys: true }), { code: 'password_too_short' });
  assert.ok(sign(a), 'a password that is refused removes nothing');
  await users.setPassword(user.id, 'yet another password', { removePasskeys: true });
  assert.equal(sign(a), null);
  assert.deepEqual(users.listPasskeys(user.id), []);
  assert.ok(sign(b), "only that user's");
  assert.equal(users.removePasskeys(bo.id), 1);
  const without = createUsers(new DatabaseSync(':memory:'), { secret: newSecret() });
  const { user: cy } = await without.add({ name: 'Cy', login: 'cy', password: 'a long password' });
  await assert.rejects(without.setPassword(cy.id, 'another password', { removePasskeys: true }), /passkeys/);
});

test("createUsers: Tallykeeper's passkeys table carries over, with its handles", async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE passkeys (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, cred_id TEXT NOT NULL UNIQUE, public_key BLOB NOT NULL,
    alg INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, name TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER)`);
  db.prepare(`INSERT INTO users (id, name, role, created_at) VALUES (7, 'Admin', 'admin', '2026-01-01')`).run();
  const a = authenticator('es256', { rpId: 'stats.example' });
  const o = { challenge: 'c', origin: 'https://stats.example', rpId: 'stats.example' };
  const reg = webauthn.verifyRegistration(a.create('c', o.origin), o);
  db.prepare(`INSERT INTO passkeys (user_id, cred_id, public_key, alg, sign_count, name, created_at) VALUES (7, ?, ?, ?, 0, 'Laptop', 1)`).run(reg.credId, reg.publicKey, reg.alg);
  const users = createUsers(db, { secret: newSecret(), passkeys: { name: 'Tallykeeper' } });
  const old = webauthn.b64u(Buffer.from('tk-user-7'));
  db.prepare('UPDATE passkeys SET user_handle = ? WHERE user_id = 7').run(old);
  const s = users.signInOptions({ origin: 'https://stats.example' });
  assert.equal(users.signIn({ ...a.get(s.challenge, 'https://stats.example'), userHandle: old }, { origin: 'https://stats.example' }).id, 7);
  assert.equal(users.registrationOptions(7, { origin: 'https://stats.example' }).user.id, old, 'a new passkey keeps the old handle');
});
