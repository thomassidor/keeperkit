// An OAuth 2.1 authorization server for an app's own MCP endpoint (or any API of its own), so Claude (claude.ai,
// the desktop and mobile apps, Claude Code) can connect as a custom connector and the app's own sign-in decides
// who may. The app keeps its sign-in and its consent page; this does the rest:
//
//   - the metadata clients look for: protected resource (RFC 9728) and authorization server (RFC 8414)
//   - clients: registered on the fly (RFC 7591), or a client id that is the URL of its metadata document (CIMD),
//     from hosts the app allows (claude.ai by default)
//   - the authorization code flow with PKCE (S256 only), the `resource` parameter (RFC 8707), refresh tokens that
//     rotate (a stolen one used after its replacement ends the grant), and revocation (RFC 7009)
//   - checking a request's Bearer token, and the 401 that starts sign-in in the client
//
//   const oauth = createOAuth(db, {
//     issuer: 'https://app.example.com', resourcePath: '/mcp', scopes: { notes: 'Read and change your notes' },
//     onAuthorize: (req, res, request) => {   // the app's page: sign in if needed, then Allow or Deny
//       const me = users.fromRequest(req)
//       if (!me) return redirect(res, `/login?next=${encodeURIComponent(req.url)}`)
//       renderConsent(res, request)             // a form that POSTs request.id back to the app
//     },
//   })
//   // in the app's request handler, before its own routes (these requests carry no cookie, so they are exempt
//   // from its cross-site check):
//   if (await oauth.handle(req, res)) return
//   // the consent form's POST, after the app's own session and CSRF checks:
//   const { redirect } = allow ? oauth.approve(id, { subject: String(me.id), label: me.name }) : oauth.deny(id)
//   // the MCP endpoint
//   const who = oauth.verify(req)               // { subject, scopes, client, grantId, … } or null
//   if (!who) return oauth.challenge(res)
//
// Tokens are random and kept as SHA-256 only, in three tables (prefix `table`, default "oauth"): clients, grants
// (one per "Allow", listed and revoked by the app) and tokens (codes, access and refresh tokens).
import crypto from 'node:crypto';
import { isPrivateHostName, limitKey } from './http.js';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const sameHash = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class OAuthError extends Error {
  constructor(error, description, status = 400) { super(description); this.error = error; this.status = status; }
}

/** A resource URI in the form compared: lowercase scheme and host (URL does that), no fragment, no trailing slash. */
export function canonicalResource(uri) {
  const u = new URL(String(uri));
  u.hash = '';
  return !u.search && u.href.endsWith('/') ? u.href.slice(0, -1) : u.href;
}

/** Whether a redirect URI may be registered: https, or http on the machine itself (Claude Code), without a fragment. */
function redirectProblem(uri) {
  let u;
  try { u = new URL(String(uri)); } catch { return 'is not a URL'; }
  if (String(uri).length > 2000) return 'is too long';
  if (u.hash || String(uri).includes('#')) return 'has a fragment';
  if (u.username || u.password) return 'has a user name or password';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && LOOPBACK.has(u.hostname)) return null;
  return 'must be https, or http on localhost';
}

/**
 * Whether a redirect URI in a request is one the client has: the same string, or both on the machine itself with
 * the same path and query on any port (a CLI picks a free port each time; localhost and 127.0.0.1 count the same).
 */
function redirectMatches(given, registered) {
  if (given === registered) return true;
  let a, b;
  try { a = new URL(given); b = new URL(registered); } catch { return false; }
  const loop = (u) => u.protocol === 'http:' && LOOPBACK.has(u.hostname);
  if (!loop(a) || !loop(b)) return false;
  const host = (u) => (u.hostname === '[::1]' ? '[::1]' : 'localhost-or-127');
  return host(a) === host(b) && a.pathname === b.pathname && a.search === b.search && !a.hash;
}

async function readBody(req, given, limit = 64 << 10) {
  if (given !== undefined) return given;
  if (req.body !== undefined) return req.body;
  if (req.readableEnded) throw new OAuthError('server_error', 'The body was read already: the app must give it to handle() as { body }.', 500);
  const chunks = []; let size = 0;
  try {
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new OAuthError('invalid_request', 'The request is too large.', 413);
      chunks.push(c);
    }
  } catch (e) {
    if (e instanceof OAuthError) throw e;
    throw new OAuthError('invalid_request', 'The request broke off.');   // the caller hung up: nothing for the app to catch
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A fetch answer's text, or null past the limit (without reading on). */
async function textUpTo(r, limit) {
  if (Number(r.headers.get('content-length')) > limit) return null;
  const chunks = []; let size = 0;
  for await (const c of r.body || []) {
    size += c.length;
    if (size > limit) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A form (the token endpoint's) or JSON body as a plain object of strings. */
async function readParams(req, given) {
  const body = await readBody(req, given);
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return { ...body };
  const text = String(body || '');
  const type = String(req.headers?.['content-type'] || '').toLowerCase();
  if (type.includes('application/json')) {
    try { const o = JSON.parse(text || '{}'); if (o && typeof o === 'object' && !Array.isArray(o)) return o; } catch { /* below */ }
    throw new OAuthError('invalid_request', 'The body is not a JSON object.');
  }
  return Object.fromEntries(new URLSearchParams(text));
}

export function createOAuth(db, {
  issuer, resourcePath = '/mcp', resourceName, scopes = { mcp: 'Use the tools' }, onAuthorize,
  accessMinutes = 60, refreshDays = 30, codeMinutes = 5, requestMinutes = 10, refreshLeewaySeconds = 60, grantDays = null,
  registration = true, registrationsPerHour = 20, maxClients = 500, clientMetadataHosts = ['claude.ai'],
  table = 'oauth', tokenPrefix = 'kk', trustProxy = false, fetchImpl = globalThis.fetch, now = Date.now,
} = {}) {
  if (!db) throw new Error('createOAuth needs a database.');
  if (!/^[A-Za-z_]\w*$/.test(table)) throw new Error(`Not a table name: ${table}`);
  if (typeof onAuthorize !== 'function') throw new Error('Give createOAuth onAuthorize(req, res, request): the page where a person signs in and allows the client.');
  let iss;
  try { iss = new URL(issuer); } catch { throw new Error('The issuer is the app\'s address, like https://app.example.com.'); }
  if (iss.pathname !== '/' || iss.search || iss.hash) throw new Error('The issuer is the app\'s origin only, without a path.');
  if (iss.protocol !== 'https:' && !(iss.protocol === 'http:' && LOOPBACK.has(iss.hostname))) throw new Error('The issuer must be https (http only on localhost).');
  if (!String(resourcePath).startsWith('/')) throw new Error('resourcePath starts with "/".');
  if (!scopes || !Object.keys(scopes).length) throw new Error('Give at least one scope: scopes: { mcp: "Use the tools" }.');
  for (const s of Object.keys(scopes)) if (!/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(s)) throw new Error(`Not a scope name: ${s}`);
  if (grantDays !== null && !(Number(grantDays) > 0)) throw new Error('grantDays is a number of days above 0, or null for no longest age.');

  const ISSUER = iss.origin;
  const RESOURCE = canonicalResource(ISSUER + resourcePath);
  const SCOPES = Object.keys(scopes);
  const PRM_PATH = `/.well-known/oauth-protected-resource${resourcePath === '/' ? '' : resourcePath}`;
  const PRM_URL = ISSUER + PRM_PATH;
  const P = { at: `${tokenPrefix}_at_`, rt: `${tokenPrefix}_rt_`, code: `${tokenPrefix}_code_`, client: `${tokenPrefix}_client_`, secret: `${tokenPrefix}_cs_` };
  const T = { clients: `${table}_clients`, grants: `${table}_grants`, tokens: `${table}_tokens` };
  const iso = (ms = now()) => new Date(ms).toISOString();

  db.exec(`CREATE TABLE IF NOT EXISTS ${T.clients} (
    id TEXT PRIMARY KEY, secret_hash TEXT, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, auth_method TEXT NOT NULL,
    created_at TEXT NOT NULL, created_from TEXT, last_used_at TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${T.grants} (
    id INTEGER PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT, redirect_host TEXT, subject TEXT NOT NULL,
    scope TEXT NOT NULL, resource TEXT NOT NULL, label TEXT, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${T.tokens} (
    hash TEXT PRIMARY KEY, kind TEXT NOT NULL, grant_id INTEGER, client_id TEXT NOT NULL, expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL, used_at TEXT, data TEXT)`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${T.tokens}_grant ON ${T.tokens}(grant_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${T.grants}_subject ON ${T.grants}(subject)`);
  const q = (sql) => db.prepare(sql);
  const st = {
    clientById: q(`SELECT * FROM ${T.clients} WHERE id = ?`),
    clientInsert: q(`INSERT INTO ${T.clients} (id, secret_hash, name, redirect_uris, auth_method, created_at, created_from) VALUES (?, ?, ?, ?, ?, ?, ?)`),
    clientTouch: q(`UPDATE ${T.clients} SET last_used_at = ? WHERE id = ?`),
    clientCount: q(`SELECT COUNT(*) AS n FROM ${T.clients}`),
    clientsUnused: q(`DELETE FROM ${T.clients} WHERE created_at < ? AND id NOT IN (SELECT client_id FROM ${T.grants})
      AND id NOT IN (SELECT client_id FROM ${T.tokens} WHERE kind = 'code')`),
    grantInsert: q(`INSERT INTO ${T.grants} (client_id, client_name, redirect_host, subject, scope, resource, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    grantById: q(`SELECT * FROM ${T.grants} WHERE id = ?`),
    grantTouch: q(`UPDATE ${T.grants} SET last_used_at = ? WHERE id = ?`),
    grantRevoke: q(`UPDATE ${T.grants} SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`),
    grantTokensDelete: q(`DELETE FROM ${T.tokens} WHERE grant_id = ?`),
    tokenInsert: q(`INSERT INTO ${T.tokens} (hash, kind, grant_id, client_id, expires_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)`),
    tokenByHash: q(`SELECT * FROM ${T.tokens} WHERE hash = ? AND kind = ?`),
    tokenUse: q(`UPDATE ${T.tokens} SET used_at = ? WHERE hash = ? AND used_at IS NULL`),
    tokenSetGrant: q(`UPDATE ${T.tokens} SET grant_id = ? WHERE hash = ?`),
    codesOpen: q(`SELECT hash, data FROM ${T.tokens} WHERE kind = 'code' AND grant_id IS NULL`),
    tokenDelete: q(`DELETE FROM ${T.tokens} WHERE hash = ?`),
    tokensExpired: q(`DELETE FROM ${T.tokens} WHERE expires_at <= ?`),
  };

  // --- clients -------------------------------------------------------------------------------------------------

  const metadataCache = new Map();   // url -> { client, until }
  // '*' is any public name: a client id must not make the app call its own network
  const metadataAllowed = (u) => (clientMetadataHosts === '*' && !isPrivateHostName(u.hostname.replace(/\.$/, ''))) || (Array.isArray(clientMetadataHosts) && clientMetadataHosts.map((h) => String(h).toLowerCase()).includes(u.hostname));

  const metadataId = (id) => {
    if (typeof id !== 'string' || !id.startsWith('https://') || id.length > 500) return false;
    try { return metadataAllowed(new URL(id)); } catch { return false; }
  };

  /** A client id that is the URL of its metadata document (CIMD): fetched (no redirects, 64 KB, 5 s) and cached.
   * When its host doesn't answer, the copy from before is used. */
  async function metadataClient(id) {
    let u;
    try { u = new URL(id); } catch { return null; }
    if (u.protocol !== 'https:' || u.pathname === '/' || u.hash || !metadataAllowed(u)) return null;
    const hit = metadataCache.get(id);
    if (hit && hit.until > now()) return hit.client;
    let doc, maxAge = 3600;
    try {
      const r = await fetchImpl(id, { redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (r.status >= 500) return hit?.client || null;
      if (!r.ok) return null;
      const text = await textUpTo(r, 64 << 10);
      if (text === null) return null;
      doc = JSON.parse(text);
      const m = /max-age=(\d+)/i.exec(r.headers.get('cache-control') || '');
      if (m) maxAge = Math.min(86400, Math.max(300, Number(m[1])));
    } catch { return hit?.client || null; }
    if (!doc || doc.client_id !== id || !Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length) return null;
    if (doc.redirect_uris.some((x) => redirectProblem(x))) return null;
    const method = doc.token_endpoint_auth_method || 'none';
    if (method !== 'none') return null;                  // only public metadata clients: no key-signed JWTs here
    const client = { id, name: String(doc.client_name || u.hostname).slice(0, 100), redirectUris: doc.redirect_uris.map(String), authMethod: 'none', kind: 'metadata', host: u.hostname };
    if (metadataCache.size > 200) metadataCache.clear();
    metadataCache.set(id, { client, until: now() + maxAge * 1000 });
    return client;
  }

  const rowClient = (r) => r && ({ id: r.id, name: r.name, redirectUris: JSON.parse(r.redirect_uris), authMethod: r.auth_method, kind: 'registered', host: null, secretHash: r.secret_hash });

  async function clientFor(id) {
    if (typeof id !== 'string' || !id || id.length > 500) return null;
    if (id.startsWith('https://')) return metadataClient(id);
    return rowClient(st.clientById.get(id));
  }

  const registrations = new Map();   // address -> [times]
  async function register(req, res, body) {
    if (!registration) throw new OAuthError('invalid_request', 'Clients are not registered here.', 404);
    const from = limitKey(req, { trustProxy });
    const recentOf = () => {
      const recent = (registrations.get(from) || []).filter((t) => now() - t < 3600e3);
      if (recent.length >= registrationsPerHour) throw new OAuthError('invalid_request', 'Too many clients registered from here; try again later.', 429);
      return recent;
    };
    recentOf();                                          // over the limit already: the body isn't read
    const m = await readParams(req, body);
    const recent = recentOf();                           // again: others from here may have registered meanwhile
    const uris = m.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10) throw new OAuthError('invalid_redirect_uri', 'Give redirect_uris: 1 to 10 addresses.');
    for (const x of uris) { const p = redirectProblem(x); if (p) throw new OAuthError('invalid_redirect_uri', `The redirect URI ${String(x).slice(0, 200)} ${p}.`); }
    const method = m.token_endpoint_auth_method ?? 'client_secret_basic';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) throw new OAuthError('invalid_client_metadata', 'token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.');
    const grants = m.grant_types ?? ['authorization_code', 'refresh_token'];
    if (!Array.isArray(grants) || grants.some((g) => !['authorization_code', 'refresh_token'].includes(g))) throw new OAuthError('invalid_client_metadata', 'grant_types can be authorization_code and refresh_token.');
    const types = m.response_types ?? ['code'];
    if (!Array.isArray(types) || types.some((t) => t !== 'code')) throw new OAuthError('invalid_client_metadata', 'response_types can only be code.');
    const name = String(m.client_name ?? '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Unnamed client';

    if (Number(st.clientCount.get().n) >= maxClients) st.clientsUnused.run(iso(now() - 3600e3));   // those no one ever allowed
    if (Number(st.clientCount.get().n) >= maxClients) throw new OAuthError('invalid_request', 'Too many clients are registered.', 429);
    recent.push(now());
    registrations.set(from, recent);
    if (registrations.size > 10000) registrations.clear();

    const id = P.client + rand(16);
    const secret = method === 'none' ? null : P.secret + rand();
    const at = now();
    st.clientInsert.run(id, secret ? sha(secret) : null, name, JSON.stringify(uris.map(String)), method, iso(at), from || null);
    const out = {
      client_id: id, client_id_issued_at: Math.floor(at / 1000), client_name: name, redirect_uris: uris.map(String),
      token_endpoint_auth_method: method, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    };
    if (secret) Object.assign(out, { client_secret: secret, client_secret_expires_at: 0 });
    return send(res, 201, out);
  }

  /** The client a token or revocation request authenticates as: Basic, client_secret in the body, or none (PKCE). */
  async function authenticate(req, m) {
    let id = m.client_id, secret = m.client_secret, basic = false;
    const h = /^Basic\s+(\S+)$/i.exec(String(req.headers?.authorization || ''));
    if (h) {
      const raw = Buffer.from(h[1], 'base64').toString('utf8');
      const i = raw.indexOf(':');
      if (i < 0) throw new OAuthError('invalid_client', 'Bad Basic credentials.', 401);
      try { id = decodeURIComponent(raw.slice(0, i).replace(/\+/g, ' ')); secret = decodeURIComponent(raw.slice(i + 1).replace(/\+/g, ' ')); } catch { throw new OAuthError('invalid_client', 'Bad Basic credentials.', 401); }
      basic = true;
    }
    // a metadata client is public, and its codes and tokens are tied to its id: its document, read when it asked to
    // sign in, isn't needed again, so a refresh works while the client's site is down
    const client = metadataId(id) ? { id, authMethod: 'none', kind: 'metadata' } : await clientFor(id);
    const fail = () => Object.assign(new OAuthError('invalid_client', 'Unknown client, or a wrong secret.', 401), { basic });
    if (!client) throw fail();
    if (client.authMethod !== 'none' && !(secret && sameHash(sha(secret), client.secretHash))) throw fail();
    return client;
  }

  // --- authorization -------------------------------------------------------------------------------------------

  // A waiting request is kept in its own id, signed (the key is made at start, so a restart ends the waiting ones):
  // anyone can start a sign-in, and nothing they start takes room here or keeps others out. Only the ones answered
  // are remembered, until they would have expired, so each is answered once.
  const KEY = crypto.randomBytes(32);
  const answered = new Map();   // signature -> until
  const macOf = (body) => crypto.createHmac('sha256', KEY).update(body).digest('base64url');
  const seal = (p) => {
    const body = Buffer.from(JSON.stringify({ ...p, nonce: rand(9) })).toString('base64url');
    return `${body}.${macOf(body)}`;
  };
  const opened = (id) => {
    const [body, mac, more] = String(id).split('.');
    if (!mac || more !== undefined || !sameHash(mac, macOf(body)) || answered.has(mac)) return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p.until > now() ? { ...p, id: String(id), mac } : null;
  };

  function errorRedirect(redirectUri, state, error, description) {
    const u = new URL(redirectUri);
    u.searchParams.set('error', error);
    if (description) u.searchParams.set('error_description', description);
    if (state != null) u.searchParams.set('state', state);
    u.searchParams.set('iss', ISSUER);
    return u.href;
  }

  const view = (p) => p && ({
    id: p.id, scopes: p.scopes.map((name) => ({ name, description: scopes[name] })), resource: p.resource,
    client: { id: p.client.id, name: p.client.name, kind: p.client.kind, host: p.client.host, redirectUri: p.redirectUri,
      redirectHost: new URL(p.redirectUri).host, loopback: LOOPBACK.has(new URL(p.redirectUri).hostname) },
    expiresAt: iso(p.until),
  });

  async function authorize(req, res, url) {
    const g = (k) => url.searchParams.get(k);
    const client = await clientFor(g('client_id'));
    if (!client) return page(res, 400, 'This sign-in link is for an app this site doesn\'t know.');
    let redirectUri = g('redirect_uri');
    if (!redirectUri) {
      if (client.redirectUris.length !== 1) return page(res, 400, 'This sign-in link has no address to go back to.');
      redirectUri = client.redirectUris[0];
    } else if (!client.redirectUris.some((r) => redirectMatches(redirectUri, r))) {
      return page(res, 400, 'This sign-in link goes back to an address the app never registered.');
    }
    const state = g('state');
    const back = (error, description) => redirect(res, errorRedirect(redirectUri, state, error, description));
    if (g('response_type') !== 'code') return back('unsupported_response_type', 'Only response_type=code.');
    const challenge = g('code_challenge');
    if (!challenge || !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge)) return back('invalid_request', 'PKCE is required: code_challenge with S256.');
    if (g('code_challenge_method') !== 'S256') return back('invalid_request', 'code_challenge_method must be S256.');
    let resource = RESOURCE;
    if (g('resource')) {
      try { resource = canonicalResource(g('resource')); } catch { return back('invalid_target', 'The resource is not a URL.'); }
      if (resource !== RESOURCE) return back('invalid_target', `This server gives tokens for ${RESOURCE} only.`);
    }
    // names we don't know are left out; when there is nothing else, the client wants something we don't have
    const named = String(g('scope') || '').split(/\s+/).filter(Boolean), asked = named.filter((s) => SCOPES.includes(s));
    if (named.length && !asked.length) return back('invalid_scope', `The scopes here are ${SCOPES.join(', ')}.`);
    const p = {
      client: { id: client.id, name: client.name, kind: client.kind, host: client.host }, redirectUri, state, challenge, resource,
      scopes: asked.length ? [...new Set(asked)] : SCOPES, until: now() + requestMinutes * 60e3,
    };
    return onAuthorize(req, res, view({ ...p, id: seal(p) }));
  }

  const take = (id) => {
    const p = opened(id);
    if (!p) throw Object.assign(new Error('This sign-in has expired: start it again from the app.'), { status: 400, code: 'request_expired' });
    for (const [k, until] of answered) if (until <= now()) answered.delete(k);
    answered.set(p.mac, p.until);
    return p;
  };

  /** A waiting request, as onAuthorize got it, or null (unknown or expired). */
  const request = (id) => view(opened(id));

  /**
   * The person allowed the client: { redirect }, where the browser goes next (with the code). subject is who they
   * are in the app (a token's subject later); scopes can narrow the ones asked for (a list, or one string with spaces
   * between, as a form sends one ticked box; left out: all of them); label is shown in grants().
   */
  function approve(id, { subject, scopes: granted, label = null } = {}) {
    if (!subject || typeof subject !== 'string') throw new Error('approve() needs the subject: who allowed it.');
    const p = take(id);
    const allowed = granted == null ? null : (Array.isArray(granted) ? granted : String(granted).split(/\s+/));   // whole names
    const sc = allowed ? p.scopes.filter((s) => allowed.includes(s)) : p.scopes;
    if (!sc.length) return { redirect: errorRedirect(p.redirectUri, p.state, 'invalid_scope', 'No scope was allowed.') };
    const code = P.code + rand();
    st.tokenInsert.run(sha(code), 'code', null, p.client.id, iso(now() + codeMinutes * 60e3), iso(), JSON.stringify({
      subject, scope: sc.join(' '), resource: p.resource, redirectUri: p.redirectUri, challenge: p.challenge, label,
      clientName: p.client.name, redirectHost: new URL(p.redirectUri).host,
    }));
    const u = new URL(p.redirectUri);
    u.searchParams.set('code', code);
    if (p.state != null) u.searchParams.set('state', p.state);
    u.searchParams.set('iss', ISSUER);
    return { redirect: u.href };
  }

  /** The person said no: { redirect } back to the client with access_denied. */
  function deny(id) {
    const p = take(id);
    return { redirect: errorRedirect(p.redirectUri, p.state, 'access_denied', 'The request was declined.') };
  }

  // --- tokens --------------------------------------------------------------------------------------------------

  /** When a grant ends however often it is refreshed (grantDays), in ms. */
  const grantEnds = (grant) => (grantDays === null ? Infinity : Date.parse(grant.created_at) + grantDays * 864e5);

  let pruned = 0;
  function issuePair(grant) {
    if (now() - pruned > 10 * 60e3) { pruned = now(); st.tokensExpired.run(iso()); }
    const access = P.at + rand(), refresh = P.rt + rand();
    const accessMs = Math.min(accessMinutes * 60e3, grantEnds(grant) - now());
    st.tokenInsert.run(sha(access), 'access', grant.id, grant.client_id, iso(now() + accessMs), iso(), null);
    st.tokenInsert.run(sha(refresh), 'refresh', grant.id, grant.client_id, iso(now() + refreshDays * 864e5), iso(), null);
    st.grantTouch.run(iso(), grant.id);
    st.clientTouch.run(iso(), grant.client_id);
    return { access_token: access, token_type: 'Bearer', expires_in: Math.floor(accessMs / 1000), refresh_token: refresh, scope: grant.scope };
  }

  function endGrant(id) {
    if (id == null) return;
    st.grantRevoke.run(iso(), id);
    st.grantTokensDelete.run(id);
  }

  const live = (row) => row && row.expires_at > iso();

  async function token(req, res, body) {
    const m = await readParams(req, body);
    const client = await authenticate(req, m);
    const checkResource = (want) => {
      if (!m.resource) return;
      let r;
      try { r = canonicalResource(m.resource); } catch { throw new OAuthError('invalid_target', 'The resource is not a URL.'); }
      if (r !== want) throw new OAuthError('invalid_target', `These tokens are for ${want}.`);
    };

    if (m.grant_type === 'authorization_code') {
      const row = typeof m.code === 'string' ? st.tokenByHash.get(sha(m.code), 'code') : null;
      if (!live(row) || row.client_id !== client.id) throw new OAuthError('invalid_grant', 'The code is unknown, expired or for another client.');
      if (row.used_at) { endGrant(row.grant_id); throw new OAuthError('invalid_grant', 'The code was used already; the tokens it gave are revoked.'); }
      const d = JSON.parse(row.data);
      if (m.redirect_uri && m.redirect_uri !== d.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri is not the one the code was given to.');
      const v = String(m.code_verifier || '');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(v) || crypto.createHash('sha256').update(v).digest('base64url') !== d.challenge) throw new OAuthError('invalid_grant', 'The code_verifier does not match the code_challenge.');
      checkResource(d.resource);
      if (!Number(st.tokenUse.run(iso(), row.hash).changes)) throw new OAuthError('invalid_grant', 'The code was used already.');
      const grantId = Number(st.grantInsert.run(client.id, d.clientName, d.redirectHost, d.subject, d.scope, d.resource, d.label, iso(), null).lastInsertRowid);
      st.tokenSetGrant.run(grantId, row.hash);
      return send(res, 200, issuePair(st.grantById.get(grantId)), { Pragma: 'no-cache' });
    }

    if (m.grant_type === 'refresh_token') {
      const row = typeof m.refresh_token === 'string' ? st.tokenByHash.get(sha(m.refresh_token), 'refresh') : null;
      const grant = row && st.grantById.get(row.grant_id);
      if (!live(row) || !grant || grant.revoked_at || row.client_id !== client.id) throw new OAuthError('invalid_grant', 'The refresh token is unknown, expired or revoked.');
      if (grantEnds(grant) <= now()) { endGrant(grant.id); throw new OAuthError('invalid_grant', 'This access has reached its longest age: sign in again.'); }
      if (m.scope) {
        const have = grant.scope.split(' ');
        if (String(m.scope).split(/\s+/).some((s) => s && !have.includes(s))) throw new OAuthError('invalid_scope', 'A refresh can\'t add scopes.');
      }
      checkResource(grant.resource);
      if (row.used_at || !Number(st.tokenUse.run(iso(), row.hash).changes)) {
        // used before: a client retrying a refresh it sent at the same moment gets a new pair; anyone later is a
        // thief or a replay, and the grant ends
        const usedAt = Date.parse(st.tokenByHash.get(row.hash, 'refresh')?.used_at || 0);
        if (now() - usedAt > refreshLeewaySeconds * 1000) { endGrant(grant.id); throw new OAuthError('invalid_grant', 'The refresh token was used already; the grant is revoked.'); }
      }
      return send(res, 200, issuePair(grant), { Pragma: 'no-cache' });
    }
    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
  }

  async function revocation(req, res, body) {
    const m = await readParams(req, body);
    const client = await authenticate(req, m);
    const t = String(m.token || '');
    for (const kind of ['refresh', 'access']) {
      const row = st.tokenByHash.get(sha(t), kind);
      if (!row || row.client_id !== client.id) continue;
      if (kind === 'refresh') endGrant(row.grant_id); else st.tokenDelete.run(row.hash);
    }
    return send(res, 200, {});
  }

  // --- the resource's side -------------------------------------------------------------------------------------

  /**
   * Who a request's Bearer token is for, or null: { grantId, subject, scopes, client: { id, name }, label,
   * expiresAt }. With scope, the token must have it (one that is undefined, none has). Tokens in the query string are
   * never read.
   */
  function verify(req, options = {}) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers?.authorization || ''));
    if (!m || !m[1].startsWith(P.at) || m[1].length > 200) return null;
    const row = st.tokenByHash.get(sha(m[1]), 'access');
    if (!live(row)) return null;
    const grant = st.grantById.get(row.grant_id);
    if (!grant || grant.revoked_at || grant.resource !== RESOURCE) return null;
    const sc = grant.scope.split(' ');
    if ('scope' in options && !sc.includes(options.scope)) return null;
    if (!grant.last_used_at || now() - Date.parse(grant.last_used_at) > 60e3) st.grantTouch.run(iso(), grant.id);
    return { grantId: grant.id, subject: grant.subject, scopes: sc, client: { id: grant.client_id, name: grant.client_name }, label: grant.label, expiresAt: row.expires_at };
  }

  const quote = (s) => String(s).replace(/["\\]/g, '');
  /** The 401 that makes a client sign in: WWW-Authenticate with where the metadata is, and the scopes. */
  function challenge(res, { error, description, scope = SCOPES.join(' ') } = {}) {
    const hadToken = error !== undefined;
    const parts = [`resource_metadata="${PRM_URL}"`, `scope="${quote(scope)}"`];
    if (hadToken) parts.push(`error="${quote(error || 'invalid_token')}"`, `error_description="${quote(description || 'The token is missing, expired or revoked.')}"`);
    return send(res, 401, { error: hadToken ? error || 'invalid_token' : 'unauthorized', error_description: description || 'Sign in to use this.' }, { 'WWW-Authenticate': `Bearer ${parts.join(', ')}` });
  }
  /** A 403 for a token without the scope a request needs; scope lists all it needs. */
  function insufficientScope(res, scope) {
    return send(res, 403, { error: 'insufficient_scope' }, { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${quote(scope)}", resource_metadata="${PRM_URL}"` });
  }
  /** challenge() with error=invalid_token when the request sent a token, as a client then knows to refresh. */
  const unauthorized = (req, res) => challenge(res, /^Bearer\s/i.test(String(req.headers?.authorization || '')) ? { error: 'invalid_token' } : {});

  // --- grants --------------------------------------------------------------------------------------------------

  const grantView = (g) => g && ({
    id: g.id, clientId: g.client_id, clientName: g.client_name, redirectHost: g.redirect_host, subject: g.subject,
    scopes: g.scope.split(' '), label: g.label, createdAt: g.created_at, lastUsedAt: g.last_used_at, revokedAt: g.revoked_at,
    active: !g.revoked_at,
  });
  /** Grants newest first, one subject's if given; revoked ones only with includeRevoked. */
  function grants({ subject, includeRevoked = false } = {}) {
    const where = [], args = [];
    if (subject !== undefined) { where.push('subject = ?'); args.push(String(subject)); }
    if (!includeRevoked) where.push('revoked_at IS NULL');
    return db.prepare(`SELECT * FROM ${T.grants}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`).all(...args).map(grantView);
  }
  /** Ends a grant: its tokens stop working at once. It stays listed with includeRevoked. */
  function revokeGrant(id) {
    const g = st.grantById.get(Number(id));
    if (!g) throw Object.assign(new Error('No such grant.'), { status: 404, code: 'no_grant' });
    endGrant(g.id);
    return grantView(st.grantById.get(g.id));
  }
  /**
   * Ends every grant of a subject (a user turned off, a new password), and any code they allowed that no client has
   * exchanged yet. How many grants ended.
   */
  function revokeAll(subject) {
    const list = grants({ subject });
    for (const g of list) endGrant(g.id);
    for (const c of st.codesOpen.all()) if (JSON.parse(c.data).subject === String(subject)) st.tokenDelete.run(c.hash);
    return list.length;
  }

  // --- HTTP ----------------------------------------------------------------------------------------------------

  const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...headers });
    res.end(JSON.stringify(body));
    return true;
  }
  function redirect(res, to) {
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  function page(res, status, text) {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign-in</title><p style="font:16px system-ui;margin:3em auto;max-width:30em">${esc(text)}</p>`);
    return true;
  }

  const resourceMetadata = () => ({
    resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: SCOPES, bearer_methods_supported: ['header'],
    ...(resourceName ? { resource_name: resourceName } : {}),
  });
  const serverMetadata = () => ({
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
    token_endpoint: `${ISSUER}/oauth/token`,
    ...(registration ? { registration_endpoint: `${ISSUER}/oauth/register` } : {}),
    revocation_endpoint: `${ISSUER}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: SCOPES,
    client_id_metadata_document_supported: clientMetadataHosts === '*' || (Array.isArray(clientMetadataHosts) && clientMetadataHosts.length > 0),
    authorization_response_iss_parameter_supported: true,
  });

  /**
   * Answers the requests that are this module's (the metadata, /oauth/authorize, /oauth/token, /oauth/register,
   * /oauth/revoke) and resolves true; false for any other, which the app handles. body: the request's, when a
   * framework has read it already (Fastify's request.body).
   */
  async function handle(req, res, { body } = {}) {
    let url;
    // "//" is a path here, not the start of a host; what can't be read isn't ours
    try { const raw = req.url || '/'; url = new URL(raw.startsWith('/') ? ISSUER + raw : raw, ISSUER); } catch { return false; }
    const path = url.pathname;
    const ours = path === PRM_PATH || path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-authorization-server' || path.startsWith('/oauth/');
    if (!ours) return false;
    if (path === '/oauth/authorize' && req.method === 'POST') return false;   // the app's consent form
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return true; }
      if (path === PRM_PATH || path === '/.well-known/oauth-protected-resource') return send(res, 200, resourceMetadata(), { 'Cache-Control': 'public, max-age=300' });
      if (path === '/.well-known/oauth-authorization-server') return send(res, 200, serverMetadata(), { 'Cache-Control': 'public, max-age=300' });
      if (path === '/oauth/authorize' && req.method === 'GET') { await authorize(req, res, url); return true; }
      if (req.method !== 'POST') {
        if (['/oauth/token', '/oauth/register', '/oauth/revoke'].includes(path)) return send(res, 405, { error: 'invalid_request', error_description: 'Use POST.' }, { Allow: 'POST' });
        return false;
      }
      if (path === '/oauth/token') return await token(req, res, body);
      if (path === '/oauth/register') return await register(req, res, body);
      if (path === '/oauth/revoke') return await revocation(req, res, body);
      return false;
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      return send(res, e.status, { error: e.error, error_description: e.message }, e.basic ? { 'WWW-Authenticate': 'Basic realm="oauth"' } : {});
    }
  }

  return {
    issuer: ISSUER, resource: RESOURCE, scopes: SCOPES, resourceMetadataUrl: PRM_URL,
    handle, request, approve, deny, verify, challenge, unauthorized, insufficientScope, grants, revokeGrant, revokeAll,
    metadata: { resource: resourceMetadata, server: serverMetadata },
  };
}
