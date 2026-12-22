// What the security review of December 2026 found: one test for each fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createLimiter, createStoredSessions, createTokens, createUsers } from '../src/auth/index.js';
import { checkRequest, clientAddress, requestRefusal } from '../src/http.js';
import { createMcp } from '../src/mcp.js';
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

test('tokens: a scope that is given but undefined fits none; left out, it is any', () => {
  const tokens = createTokens(new DatabaseSync(':memory:'), { kinds: { api: { prefix: 'a_', scopes: ['read', 'write'] }, enroll: { prefix: 'e_' } } });
  const { token } = tokens.create({ kind: 'api', name: 'Script', scope: 'read' });
  const { token: enroll } = tokens.create({ kind: 'enroll', name: 'Panel' });
  const SCOPES = { read: 'read' };
  const req = { headers: { authorization: `Bearer ${token}` } };
  for (const take of [(o) => tokens.find(token, o), (o) => tokens.consume(token, o), (o) => tokens.fromRequest(req, o)]) {
    assert.ok(take({ kind: 'api' }));
    assert.ok(take({ kind: 'api', scope: SCOPES.read }));
    assert.equal(take({ kind: 'api', scope: SCOPES.raed }), null);
    assert.equal(take({ kind: 'api', scope: 'write' }), null);
  }
  assert.equal(tokens.find(enroll, { kind: 'enroll', scope: undefined }), null);
  assert.ok(tokens.find(enroll, { kind: 'enroll', scope: null }));
});

/** An authorization server with a clock, and a client that signs in. */
async function connect(options = {}) {
  let t = Date.parse('2026-12-22T12:00:00Z'), request;
  const db = new DatabaseSync(':memory:');
  const oauth = createOAuth(db, { issuer: 'https://app.example', scopes: { read: 'Read', write: 'Write' }, now: () => t, onAuthorize: (_req, _res, r) => { request = r; }, ...options });
  const post = async (url, body) => { const res = answer(); await oauth.handle(slowPost(url, body), res); return res; };
  const { client_id } = (await post('/oauth/register', { redirect_uris: ['https://client.example/cb'], token_endpoint_auth_method: 'none' })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const authorize = async (scope) => {
    request = null;
    const q = new URLSearchParams({ client_id, response_type: 'code', state: 'st', code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), ...(scope === undefined ? {} : { scope }) });
    const res = answer();
    await oauth.handle({ method: 'GET', url: `/oauth/authorize?${q}`, headers: {} }, res);
    return { request, error: res.headers ? new URL(res.headers.Location).searchParams : null };
  };
  const signIn = async (scope) => {
    const code = new URL(oauth.approve((await authorize(scope)).request.id, { subject: '1' }).redirect).searchParams.get('code');
    return (await post('/oauth/token', { grant_type: 'authorization_code', client_id, code, code_verifier: verifier })).json();
  };
  const refresh = (tokens) => post('/oauth/token', { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token });
  const bearer = (tokens) => ({ headers: { authorization: `Bearer ${tokens.access_token}` } });
  return { oauth, authorize, signIn, refresh, bearer, tick: (ms) => { t += ms; } };
}

test('oauth.verify: a scope that is given but undefined lets no one in', async () => {
  const s = await connect();
  const req = s.bearer(await s.signIn('read'));
  assert.ok(s.oauth.verify(req));
  assert.ok(s.oauth.verify(req, {}));
  assert.ok(s.oauth.verify(req, { scope: 'read' }));
  for (const scope of ['write', undefined, null, '']) assert.equal(s.oauth.verify(req, { scope }), null);
});

test('oauth: a request for scopes that are all unknown is refused; an unknown one beside a known one is left out', async () => {
  const s = await connect();
  const names = async (scope) => (await s.authorize(scope)).request.scopes.map((x) => x.name);
  assert.deepEqual(await names('read offline_access'), ['read']);
  assert.deepEqual(await names(undefined), ['read', 'write']);
  assert.deepEqual(await names(' '), ['read', 'write'], 'naming none is asking for all');
  const { request, error } = await s.authorize('admin openid');
  assert.equal(request, null, 'no consent page');
  assert.equal(error.get('error'), 'invalid_scope');
  assert.equal(error.get('state'), 'st');
});

test('oauth: grantDays ends a grant that is refreshed all the time; without it there is no end', async () => {
  const day = 864e5;
  const s = await connect({ grantDays: 10 });
  let tokens = await s.signIn('read');
  assert.equal(tokens.expires_in, 3600);
  for (let i = 0; i < 9; i++) { s.tick(day); tokens = (await s.refresh(tokens)).json(); assert.ok(tokens.access_token); }
  s.tick(day - 60e3);
  tokens = (await s.refresh(tokens)).json();
  assert.equal(tokens.expires_in, 60, 'its last access token ends with it');
  assert.ok(s.oauth.verify(s.bearer(tokens)));
  s.tick(60e3);
  assert.equal(s.oauth.verify(s.bearer(tokens)), null);
  const over = await s.refresh(tokens);
  assert.equal(over.status, 400);
  assert.equal(over.json().error, 'invalid_grant');
  assert.deepEqual(s.oauth.grants(), [], 'and it is no longer listed');

  const open = await connect();
  tokens = await open.signIn('read');
  for (let i = 0; i < 40; i++) { open.tick(20 * day); tokens = (await open.refresh(tokens)).json(); }
  assert.ok(open.oauth.verify(open.bearer(tokens)));
  assert.throws(() => createOAuth(new DatabaseSync(':memory:'), { issuer: 'https://app.example', onAuthorize() {}, grantDays: 0 }), /grantDays/);
});

test("sessions.list() doesn't hand out the sessions' CSRF tokens; the browser's own session has its", () => {
  for (const db of [null, new DatabaseSync(':memory:')]) {
    const sessions = createStoredSessions({ db });
    const { cookie, session } = sessions.start({ headers: {} }, { subject: 'u1' });
    assert.ok(session.csrf);
    const [listed] = sessions.list('u1');
    assert.equal(listed.id, session.id);
    assert.ok(!JSON.stringify(listed).includes(session.csrf));
    assert.equal(sessions.read({ headers: { cookie: cookie.split(';')[0] } }).csrf, session.csrf);
  }
});

test('checkRequest refuses a WebSocket from a page on another website, as it does a change', () => {
  const upgrade = (headers) => ({ method: 'GET', headers: { host: 'app.example', upgrade: 'websocket', connection: 'Upgrade', ...headers }, socket: {} });
  assert.equal(checkRequest(upgrade({ origin: 'https://app.example' })), null);
  assert.equal(requestRefusal(upgrade({ origin: 'https://evil.example' })).code, 'cross_site');
  assert.equal(requestRefusal(upgrade({ origin: 'https://evil.example', upgrade: 'WebSocket' })).code, 'cross_site');
  assert.equal(requestRefusal(upgrade({ origin: 'null' })).code, 'cross_site');
  assert.equal(checkRequest(upgrade({})), null, 'a program, not a browser');
  assert.equal(requestRefusal(upgrade({}), { requireOrigin: true }).code, 'no_origin');
  assert.equal(checkRequest({ method: 'GET', headers: { host: 'app.example', origin: 'https://evil.example' }, socket: {} }), null, 'any other GET is let through');
});

test('an MCP batch runs a few calls at once, in order, and has at most 100', async () => {
  let running = 0, most = 0;
  const mcp = createMcp({ name: 'demo', tools: [{ name: 'wait', run: async ({ i }) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, i % 3));
    running--;
    return String(i);
  } }] });
  const batch = async (n) => {
    const res = answer();
    const body = Array.from({ length: n }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'wait', arguments: { i } } }));
    await mcp.handle({ method: 'POST', headers: { host: 'app.example' } }, res, { body });
    return res;
  };
  const res = await batch(100);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json().map((m) => [m.id, m.result.content[0].text]), Array.from({ length: 100 }, (_, i) => [i, String(i)]));
  assert.equal(most, 4);
  assert.equal((await batch(101)).status, 400);
  assert.equal(running, 0);
});
