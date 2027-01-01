// Tokens for programs and links: made once and kept as a hash, by kind and scope, expiring, used up, revoked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createTokens } from '../src/auth/index.js';

const kinds = {
  api: { prefix: 'app_api_', scopes: ['read', 'annotate'] },
  share: { prefix: 'app_share_' },
  enroll: { prefix: 'app_enr_', hours: 24, maxUses: 1 },
};
const fresh = (options = {}) => createTokens(new DatabaseSync(':memory:'), { kinds, ...options });

test('a token is shown once and kept as its SHA-256; it finds its own kind and scope only', () => {
  const db = new DatabaseSync(':memory:');
  const tokens = createTokens(db, { kinds });
  const { token, info } = tokens.create({ kind: 'api', name: '  Deploy   script ', scope: 'annotate' }, 'user:1');
  assert.match(token, /^app_api_[\w-]{43}$/);
  assert.deepEqual({ ...info, createdAt: 'x', row: null }, {
    id: 1, kind: 'api', name: 'Deploy script', scope: 'annotate', subject: null, createdAt: 'x', createdBy: 'user:1',
    expiresAt: null, maxUses: null, useCount: 0, lastUsedAt: null, revokedAt: null, active: true, row: null,
  });
  const stored = db.prepare('SELECT token_hash FROM tokens').get().token_hash;
  assert.equal(stored, crypto.createHash('sha256').update(token).digest('hex'));
  assert.equal(JSON.stringify(tokens.list()).includes(stored), false, 'never the hash');
  assert.equal(JSON.stringify(tokens.list()).includes(token), false);

  assert.equal(tokens.find(token, { kind: 'api' }).id, 1);
  assert.ok(tokens.find(token, { kind: 'api', scope: 'annotate' }));
  assert.equal(tokens.find(token, { kind: 'api', scope: 'read' }), null, 'another scope');
  assert.equal(tokens.find(token, { kind: 'share' }), null, 'another kind');
  assert.equal(tokens.find(`${token}x`, { kind: 'api' }), null);
  assert.equal(tokens.find(undefined, { kind: 'api' }), null);
  assert.ok(tokens.fromRequest({ headers: { authorization: `Bearer ${token}` } }, { kind: 'api', scope: 'annotate' }));
  assert.equal(tokens.fromRequest({ headers: { authorization: `Basic ${token}` } }, { kind: 'api' }), null);
  assert.equal(tokens.fromRequest({ headers: {} }, { kind: 'api' }), null);
});

test('last used is stamped at most once a minute', () => {
  let t = Date.parse('2026-12-21T10:00:00Z');
  const tokens = fresh({ now: () => t });
  const { token } = tokens.create({ kind: 'share', name: 'For the board' });
  assert.equal(tokens.find(token, { kind: 'share' }).lastUsedAt, '2026-12-21T10:00:00.000Z');
  t += 30e3;
  assert.equal(tokens.find(token, { kind: 'share' }).lastUsedAt, '2026-12-21T10:00:00.000Z');
  t += 31e3;
  assert.equal(tokens.find(token, { kind: 'share' }).lastUsedAt, '2026-12-21T10:01:01.000Z');
});

test('a token expires, is used up, and is revoked; consume never uses the last use twice', () => {
  let t = Date.parse('2026-12-21T10:00:00Z');
  const tokens = fresh({ now: () => t });
  const one = tokens.create({ kind: 'enroll', name: 'Kitchen tablet', subject: 'android' });
  assert.equal(one.info.maxUses, 1, "the kind's defaults");
  assert.equal(one.info.expiresAt, '2026-12-22T10:00:00.000Z');
  assert.equal(one.info.subject, 'android');
  assert.equal(tokens.consume(one.token, { kind: 'enroll' }).useCount, 1);
  assert.equal(tokens.consume(one.token, { kind: 'enroll' }), null, 'used up');
  assert.equal(tokens.find(one.token, { kind: 'enroll' }), null);
  assert.equal(tokens.get(one.info.id).active, false);

  const three = tokens.create({ kind: 'enroll', name: 'Three tablets', maxUses: 3, hours: 1 });
  assert.ok(tokens.consume(three.token, { kind: 'enroll' }));
  t += 61 * 60e3;
  assert.equal(tokens.consume(three.token, { kind: 'enroll' }), null, 'expired');
  assert.equal(tokens.get(three.info.id).useCount, 1);

  const forever = tokens.create({ kind: 'enroll', name: 'No limit', hours: null, maxUses: null });
  for (let i = 0; i < 5; i++) assert.ok(tokens.consume(forever.token, { kind: 'enroll' }));
  const r = tokens.revoke(forever.info.id);
  assert.ok(r.revokedAt);
  assert.equal(r.active, false);
  assert.equal(tokens.consume(forever.token, { kind: 'enroll' }), null);
  assert.throws(() => tokens.revoke(999), (e) => e.status === 404 && e.code === 'no_token');
});

test('lists by kind and subject, newest first, revoked ones only when asked', () => {
  let t = Date.parse('2026-12-21T10:00:00Z');
  const tokens = fresh({ now: () => (t += 1000) });
  const a = tokens.create({ kind: 'share', name: 'Site 1, board', subject: 1 });
  tokens.create({ kind: 'share', name: 'Site 2', subject: 2 });
  const c = tokens.create({ kind: 'share', name: 'Site 1, team', subject: 1 });
  tokens.create({ kind: 'api', name: 'Reader', scope: 'read' });
  tokens.revoke(a.info.id);
  assert.deepEqual(tokens.list({ kind: 'share', subject: 1 }).map((x) => x.name), ['Site 1, team']);
  assert.deepEqual(tokens.list({ kind: 'share', subject: '1', includeRevoked: true }).map((x) => x.id), [c.info.id, a.info.id]);
  assert.equal(tokens.list({ kind: 'share', subject: null }).length, 0);
  assert.equal(tokens.list().length, 3);
  assert.throws(() => tokens.list({ kind: 'nope' }), (e) => e.code === 'bad_kind');
});

test('bad input is refused with a code; the kinds are checked at start', () => {
  const tokens = fresh();
  const is = (code) => (e) => e.status === 400 && e.code === code;
  assert.throws(() => tokens.create({ kind: 'nope', name: 'x' }), is('bad_kind'));
  assert.throws(() => tokens.create({ kind: 'share', name: ' ' }), is('name_missing'));
  assert.throws(() => tokens.create({ kind: 'share', name: 'x'.repeat(81) }), is('name_too_long'));
  assert.throws(() => tokens.create({ kind: 'api', name: 'x' }), (e) => is('bad_scope')(e) && e.scopes.join() === 'read,annotate');
  assert.throws(() => tokens.create({ kind: 'share', name: 'x', scope: 'read' }), is('bad_scope'));
  assert.throws(() => tokens.create({ kind: 'share', name: 'x', hours: 0 }), is('bad_hours'));
  assert.throws(() => tokens.create({ kind: 'share', name: 'x', maxUses: 1.5 }), is('bad_max_uses'));
  const db = new DatabaseSync(':memory:');
  assert.throws(() => createTokens(db, {}), /at least one kind/);
  assert.throws(() => createTokens(db, { kinds: { api: {} } }), /need a prefix/);
  assert.throws(() => createTokens(db, { kinds: { a: { prefix: 'app_' }, b: { prefix: 'app_api_' } } }), /start of another/);
});

test("an app's table and tokens made before carry over: the hash is the same SHA-256", () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE api_tokens (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, device_id TEXT)');
  const old = `app_api_${crypto.randomBytes(32).toString('base64url')}`;
  db.prepare("INSERT INTO api_tokens (kind, name, token_hash, created_at, device_id) VALUES ('api', 'From before', ?, '2026-01-01T00:00:00.000Z', 'd7')")
    .run(crypto.createHash('sha256').update(old).digest('hex'));
  const tokens = createTokens(db, { kinds: { api: { prefix: 'app_api_' } }, table: 'api_tokens' });
  const found = tokens.find(old, { kind: 'api' });
  assert.equal(found.name, 'From before');
  assert.equal(found.row.device_id, 'd7', "the app's own columns come back in row");
  assert.equal('token_hash' in found.row, false);
});
