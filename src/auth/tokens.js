// Tokens a program or a link carries instead of a person signing in: API tokens, share links, live feeds,
// enrollment tokens. Each is random (32 bytes), shown once when it is made, and kept as its SHA-256 only: a
// token is long and random, so a fast hash is enough, and checking it costs nothing on every request.
//
//   const tokens = createTokens(db, { kinds: {
//     api:   { prefix: 'app_api_', scopes: ['read', 'annotate'] },   // a scope is required for these
//     share: { prefix: 'app_share_' },
//     enroll: { prefix: 'app_enr_', hours: 24, maxUses: 1 },       // defaults for tokens of this kind
//   } })
//   const { token, info } = tokens.create({ kind: 'api', name: 'Deploy script', scope: 'annotate' }, actor)
//   tokens.fromRequest(req, { kind: 'api', scope: 'annotate' })   // Authorization: Bearer app_api_…: info or null
//   tokens.find(token, { kind: 'share' })                         // info or null
//   tokens.consume(token, { kind: 'enroll' })                     // one use of it, or null when none is left
//   tokens.revoke(id)
//
// A token has a kind, a name, a scope, a subject (what it is for, as text: a site's id, say), when it expires,
// how many uses it has, and when it was last used. The table (default "tokens") is created if missing; an
// app's own columns are left alone and come back in info.row. The hash of a token made elsewhere is the same
// SHA-256 hex, so tokens an app made before carry over by copying the hash.
import crypto from 'node:crypto';

const httpError = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const nowIso = () => new Date().toISOString();
const sha = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const COLUMNS = {
  kind: 'TEXT', name: 'TEXT', scope: 'TEXT', subject: 'TEXT', token_hash: 'TEXT', created_at: 'TEXT', created_by: 'TEXT',
  expires_at: 'TEXT', max_uses: 'INTEGER', use_count: 'INTEGER NOT NULL DEFAULT 0', last_used_at: 'TEXT', revoked_at: 'TEXT',
};

export function createTokens(db, { kinds, table = 'tokens', touchEveryMs = 60e3, now = Date.now } = {}) {
  if (!/^[A-Za-z_]\w*$/.test(table)) throw new Error(`Not a table name: ${table}`);
  if (!kinds || !Object.keys(kinds).length) throw new Error('Give at least one kind of token: kinds: { api: { prefix: "app_" } }.');
  for (const [k, v] of Object.entries(kinds)) {
    if (!/^[A-Za-z][\w-]*$/.test(k)) throw new Error(`Not a kind of token: ${k}`);
    if (!/^[A-Za-z][\w-]*$/.test(v?.prefix || '')) throw new Error(`The ${k} tokens need a prefix of letters, digits, "_" and "-", like "app_".`);
  }
  const prefixes = Object.values(kinds).map((v) => v.prefix);
  for (const p of prefixes) {
    if (prefixes.some((q) => q !== p && q.startsWith(p))) throw new Error(`The prefix "${p}" is the start of another one: a token must show its kind.`);
  }

  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, scope TEXT, subject TEXT, token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL, created_by TEXT, expires_at TEXT, max_uses INTEGER, use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT, revoked_at TEXT)`);
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [col, type] of Object.entries(COLUMNS)) if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_hash ON ${table}(token_hash)`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${table}_kind ON ${table}(kind, subject)`);

  const q = (sql) => db.prepare(sql);
  const live = `revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR use_count < max_uses)`;
  const st = {
    insert: q(`INSERT INTO ${table} (kind, name, scope, subject, token_hash, created_at, created_by, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    byId: q(`SELECT * FROM ${table} WHERE id = ?`),
    byHash: q(`SELECT * FROM ${table} WHERE token_hash = ? AND kind = ? AND ${live}`),
    touch: q(`UPDATE ${table} SET last_used_at = ? WHERE id = ?`),
    consume: q(`UPDATE ${table} SET use_count = use_count + 1, last_used_at = ? WHERE token_hash = ? AND kind = ? AND ${live}`),
    revoke: q(`UPDATE ${table} SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`),
  };
  const iso = () => new Date(now()).toISOString();

  /** What may be shown of a token: never its hash. row has the app's own columns too. */
  function view(t) {
    if (!t) return null;
    const { token_hash: _h, ...row } = t;
    const expired = Boolean(t.expires_at && t.expires_at <= iso());
    const usedUp = t.max_uses != null && Number(t.use_count) >= Number(t.max_uses);
    return {
      id: t.id, kind: t.kind, name: t.name, scope: t.scope ?? null, subject: t.subject ?? null,
      createdAt: t.created_at, createdBy: t.created_by ?? null, expiresAt: t.expires_at ?? null,
      maxUses: t.max_uses ?? null, useCount: Number(t.use_count) || 0, lastUsedAt: t.last_used_at ?? null,
      revokedAt: t.revoked_at ?? null, active: !t.revoked_at && !expired && !usedUp, row,
    };
  }
  const kindOf = (kind) => {
    if (!Object.hasOwn(kinds, kind)) throw httpError(400, 'bad_kind', `The kind must be ${Object.keys(kinds).join(', ')}.`, { kinds: Object.keys(kinds) });
    return kinds[kind];
  };

  /**
   * A new token: { token, info }. Show the token once; only its hash is kept. A kind with scopes needs one of
   * them. hours and maxUses default to the kind's (none: it lasts until revoked, and can be used any number of times).
   */
  function create({ kind, name, scope = null, subject = null, hours, maxUses } = {}, by = null) {
    const k = kindOf(kind);
    const n = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!n) throw httpError(400, 'name_missing', 'Give the token a name, to know it by later.');
    if (n.length > 80) throw httpError(400, 'name_too_long', 'A name can be at most 80 characters.', { max: 80 });
    if (k.scopes?.length ? !k.scopes.includes(scope) : scope != null) {
      throw httpError(400, 'bad_scope', k.scopes?.length ? `The scope must be ${k.scopes.join(', ')}.` : `A ${kind} token has no scope.`, { scopes: k.scopes || [] });
    }
    const h = hours === undefined ? k.hours ?? null : hours;
    if (h != null && !(Number(h) > 0)) throw httpError(400, 'bad_hours', 'A token lasts a number of hours above 0, or until it is revoked.');
    const m = maxUses === undefined ? k.maxUses ?? null : maxUses;
    if (m != null && !(Number.isInteger(m) && m >= 1)) throw httpError(400, 'bad_max_uses', 'A token has a whole number of uses, 1 or more, or no limit.');
    const token = `${k.prefix}${crypto.randomBytes(32).toString('base64url')}`;
    const at = iso();
    const expires = h == null ? null : new Date(now() + Number(h) * 36e5).toISOString();
    const id = Number(st.insert.run(kind, n, scope, subject == null ? null : String(subject), sha(token), at, by, expires, m).lastInsertRowid);
    return { token, info: view(st.byId.get(id)) };
  }

  // a scope that was given but is undefined (a typo in the app) fits no token, rather than every one
  const fits = (t, options) => !('scope' in options) || t.scope === options.scope;
  const shaped = (token, kind) => typeof token === 'string' && token.startsWith(kindOf(kind).prefix) && token.length < 200;

  /**
   * The token's info, or null: unknown, of another kind or scope, revoked, expired or used up. Stamps when it
   * was last used (at most every touchEveryMs, a minute). A scope given must be the token's: one that is undefined is
   * no token's. Leave it out for any scope.
   */
  function find(token, options = {}) {
    const { kind } = options;
    if (!shaped(token, kind)) return null;
    const t = st.byHash.get(sha(token), kind, iso());
    if (!t || !fits(t, options)) return null;
    if (!t.last_used_at || now() - Date.parse(t.last_used_at) > touchEveryMs) { t.last_used_at = iso(); st.touch.run(t.last_used_at, t.id); }
    return view(t);
  }

  /** One use of a token with uses left (an enrollment token, say), or null. Two requests can't use the last one twice. */
  function consume(token, options = {}) {
    const { kind } = options;
    if (!shaped(token, kind)) return null;
    const h = sha(token), at = iso();
    const t = st.byHash.get(h, kind, at);
    if (!t || !fits(t, options)) return null;
    if (!Number(st.consume.run(at, h, kind, at).changes)) return null;
    return view(st.byId.get(t.id));
  }

  /** The token in an "Authorization: Bearer <token>" header, as find() gives it. */
  function fromRequest(req, options) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers?.authorization || ''));
    return m ? find(m[1], options) : null;
  }

  /** Tokens newest first, of one kind (and subject) if given; revoked ones only with includeRevoked. */
  function list({ kind, subject, includeRevoked = false } = {}) {
    if (kind !== undefined) kindOf(kind);
    const where = [], args = [];
    if (kind !== undefined) { where.push('kind = ?'); args.push(kind); }
    if (subject !== undefined) { where.push('subject IS ?'); args.push(subject == null ? null : String(subject)); }
    if (!includeRevoked) where.push('revoked_at IS NULL');
    return db.prepare(`SELECT * FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`).all(...args).map(view);
  }

  const get = (id) => view(st.byId.get(Number(id)));

  /** Stops a token working. It stays in the table (includeRevoked lists it), so a log can still name it. */
  function revoke(id) {
    const t = st.byId.get(Number(id));
    if (!t) throw httpError(404, 'no_token', 'No such token.');
    st.revoke.run(iso(), t.id);
    return view(st.byId.get(t.id));
  }

  return { kinds, create, find, consume, fromRequest, list, get, revoke, hashOf: sha };
}
