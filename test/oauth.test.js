// The OAuth authorization server: metadata, registration, CIMD clients, the code flow with PKCE, refresh
// rotation, revocation and the resource's checks, end to end over HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createOAuth, canonicalResource } from '../src/oauth.js';

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

async function setup(options = {}) {
  const db = new DatabaseSync(':memory:');
  const seen = [];
  let clock = Date.parse('2026-12-21T12:00:00Z');
  let server, base;
  const make = (issuer) => createOAuth(db, {
    issuer, scopes: { research: 'Run research', read: 'Read the notes' }, resourceName: 'Demo',
    onAuthorize: (req, res, request) => { seen.push(request); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: request.id })); },
    now: () => clock, ...options,
  });
  let oauth;
  server = http.createServer(async (req, res) => {
    if (await oauth.handle(req, res)) return;
    if (new URL(req.url, base).pathname === '/mcp') {
      const who = oauth.verify(req);
      if (!who) return oauth.unauthorized(req, res);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(who));
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  oauth = make(base);
  const form = (path, params, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(params) });
  const json = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const authorize = (params) => fetch(`${base}/oauth/authorize?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined))}`, { redirect: 'manual' });
  return {
    db, base, seen, form, json, authorize, get oauth() { return oauth; },
    tick: (ms) => { clock += ms; },
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Registers a public client and runs the flow to tokens. */
async function signIn(s, { redirect = CLAUDE, scope } = {}) {
  const reg = await (await s.json('/oauth/register', { client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' })).json();
  const { verifier, challenge } = pkce();
  const r = await s.authorize({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st8', resource: `${s.base}/mcp`, ...(scope ? { scope } : {}) });
  assert.equal(r.status, 200, await r.clone().text());
  const { id } = await r.json();
  const { redirect: back } = s.oauth.approve(id, { subject: 'user:1', label: 'Ada' });
  const code = new URL(back).searchParams.get('code');
  const tokens = await (await s.form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier, client_id: reg.client_id, resource: `${s.base}/mcp` })).json();
  return { reg, code, verifier, back, tokens };
}

test('the metadata a client discovers, and the 401 that sends it there', async () => {
  const s = await setup();
  try {
    const unauth = await fetch(`${s.base}/mcp`, { method: 'POST' });
    assert.equal(unauth.status, 401);
    const wa = unauth.headers.get('www-authenticate');
    assert.equal(wa, `Bearer resource_metadata="${s.base}/.well-known/oauth-protected-resource/mcp", scope="research read"`);

    for (const p of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const m = await (await fetch(s.base + p)).json();
      assert.deepEqual(m, { resource: `${s.base}/mcp`, authorization_servers: [s.base], scopes_supported: ['research', 'read'], bearer_methods_supported: ['header'], resource_name: 'Demo' });
    }
    const as = await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.issuer, s.base);
    assert.equal(as.authorization_endpoint, `${s.base}/oauth/authorize`);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
    assert.equal(as.client_id_metadata_document_supported, true);
    assert.equal(as.registration_endpoint, `${s.base}/oauth/register`);

    const bad = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer kk_at_nope' } });
    assert.match(bad.headers.get('www-authenticate'), /error="invalid_token"/);
    assert.equal((await fetch(`${s.base}/other`)).status, 404, 'other paths are the app\'s');
  } finally { await s.close(); }
});

test('the whole flow: register, authorize, approve, tokens, the resource, refresh with rotation', async () => {
  const s = await setup();
  try {
    const { reg, back, tokens, code, verifier } = await signIn(s);
    assert.match(reg.client_id, /^kk_client_/);
    assert.equal(reg.client_secret, undefined, 'a public client gets no secret');
    const req = s.seen[0];
    assert.equal(req.client.name, 'Claude');
    assert.equal(req.client.redirectHost, 'claude.ai');
    assert.equal(req.client.loopback, false);
    assert.deepEqual(req.scopes.map((x) => x.name), ['research', 'read'], 'no scope asked: all');
    const u = new URL(back);
    assert.equal(u.origin + u.pathname, CLAUDE);
    assert.equal(u.searchParams.get('state'), 'st8');
    assert.equal(u.searchParams.get('iss'), s.base);

    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(tokens.expires_in, 3600);
    assert.equal(tokens.scope, 'research read');
    assert.match(tokens.access_token, /^kk_at_/);
    assert.match(tokens.refresh_token, /^kk_rt_/);

    const me = await (await fetch(`${s.base}/mcp`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json();
    assert.equal(me.subject, 'user:1');
    assert.equal(me.label, 'Ada');
    assert.deepEqual(me.client, { id: reg.client_id, name: 'Claude' });
    assert.equal(s.oauth.verify({ headers: { authorization: `Bearer ${tokens.access_token}` } }, { scope: 'research' }).subject, 'user:1');
    assert.equal(s.oauth.verify({ headers: { authorization: `Bearer ${tokens.access_token}` } }, { scope: 'admin' }), null);

    // the code works once; used again, it ends the grant it gave
    const again = await s.form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: CLAUDE, code_verifier: verifier, client_id: reg.client_id });
    assert.equal(again.status, 400);
    assert.equal((await again.json()).error, 'invalid_grant');
    assert.equal(s.oauth.verify({ headers: { authorization: `Bearer ${tokens.access_token}` } }), null, 'a replayed code revokes');
  } finally { await s.close(); }
});

test('refresh tokens rotate; an old one used later ends the grant, a quick retry does not', async () => {
  const s = await setup();
  try {
    const { reg, tokens } = await signIn(s);
    const refresh = (rt) => s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: rt, client_id: reg.client_id });
    const r1 = await (await refresh(tokens.refresh_token)).json();
    assert.notEqual(r1.refresh_token, tokens.refresh_token);
    assert.ok(r1.access_token);

    const retry = await refresh(tokens.refresh_token);
    assert.equal(retry.status, 200, 'a retry within the leeway gets a pair');

    s.tick(5 * 60e3);
    const late = await refresh(tokens.refresh_token);
    assert.equal(late.status, 400);
    assert.equal((await late.json()).error, 'invalid_grant');
    assert.equal(s.oauth.verify({ headers: { authorization: `Bearer ${r1.access_token}` } }), null, 'the whole grant ended');
    assert.equal((await refresh(r1.refresh_token)).status, 400);
    assert.equal(s.oauth.grants({ includeRevoked: true })[0].active, false);
  } finally { await s.close(); }
});

test('access tokens expire; grants are listed and revoked', async () => {
  const s = await setup();
  try {
    const { tokens } = await signIn(s);
    const auth = { headers: { authorization: `Bearer ${tokens.access_token}` } };
    assert.ok(s.oauth.verify(auth));
    const [g] = s.oauth.grants({ subject: 'user:1' });
    assert.deepEqual({ ...g, createdAt: 'x', lastUsedAt: 'x' }, {
      id: 1, clientId: g.clientId, clientName: 'Claude', redirectHost: 'claude.ai', subject: 'user:1', scopes: ['research', 'read'],
      label: 'Ada', createdAt: 'x', lastUsedAt: 'x', revokedAt: null, active: true,
    });
    s.tick(61 * 60e3);
    assert.equal(s.oauth.verify(auth), null, 'an hour later');

    const { tokens: t2 } = await signIn(s);
    assert.equal(s.oauth.revokeAll('user:1'), 2);
    assert.equal(s.oauth.verify({ headers: { authorization: `Bearer ${t2.access_token}` } }), null);
    assert.equal(s.oauth.grants({ subject: 'user:1' }).length, 0);
    assert.throws(() => s.oauth.revokeGrant(99), /No such grant/);
  } finally { await s.close(); }
});

test('the authorization request is checked: client, redirect, PKCE, resource, scopes', async () => {
  const s = await setup();
  try {
    const reg = await (await s.json('/oauth/register', { client_name: 'Claude', redirect_uris: [CLAUDE, 'https://claude.com/api/mcp/auth_callback'], token_endpoint_auth_method: 'none' })).json();
    const { challenge } = pkce();
    const ok = { response_type: 'code', client_id: reg.client_id, redirect_uri: CLAUDE, code_challenge: challenge, code_challenge_method: 'S256', state: 'x' };

    let r = await s.authorize({ ...ok, client_id: 'kk_client_unknown' });
    assert.equal(r.status, 400, 'an unknown client gets a page, never a redirect');
    assert.match(await r.text(), /doesn&#39;t know/);
    r = await s.authorize({ ...ok, redirect_uri: 'https://evil.example/cb' });
    assert.equal(r.status, 400, 'an unregistered redirect gets a page');
    r = await s.authorize({ ...ok, redirect_uri: undefined });
    assert.equal(r.status, 400, 'two redirect URIs: one must be named');

    const err = async (params) => {
      const res = await s.authorize(params);
      assert.equal(res.status, 302);
      return new URL(res.headers.get('location')).searchParams.get('error');
    };
    assert.equal(await err({ ...ok, response_type: 'token' }), 'unsupported_response_type');
    assert.equal(await err({ ...ok, code_challenge: undefined }), 'invalid_request');
    assert.equal(await err({ ...ok, code_challenge_method: 'plain' }), 'invalid_request');
    assert.equal(await err({ ...ok, resource: 'https://elsewhere.example/mcp' }), 'invalid_target');

    r = await s.authorize({ ...ok, scope: 'read offline_access', resource: `${s.base}/mcp/` });
    assert.equal(r.status, 200, 'a trailing slash is the same resource');
    const { id } = await r.json();
    assert.deepEqual(s.oauth.request(id).scopes.map((x) => x.name), ['read'], 'unknown scopes are left out');
    const { redirect } = s.oauth.deny(id);
    assert.equal(new URL(redirect).searchParams.get('error'), 'access_denied');
    assert.throws(() => s.oauth.approve(id, { subject: 'user:1' }), /expired/, 'a request is answered once');

    r = await s.authorize(ok);
    const { id: id2 } = await r.json();
    s.tick(11 * 60e3);
    assert.equal(s.oauth.request(id2), null);
    assert.throws(() => s.oauth.approve(id2, { subject: 'user:1' }), /expired/);
  } finally { await s.close(); }
});

test('the token request is checked: verifier, redirect, client, resource', async () => {
  const s = await setup();
  try {
    const reg = await (await s.json('/oauth/register', { client_name: 'Claude', redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' })).json();
    const other = await (await s.json('/oauth/register', { client_name: 'Other', redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' })).json();
    const codeFor = async () => {
      const { verifier, challenge } = pkce();
      const r = await s.authorize({ response_type: 'code', client_id: reg.client_id, code_challenge: challenge, code_challenge_method: 'S256' });
      const { id } = await r.json();
      return { verifier, code: new URL(s.oauth.approve(id, { subject: 'user:2' }).redirect).searchParams.get('code') };
    };
    const exchange = (p) => s.form('/oauth/token', { grant_type: 'authorization_code', client_id: reg.client_id, ...p });
    let c = await codeFor();
    let r = await exchange({ code: c.code, code_verifier: pkce().verifier });
    assert.equal((await r.json()).error, 'invalid_grant', 'a wrong verifier');
    c = await codeFor();
    r = await exchange({ code: c.code, code_verifier: c.verifier, redirect_uri: 'https://claude.ai/other' });
    assert.equal((await r.json()).error, 'invalid_grant', 'another redirect_uri');
    c = await codeFor();
    r = await exchange({ code: c.code, code_verifier: c.verifier, client_id: other.client_id });
    assert.equal((await r.json()).error, 'invalid_grant', 'another client');
    c = await codeFor();
    r = await exchange({ code: c.code, code_verifier: c.verifier, resource: 'https://elsewhere.example/mcp' });
    assert.equal((await r.json()).error, 'invalid_target');
    c = await codeFor();
    s.tick(6 * 60e3);
    r = await exchange({ code: c.code, code_verifier: c.verifier });
    assert.equal((await r.json()).error, 'invalid_grant', 'an expired code');

    r = await s.form('/oauth/token', { grant_type: 'password', client_id: reg.client_id });
    assert.equal((await r.json()).error, 'unsupported_grant_type');
    r = await s.form('/oauth/token', { grant_type: 'authorization_code', client_id: 'kk_client_nope' });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error, 'invalid_client');
    assert.equal((await fetch(`${s.base}/oauth/token`)).status, 405);
  } finally { await s.close(); }
});

test('confidential clients authenticate with Basic or the body', async () => {
  const s = await setup();
  try {
    const reg = await (await s.json('/oauth/register', { client_name: 'Server app', redirect_uris: ['https://app.example/cb'] })).json();
    assert.equal(reg.token_endpoint_auth_method, 'client_secret_basic', 'the RFC 7591 default');
    assert.match(reg.client_secret, /^kk_cs_/);
    const { verifier, challenge } = pkce();
    const { id } = await (await s.authorize({ response_type: 'code', client_id: reg.client_id, code_challenge: challenge, code_challenge_method: 'S256' })).json();
    const code = new URL(s.oauth.approve(id, { subject: 'user:3', scopes: ['read'] }).redirect).searchParams.get('code');

    let r = await s.form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id });
    assert.equal(r.status, 401, 'no secret');
    const basic = Buffer.from(`${encodeURIComponent(reg.client_id)}:${encodeURIComponent('wrong')}`).toString('base64');
    r = await s.form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier }, { authorization: `Basic ${basic}` });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /^Basic/);
    const good = Buffer.from(`${encodeURIComponent(reg.client_id)}:${encodeURIComponent(reg.client_secret)}`).toString('base64');
    r = await s.form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier }, { authorization: `Basic ${good}` });
    const t = await r.json();
    assert.equal(t.scope, 'read', 'the scopes the person allowed');

    r = await s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: reg.client_id, client_secret: reg.client_secret, scope: 'research' });
    assert.equal((await r.json()).error, 'invalid_scope', 'a refresh adds no scope');
  } finally { await s.close(); }
});

test('registration is checked and limited', async () => {
  const s = await setup({ registrationsPerHour: 3 });
  try {
    const bad = async (body, error) => {
      const r = await s.json('/oauth/register', body);
      assert.equal(r.status, 400);
      assert.equal((await r.json()).error, error);
    };
    await bad({ redirect_uris: [] }, 'invalid_redirect_uri');
    await bad({ redirect_uris: ['http://example.com/cb'] }, 'invalid_redirect_uri');
    await bad({ redirect_uris: ['https://example.com/cb#x'] }, 'invalid_redirect_uri');
    await bad({ redirect_uris: ['myapp://cb'] }, 'invalid_redirect_uri');
    await bad({ redirect_uris: [CLAUDE], token_endpoint_auth_method: 'private_key_jwt' }, 'invalid_client_metadata');
    await bad({ redirect_uris: [CLAUDE], grant_types: ['client_credentials'] }, 'invalid_client_metadata');
    for (let i = 0; i < 3; i++) assert.equal((await s.json('/oauth/register', { redirect_uris: ['http://localhost/callback'], token_endpoint_auth_method: 'none' })).status, 201);
    assert.equal((await s.json('/oauth/register', { redirect_uris: [CLAUDE] })).status, 429);
  } finally { await s.close(); }
});

test('Claude Code: a loopback redirect on any port; localhost and 127.0.0.1 alike', async () => {
  const s = await setup();
  try {
    const reg = await (await s.json('/oauth/register', { client_name: 'Claude Code', redirect_uris: ['http://localhost/callback'], token_endpoint_auth_method: 'none' })).json();
    const { challenge } = pkce();
    const go = (redirect_uri) => s.authorize({ response_type: 'code', client_id: reg.client_id, redirect_uri, code_challenge: challenge, code_challenge_method: 'S256' });
    assert.equal((await go('http://localhost:3118/callback')).status, 200);
    assert.equal((await go('http://127.0.0.1:51000/callback')).status, 200);
    assert.equal((await go('http://localhost:3118/other')).status, 400, 'another path');
    assert.equal(s.seen.at(-1).client.loopback, true);
  } finally { await s.close(); }
});

test('CIMD: a client id that is the URL of its metadata, from an allowed host only', async () => {
  const docUrl = 'https://claude.ai/oauth/claude-code-client-metadata';
  let fetched = 0;
  const fetchImpl = async (url, init) => {
    fetched++;
    assert.equal(init.redirect, 'error');
    const doc = url === docUrl
      ? { client_id: docUrl, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' }
      : { client_id: 'https://claude.ai/wrong', redirect_uris: [CLAUDE] };
    return new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=600' } });
  };
  const s = await setup({ fetchImpl });
  try {
    const { verifier, challenge } = pkce();
    const r = await s.authorize({ response_type: 'code', client_id: docUrl, redirect_uri: 'http://localhost:4000/callback', code_challenge: challenge, code_challenge_method: 'S256' });
    assert.equal(r.status, 200);
    const req = s.seen.at(-1);
    assert.deepEqual([req.client.kind, req.client.host, req.client.name], ['metadata', 'claude.ai', 'Claude Code']);
    const code = new URL(s.oauth.approve(req.id, { subject: 'user:1' }).redirect).searchParams.get('code');
    const t = await (await s.form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: docUrl })).json();
    assert.ok(t.access_token);
    assert.equal(fetched, 1, 'cached');

    assert.equal((await s.authorize({ response_type: 'code', client_id: 'https://claude.ai/other-doc', code_challenge: challenge, code_challenge_method: 'S256' })).status, 400, 'its client_id must be its URL');
    assert.equal((await s.authorize({ response_type: 'code', client_id: 'https://evil.example/doc', code_challenge: challenge, code_challenge_method: 'S256' })).status, 400, 'a host not allowed is never fetched');
    assert.equal(fetched, 2);
  } finally { await s.close(); }
});

test('revocation: a refresh token ends its grant', async () => {
  const s = await setup();
  try {
    const { reg, tokens } = await signIn(s);
    const r = await s.form('/oauth/revoke', { token: tokens.refresh_token, client_id: reg.client_id });
    assert.equal(r.status, 200);
    assert.equal(s.oauth.verify({ headers: { authorization: `Bearer ${tokens.access_token}` } }), null);
    assert.equal((await s.form('/oauth/revoke', { token: 'whatever', client_id: reg.client_id })).status, 200, 'an unknown token: 200 too');
  } finally { await s.close(); }
});

test('options are checked; resources are compared in one form', () => {
  const db = new DatabaseSync(':memory:');
  const onAuthorize = () => {};
  assert.throws(() => createOAuth(db, { issuer: 'http://app.example.com', onAuthorize }), /https/);
  assert.throws(() => createOAuth(db, { issuer: 'https://app.example.com/sub', onAuthorize }), /origin only/);
  assert.throws(() => createOAuth(db, { issuer: 'https://app.example.com' }), /onAuthorize/);
  assert.equal(createOAuth(db, { issuer: 'https://App.Example.com', onAuthorize }).resource, 'https://app.example.com/mcp');
  assert.equal(canonicalResource('HTTPS://X.example/mcp/#frag'), 'https://x.example/mcp');
  assert.equal(canonicalResource('https://x.example/'), 'https://x.example');
});
