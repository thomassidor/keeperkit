// What the security review of December 2026 found: one test for each fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createLimiter, createStoredSessions, createUsers } from '../src/auth/index.js';
import { clientAddress } from '../src/http.js';
import { createOAuth } from '../src/oauth.js';

const answer = () => ({ writeHead(status, headers) { this.status = status; this.headers = headers; }, end(text) { this.text = text; }, json() { return JSON.parse(this.text); } });

/** A request whose body comes when `body` resolves. */
const slowPost = (url, body, address = '192.0.2.1') => ({
  method: 'POST', url, headers: { 'content-type': 'application/json' }, socket: { remoteAddress: address },
  async* [Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(await body)); },
});

test('oauth: registrations sent all at once count towards the limit too', async () => {
  const oauth = createOAuth(new DatabaseSync(':memory:'), { issuer: 'https://app.example', onAuthorize() {}, registrationsPerHour: 5 });
  let send;
  const body = new Promise((r) => { send = () => r({ redirect_uris: ['https://client.example/cb'], token_endpoint_auth_method: 'none' }); });
  const answers = Array.from({ length: 30 }, answer);
  const all = answers.map((res) => oauth.handle(slowPost('/oauth/register', body), res));   // each is past the first check
  send();
  await Promise.all(all);
  assert.equal(answers.filter((r) => r.status === 201).length, 5);
  assert.equal(answers.filter((r) => r.status === 429).length, 25);
  const other = answer();
  await oauth.handle(slowPost('/oauth/register', body, '192.0.2.2'), other);
  assert.equal(other.status, 201, 'another address has its own limit');
});

test('oauth: approve() with scopes as one string takes whole names, and an empty one allows none', async () => {
  let request;
  const oauth = createOAuth(new DatabaseSync(':memory:'), {
    issuer: 'https://app.example', scopes: { read: 'Read', read_all: 'Read all', admin: 'Everything' }, onAuthorize: (_req, _res, r) => { request = r; },
  });
  const reg = answer();
  await oauth.handle(slowPost('/oauth/register', { redirect_uris: ['https://client.example/cb'], token_endpoint_auth_method: 'none' }), reg);
  const client_id = reg.json().client_id;
  const verifier = crypto.randomBytes(32).toString('base64url');
  const params = new URLSearchParams({ client_id, response_type: 'code', code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url') });
  const allowed = async (options) => {
    await oauth.handle({ method: 'GET', url: `/oauth/authorize?${params}`, headers: {} }, answer());
    const back = new URL(oauth.approve(request.id, { subject: '1', ...options }).redirect).searchParams;
    if (back.get('error')) return back.get('error');
    const res = answer();
    await oauth.handle(slowPost('/oauth/token', { grant_type: 'authorization_code', client_id, code: back.get('code'), code_verifier: verifier }), res);
    return res.json().scope;
  };
  assert.equal(await allowed({ scopes: 'read_all' }), 'read_all');           // not "read" as well
  assert.equal(await allowed({ scopes: 'read admin' }), 'read admin');
  assert.equal(await allowed({ scopes: ['read'] }), 'read');
  assert.equal(await allowed({ scopes: '' }), 'invalid_scope');
  assert.equal(await allowed({ scopes: [] }), 'invalid_scope');
  assert.equal(await allowed({}), 'read read_all admin');                    // left out: what was asked for
});

test('createUsers needs its secret with stored sessions too: it is the key of the code lookups', () => {
  const db = new DatabaseSync(':memory:');
  const sessions = createStoredSessions({ db });
  assert.throws(() => createUsers(db, { sessions }), /secret/);
  assert.throws(() => createUsers(db, { sessions, secret: 'short' }), /secret/);
  assert.ok(createUsers(db, { sessions, secret: 'x'.repeat(32) }));
});

test('the limiter goes through its keys at most once a minute, and still forgets the old ones', () => {
  let t = 0, looks = 0;
  const limiter = createLimiter({ windowMs: 10 * 60e3, now: () => { looks++; return t; } });
  for (let i = 0; i < 10001; i++) limiter.fail(`a${i}`);
  looks = 0;
  for (let i = 0; i < 1000; i++) limiter.fail(`b${i}`);
  assert.ok(looks < 30000, `one pass over the keys, not one for each wrong try (${looks} looks)`);
  assert.ok(limiter.wait('a5') > 0);
  t = 11 * 60e3;
  limiter.fail('c');
  assert.equal(limiter.wait('a5'), 0);
  assert.ok(limiter.wait('c') > 0);
});

test('an X-Forwarded-For entry that is no address ends the chain: what stands before it may be the caller\'s own', () => {
  const from = (xff, trustProxy, peer = '127.0.0.1') => clientAddress({ socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': xff } }, { trustProxy });
  assert.equal(from('9.9.9.9, unknown', 'loopback'), '127.0.0.1');
  assert.equal(from('9.9.9.9, unknown', 1), '127.0.0.1');
  assert.equal(from('9.9.9.9, unknown, 10.0.0.2', 'loopback,10.0.0.0/8'), '10.0.0.2');
  assert.equal(from('9.9.9.9, unknown, 10.0.0.2', 2), '10.0.0.2');
  assert.equal(from('unknown, 198.51.100.7', 'loopback'), '198.51.100.7');   // what the caller wrote changes nothing
  assert.equal(from('9.9.9.9, 198.51.100.7, 10.0.0.2', 'loopback,10.0.0.0/8'), '198.51.100.7');
  assert.equal(from('9.9.9.9, 198.51.100.7, 10.0.0.2', 2), '198.51.100.7');
});
