// What the review for 0.9.0 found: one test for each fix that the other files don't cover.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkPassword, createSessions, createStoredSessions, createTokens, createUsers, hashPassword } from '../src/auth/index.js';
import { createLlm, checkAnswer, costByModel, costOf, addUsage, runToolLoop, strictSchema, stripNulls } from '../src/llm/index.js';
import { CLIS } from '../src/llm/backends/cli.js';
import { createMcp } from '../src/mcp.js';
import { createOAuth } from '../src/oauth.js';

const secret = 'x'.repeat(32);
const req = (cookie = '') => ({ headers: { cookie }, socket: {} });
const cookieOf = (c) => c.split(';')[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- sign-in ---

test('a password changed while old sign-ins wait: none of them gets in', async () => {
  const users = createUsers(new DatabaseSync(':memory:'), { secret });
  const { user } = await users.add({ name: 'Ada', login: 'ada', password: 'the old password' });
  const waiting = Array.from({ length: 12 }, () => users.signInWithPassword('ada', 'the old password'));
  let changed = false;
  const change = users.setPassword(user.id, 'the new password').then(() => { changed = true; });
  const late = await Promise.all(waiting.map((p) => p.then((who) => changed && who)));
  await change;
  assert.deepEqual(late.filter(Boolean), []);
  assert.ok(await users.signInWithPassword('ada', 'the new password'));
});

test('making an old hash again never overwrites a newer password, and two sign-ins at once both work', async () => {
  const weak = await hashPassword('the old password', { N: 2 ** 12, r: 8, p: 1 });
  const db = new DatabaseSync(':memory:');
  const gate = {}; gate.open = new Promise((r) => { gate.go = r; });
  let hold = true;
  const users = createUsers(db, { secret, checks: { run: async (f) => { const r = await f(); if (hold) await gate.open; return r; } } });
  const { user } = await users.add({ name: 'Ada', login: 'ada', password: 'the old password' });
  const setWeak = () => db.prepare('UPDATE users SET password_hash = ?').run(weak);
  setWeak();
  const old = users.signInWithPassword('ada', 'the old password');
  await users.setPassword(user.id, 'the new password');
  gate.go(); hold = false;
  assert.equal(await old, null);
  assert.ok(await users.signInWithPassword('ada', 'the new password'));
  setWeak();
  const both = await Promise.all([1, 2].map(() => users.signInWithPassword('ada', 'the old password')));
  assert.ok(both.every(Boolean));
  assert.notEqual(db.prepare('SELECT password_hash h FROM users').get().h, weak);
});

for (const kept of [false, true]) {
  test(`a new setup code ends the session of the one before (${kept ? 'stored' : 'signed'} sessions)`, async () => {
    const users = createUsers(new DatabaseSync(':memory:'), { secret, ...(kept ? { sessions: createStoredSessions() } : {}) });
    const first = await users.add({ name: 'Ada', login: 'ada', setup: true });
    const signIn = async (code) => cookieOf(users.cookieFor(req(), await users.signInWithSetupCode(code)));
    const c1 = await signIn(first.setupCode);
    assert.equal(users.fromRequest(req(c1)).mustSetPassword, true);
    const second = users.issueSetupCode(first.user.id);
    assert.equal(users.fromRequest(req(c1)), null);
    const c2 = await signIn(second.setupCode);
    assert.equal(users.fromRequest(req(c2)).mustSetPassword, true);
    users.signOutEverywhere(first.user.id);
    assert.equal(users.fromRequest(req(c2)), null);
  });
}

test('unknown names never hash outside the cap', async () => {
  let running = 0, most = 0;
  const users = createUsers(new DatabaseSync(':memory:'), { secret });
  const original = crypto.scrypt;
  crypto.scrypt = (...a) => { const cb = a.pop(); most = Math.max(most, ++running); return original(...a, (...r) => { running--; cb(...r); }); };
  try { await Promise.allSettled(Array.from({ length: 30 }, () => users.signInWithPassword('nobody', 'whatever it is'))); } finally { crypto.scrypt = original; }
  assert.equal(most, 2);
});

test('a 64-byte key is checked; names from Object.prototype are no role or kind; any fraction of a day works', async () => {
  const salt = crypto.randomBytes(16), key = crypto.scryptSync('a long password', salt, 64, { N: 2 ** 14, r: 8, p: 1 });
  const h = `scrypt:16384:8:1:${salt.toString('base64')}:${key.toString('base64')}`;
  assert.equal(await checkPassword('a long password', h), true);
  assert.equal(await checkPassword('another password', h), false);
  const db = new DatabaseSync(':memory:');
  await assert.rejects(createUsers(db, { secret }).add({ name: 'A', role: 'constructor' }), { code: 'bad_role' });
  assert.throws(() => createTokens(db, { kinds: { api: { prefix: 'a_' } } }).create({ kind: 'constructor', name: 'x' }), { code: 'bad_kind' });
  const s = createSessions({ secret, days: 1 / 7 });
  assert.equal(s.read(req(cookieOf(s.issue(req(), { subject: 'u1' })))).subject, 'u1');
});

// --- OAuth and MCP ---

const CB = 'https://claude.ai/cb';
const verifier = 'v'.repeat(50), challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
function oauthSetup(options = {}) {
  const s = { clock: Date.now(), last: null };
  s.oauth = createOAuth(new DatabaseSync(':memory:'), { issuer: 'https://app.example', now: () => s.clock, onAuthorize(_q, res, r) { s.last = r; res.writeHead(200); res.end(); }, ...options });
  s.call = async (method, url, body, ip = '192.0.2.1') => {
    const out = {};
    const res = { writeHead(status) { out.status = status; }, end(text) { out.body = text?.startsWith?.('{') ? JSON.parse(text) : text; } };
    out.handled = await s.oauth.handle({ method, url, headers: {}, body, socket: { remoteAddress: ip } }, res);
    return out;
  };
  s.register = (ip) => s.call('POST', '/oauth/register', { redirect_uris: [CB], token_endpoint_auth_method: 'none' }, ip);
  s.authorize = (id) => s.call('GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: 'S256' })}`);
  s.code = () => new URL(s.oauth.approve(s.last.id, { subject: '3' }).redirect).searchParams.get('code');
  s.exchange = (id, code) => s.call('POST', '/oauth/token', { client_id: id, grant_type: 'authorization_code', code, code_verifier: verifier });
  return s;
}
async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

test('oauth.handle leaves odd addresses to the app instead of throwing', async () => {
  const s = oauthSetup();
  for (const url of ['//', '///', '//[', 'http://[', '*', '', '/\\']) assert.equal((await s.call('GET', url)).handled, false, url);
  assert.equal((await s.call('GET', '//evil.example/oauth/authorize')).handled, false);
});

test('a caller who hangs up halfway through a body makes nothing throw', async () => {
  const s = oauthSetup();
  let result;
  const srv = await listen((q, r) => { result = s.oauth.handle(q, r); });
  try {
    const sock = net.connect(srv.port, '127.0.0.1', () => sock.write('POST /oauth/token HTTP/1.1\r\nHost: a\r\nContent-Length: 500\r\n\r\nabc'));
    while (!result) await sleep(5);
    sock.destroy();
    assert.equal(await result, true);
  } finally { await srv.close(); }
});

test('a flood of sign-ins keeps nobody out; a request id can not be changed or answered twice', async () => {
  const s = oauthSetup();
  const id = (await s.register()).body.client_id;
  await s.authorize(id);
  const mine = s.last.id;
  for (let i = 0; i < 1500; i++) await s.authorize(id);
  assert.equal((await s.authorize(id)).status, 200);
  assert.equal(s.oauth.request(mine).client.id, id);
  const [body, mac] = mine.split('.');
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), redirectUri: 'https://evil.example/' })).toString('base64url');
  for (const bad of [`${other}.${mac}`, body, `${body}.`, `${body}.${'é'.repeat(43)}`, `${mine}.x`, '', null]) assert.equal(s.oauth.request(bad), null);
  assert.ok(s.oauth.approve(mine, { subject: '3' }).redirect.startsWith(CB));
  assert.throws(() => s.oauth.deny(mine), { code: 'request_expired' });
});

test('registration: an IPv6 /64 is one address, and clients nobody allowed make room', async () => {
  const s = oauthSetup({ registrationsPerHour: 3, maxClients: 4 });
  const got = [];
  for (let i = 1; i <= 4; i++) got.push((await s.register(`2001:db8::${i}`)).status);
  assert.deepEqual(got, [201, 201, 201, 429]);
  const kept = (await s.register('192.0.2.9')).body.client_id;
  await s.authorize(kept);
  assert.equal((await s.exchange(kept, s.code())).status, 200);
  for (const { id } of s.oauth.grants().map((g) => ({ id: g.clientId }))) assert.equal(id, kept);
  assert.equal((await s.register('192.0.2.10')).status, 429, 'full, and none is an hour old');
  await s.call('POST', '/oauth/token', { client_id: kept, grant_type: 'x' });
  s.clock += 2 * 3600e3;
  assert.equal((await s.register('192.0.2.10')).status, 201);
  assert.equal((await s.authorize(kept)).status, 200, 'the one in use stays');
});

test('revokeAll ends a code not exchanged yet, of that subject only', async () => {
  const s = oauthSetup();
  const id = (await s.register()).body.client_id;
  await s.authorize(id);
  const code = s.code();
  s.oauth.revokeAll('4');
  await s.authorize(id);
  const code2 = s.code();
  assert.equal((await s.exchange(id, code)).status, 200);
  s.oauth.revokeAll('3');
  assert.equal((await s.exchange(id, code2)).body.error, 'invalid_grant');
});

test('CIMD: a refresh works while the client\'s site is down, a known document is kept, and "*" means public names', async () => {
  const doc = 'https://claude.ai/client.json';
  let up = true;
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    if (!up) throw new Error('down');
    return new Response(url.includes('big') ? 'x'.repeat(1e6) : JSON.stringify({ client_id: url, redirect_uris: [CB] }));
  };
  const s = oauthSetup({ fetchImpl, clientMetadataHosts: '*' });
  assert.equal((await s.authorize(doc)).status, 200);
  const t = (await s.exchange(doc, s.code())).body;
  up = false; s.clock += 2 * 3600e3;
  assert.equal((await s.call('POST', '/oauth/token', { client_id: doc, grant_type: 'refresh_token', refresh_token: t.refresh_token })).status, 200);
  assert.equal((await s.authorize(doc)).status, 200, 'the copy from before');
  up = true; asked.length = 0;
  for (const bad of ['https://127.0.0.1/c', 'https://[::1]/c', 'https://localhost/c', 'https://localhost./c', 'https://nas/c', 'https://box.local/c']) assert.equal((await s.authorize(bad)).status, 400, bad);
  assert.deepEqual(asked, []);
  assert.equal((await s.authorize('https://ok.example/big')).status, 400);
});

test('a body a framework has read: given as { body } it works, left out it is a 500, never a wait', async () => {
  const mcp = createMcp({ name: 'x' }), { oauth } = oauthSetup();
  const srv = await listen(async (q, r) => {
    let text = ''; for await (const c of q) text += c;
    const given = q.headers['x-give'] ? { body: JSON.parse(text) } : {};
    if (!(await oauth.handle(q, r, given))) await mcp.handle(q, r, given);
  });
  const post = (p, body, headers = {}) => fetch(srv.base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  try {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }, client = { redirect_uris: [CB] };
    assert.equal((await post('/mcp', ping)).status, 500);
    assert.deepEqual(await (await post('/mcp', ping, { 'x-give': '1' })).json(), { jsonrpc: '2.0', id: 1, result: {} });
    assert.equal((await post('/oauth/register', client)).status, 500);
    assert.equal((await post('/oauth/register', client, { 'x-give': '1' })).status, 201);
  } finally { await srv.close(); }
});

test('MCP: a body far over the limit ends the call', async () => {
  const mcp = createMcp({ name: 'x', maxBodyBytes: 1000 });
  let result;
  const srv = await listen((q, r) => { result = mcp.handle(q, r).then(() => 'ended'); });
  try {
    const sock = net.connect(srv.port, '127.0.0.1', () => sock.write(`POST /mcp HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n${`3e8\r\n${'a'.repeat(1000)}\r\n`.repeat(20)}`));
    sock.on('error', () => {});
    while (!result) await sleep(5);
    assert.equal(await Promise.race([result, sleep(3000)]), 'ended');
  } finally { await srv.close(); }
});

// --- LLM ---

const SCHEMA = { type: 'object', required: ['x'], properties: { x: { type: 'string' } } };
function script(code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-test-'));
  const file = path.join(dir, 'run.mjs');
  fs.writeFileSync(file, code);
  return { dir, options: { backend: 'command', command: process.execPath, args: [file] } };
}
const client = (f) => ({ beta: { messages: { stream: (p) => ({ finalMessage: async () => f(p) }) } } });
const answer = (extra = {}) => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1e6 }, ...extra });

test('a CLI: letters split over chunks stay whole, and it runs in a folder of its own', async () => {
  const { options } = script(`process.stdin.resume(); process.stdin.on('end', () => {
    const b = Buffer.from(JSON.stringify({ x: 'æøå', cwd: process.cwd() })); const at = b.indexOf(0xc3) + 1;
    process.stdout.write(b.subarray(0, at)); setTimeout(() => process.stdout.write(b.subarray(at)), 200); });`);
  const { data } = await createLlm(options).ask({ prompt: 'p', schema: SCHEMA });
  assert.equal(data.x, 'æøå');
  assert.match(path.basename(data.cwd), /^keeperkit-cwd-/);
});

test('a CLI answer without JSON is asked for once more', async () => {
  const { dir, options } = script(`import fs from 'node:fs'; const f = new URL('n', import.meta.url); const again = fs.existsSync(f); fs.writeFileSync(f, '');
    process.stdin.resume(); process.stdin.on('end', () => console.log(again ? '{"x":"ok"}' : 'Sorry, only prose.'));`);
  const r = await createLlm(options).ask({ prompt: 'p', schema: SCHEMA });
  assert.deepEqual([r.data, r.tries], [{ x: 'ok' }, 2]);
  assert.ok(dir);
});

test('a timeout and a stop answer at once, though a program the CLI started goes on; stopped before: nothing runs', async () => {
  const { dir, options } = script(`import { spawn } from 'node:child_process'; import fs from 'node:fs'; fs.writeFileSync(new URL('ran', import.meta.url), '');
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit' }); setTimeout(() => {}, 6000);`);
  let from = Date.now();
  await assert.rejects(createLlm({ ...options, timeoutSeconds: 1 }).ask({ prompt: 'p' }), { code: 'timeout' });
  assert.ok(Date.now() - from < 4000);
  from = Date.now();
  await assert.rejects(createLlm(options).ask({ prompt: 'p', signal: AbortSignal.timeout(500) }), /Stopped/);
  assert.ok(Date.now() - from < 4000);
  fs.rmSync(path.join(dir, 'ran'));
  await assert.rejects(createLlm(options).ask({ prompt: 'p', signal: AbortSignal.abort() }), /Stopped/);
  assert.equal(fs.existsSync(path.join(dir, 'ran')), false);
});

test('Codex: the strict form is valid, only its own nulls go, and effort is passed on', () => {
  const s = {
    type: 'object', required: ['n', 'list'], $defs: { P: { type: 'object', properties: { a: { type: 'string' } } } },
    properties: { n: { type: ['string', 'null'] }, o: { anyOf: [{ type: 'string' }, { type: 'number' }] }, r: { $ref: '#/$defs/P' }, k: { type: 'string', const: 'z' }, list: { type: 'array', items: { $ref: '#/$defs/P' } } },
  };
  const t = strictSchema(s);
  assert.deepEqual(t.properties.o, { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] });
  assert.deepEqual(t.properties.r, { anyOf: [{ $ref: '#/$defs/P' }, { type: 'null' }] });
  assert.deepEqual(t.properties.k, { anyOf: [{ type: 'string', const: 'z' }, { type: 'null' }] });
  assert.deepEqual(t.$defs.P, { type: 'object', properties: { a: { type: ['string', 'null'] } }, required: ['a'], additionalProperties: false });
  const given = { n: null, o: null, r: null, k: null, list: [{ a: null }, { a: 'b' }] };
  assert.deepEqual(checkAnswer(t, given), []);
  const out = stripNulls(given, s);
  assert.deepEqual(out, { n: null, list: [{}, { a: 'b' }] });
  assert.deepEqual(checkAnswer(s, out), []);
  assert.deepEqual(stripNulls({ a: null, b: 1 }), { b: 1 }, 'without a schema, as before');
  const args = CLIS.codex.args({ effort: 'low' }, { effort: 'high' }, { images: [], answer: 'a' });
  assert.equal(args[args.indexOf('-c') + 1], 'model_reasoning_effort=high');
});

test('checkAnswer: const, number bounds, $ref, allOf and schemas for other properties', () => {
  const bad = (s, v) => assert.equal(checkAnswer(s, v).length, 1, JSON.stringify(s));
  bad({ const: 'a' }, 'b');
  bad({ type: 'integer', minimum: 1, maximum: 5 }, 9);
  bad({ type: 'number', exclusiveMinimum: 0 }, 0);
  bad({ allOf: [{ type: 'string' }] }, 1);
  bad({ type: 'object', additionalProperties: { type: 'string' } }, { a: 1 });
  const tree = { $ref: '#/$defs/N', $defs: { N: { type: 'object', required: ['v'], properties: { v: { type: 'string' }, kids: { type: 'array', items: { $ref: '#/$defs/N' } } } } } };
  assert.deepEqual(checkAnswer(tree, { v: 'a', kids: [{ v: 'b' }] }), []);
  assert.deepEqual(checkAnswer(tree, { v: 'a', kids: [{}] }), ['answer.kids[0] is missing "v"']);
});

test('costs: long prompts, older models, and models that declined first', async () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(costOf({ input_tokens: 100000 }, 'haiku'), 0.01);
  near(costOf({ input_tokens: 1000, cache_read_input_tokens: 100000 }, 'haiku'), (1000 * 0.5 + 100000 * 0.05) / 1e6);
  near(costOf({ input_tokens: 1e6 }, 'claude-opus-4-8'), 5);
  const sum = {};
  for (const n of [60000, 60000, 200000]) addUsage(sum, { input_tokens: n }, 'claude-haiku-5-5');
  near(costByModel({ 'claude-haiku-5-5': sum }), (120000 * 0.1 + 200000 * 0.5) / 1e6);
  near(costByModel({ 'claude-haiku-5-5': addUsage({}, sum) }), (120000 * 0.1 + 200000 * 0.5) / 1e6);

  const fell = (category) => answer({ model: 'claude-opus-4-8', usage: { input_tokens: 1e6, iterations: [
    { type: 'message', model: 'claude-opus-5-5', input_tokens: 1e6, output_tokens: 0 }, { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 1e6 }] },
  content: [{ type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' }, trigger: { category } }, { type: 'text', text: 'hi' }] });
  const cost = async (r) => (await createLlm({ client: client(() => r) }).ask({ prompt: 'p' })).costUsd;
  near(await cost(fell('bio')), 9);
  near(await cost(fell('cyber')), 5);
  const loop = await runToolLoop({ client: client(() => fell('bio')), prompt: 'p' });
  near(loop.costUsd, 9);
  assert.deepEqual(Object.keys(loop.byModel).sort(), ['claude-opus-4-8', 'claude-opus-5-5']);
});

test('the API: errors say what they cost, with the tries before; no JSON is asked for again; a full window is cut off', async () => {
  const ask = (f, extra = {}) => createLlm({ client: client(f) }).ask({ prompt: 'p', ...extra });
  await assert.rejects(ask(() => answer({ stop_reason: 'refusal', stop_details: { category: 'bio' } })), (e) => e.code === 'refused' && e.costUsd === 4);
  await assert.rejects(ask(() => answer({ stop_reason: 'refusal', stop_details: { category: 'cyber' } })), (e) => e.costUsd === 0);
  await assert.rejects(ask(() => answer({ stop_reason: 'model_context_window_exceeded' })), { code: 'cut_off' });
  let n = 0;
  await assert.rejects(ask(() => answer(n++ ? { stop_reason: 'max_tokens' } : {}), { schema: SCHEMA }), (e) => e.code === 'cut_off' && e.costUsd === 8);
});

test('the tool loop: how it ended, and how many answers there were', async () => {
  const done = await runToolLoop({ client: client(() => answer()), prompt: 'p' });
  assert.deepEqual([done.outcome, done.turns], ['done', 1]);
  const full = await runToolLoop({ client: client(() => answer({ stop_reason: 'model_context_window_exceeded' })), prompt: 'p' });
  assert.equal(full.outcome, 'cut_off');
  const ac = new AbortController();
  const stopped = await runToolLoop({ client: client(() => { ac.abort(); throw new Error('Request was aborted.'); }), prompt: 'p', signal: ac.signal });
  assert.deepEqual([stopped.outcome, stopped.turns], ['stopped', 0]);
  const own = await runToolLoop({ client: client(() => answer()), prompt: 'p', onTurn() { throw new Error('database is locked'); } });
  assert.deepEqual([own.outcome, own.error], ['error', 'database is locked']);
});
