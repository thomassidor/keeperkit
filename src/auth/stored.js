// Sessions kept on the server, one per browser: the cookie holds a random token, and the server keeps its
// SHA-256 with what the session is (the subject, the user's session version), a CSRF token, and when it ends.
// Signing out ends that browser's session only, and a session can be ended from the server (a "sessions"
// page, a new password). In SQLite they last through a restart; in memory (no db) a restart ends them all.
//
//   const sessions = createStoredSessions({ db, cookieName: 'app_session', days: 30, onEnd: (s) => closeStreams(s.id) })
//   res.setHeader('Set-Cookie', sessions.issue(req, { subject: 'u3', version: 1 }))
//   sessions.read(req)            // { id, subject, version, csrf, expires, createdAt, lastSeenAt, userAgent } or null
//   sessions.csrfMatches(s, body._csrf)
//   res.setHeader('Set-Cookie', sessions.clear(req))   // signing out: ends this session
//   sessions.endAll('u3')         // every session of a subject
//
// The same issue/read/clear as createSessions, so createUsers({ sessions }) takes either.
import crypto from 'node:crypto';
import { cookie, isSecure, parseCookies } from '../http.js';

const SUBJECT = /^[\w-]{1,100}$/;
const TOKEN = /^[\w-]{43}$/;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function memoryStore() {
  const rows = new Map();
  return {
    put: (r) => rows.set(r.id, r),
    get: (id) => rows.get(id) || null,
    remove: (id) => rows.delete(id),
    bySubject: (subject) => [...rows.values()].filter((r) => r.subject === subject),
    expired: (at) => [...rows.values()].filter((r) => r.expires_at <= at),
    seen: (id, at) => { const r = rows.get(id); if (r) r.last_seen_at = at; },
    extend: (id, at) => { const r = rows.get(id); if (r) r.expires_at = at; },
  };
}

function sqliteStore(db, table) {
  if (!/^[A-Za-z_]\w*$/.test(table)) throw new Error(`Not a table name: ${table}`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    id TEXT PRIMARY KEY, subject TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, csrf TEXT NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen_at TEXT, user_agent TEXT)`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${table}_subject ON ${table}(subject)`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${table}_expires ON ${table}(expires_at)`);
  const q = (sql) => db.prepare(sql);
  const st = {
    put: q(`INSERT INTO ${table} (id, subject, version, csrf, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    get: q(`SELECT * FROM ${table} WHERE id = ?`),
    remove: q(`DELETE FROM ${table} WHERE id = ?`),
    bySubject: q(`SELECT * FROM ${table} WHERE subject = ? ORDER BY created_at DESC`),
    expired: q(`SELECT * FROM ${table} WHERE expires_at <= ?`),
    seen: q(`UPDATE ${table} SET last_seen_at = ? WHERE id = ?`),
    extend: q(`UPDATE ${table} SET expires_at = ? WHERE id = ?`),
  };
  return {
    put: (r) => st.put.run(r.id, r.subject, r.version, r.csrf, r.created_at, r.expires_at, r.last_seen_at, r.user_agent),
    get: (id) => st.get.get(id) || null,
    remove: (id) => st.remove.run(id),
    bySubject: (subject) => st.bySubject.all(subject),
    expired: (at) => st.expired.all(at),
    seen: (id, at) => st.seen.run(at, id),
    extend: (id, at) => st.extend.run(at, id),
  };
}

export function createStoredSessions({
  db = null, table = 'sessions', cookieName = 'session', days = 30, sameSite = 'Lax', trustProxy = true, secure,
  onEnd = null, now = Date.now,
} = {}) {
  const store = db ? sqliteStore(db, table) : memoryStore();
  const iso = (ms = now()) => new Date(ms).toISOString();
  const secureFor = (req) => (secure === undefined ? isSecure(req, { trustProxy }) : Boolean(secure));
  const set = (req, value, maxAge) => cookie(cookieName, value, { maxAge, sameSite, secure: secureFor(req) });

  /** What may be shown of a session: never its token's hash beyond the id (which is no token). */
  const view = (r) => r && ({
    id: r.id, subject: r.subject, version: Number(r.version) || 0, csrf: r.csrf, expires: Date.parse(r.expires_at),
    createdAt: r.created_at, expiresAt: r.expires_at, lastSeenAt: r.last_seen_at ?? null, userAgent: r.user_agent ?? null,
  });
  const ended = (r, why) => {
    store.remove(r.id);
    if (onEnd) { try { onEnd(view(r), why); } catch { /* the app's callback can't stop a sign-out */ } }
  };

  // expired sessions go when one is issued, at most every ten minutes
  let pruned = 0;
  function prune() {
    pruned = now();
    for (const r of store.expired(iso())) ended(r, 'expired');
  }

  /** { cookie, session } for a new session; `days` here overrides the default. */
  function start(req, { subject, version = 0, days: d = days }) {
    if (!SUBJECT.test(String(subject))) throw new Error('A session subject is letters, digits, "_" and "-" only.');
    if (now() - pruned > 10 * 60e3) prune();
    const token = crypto.randomBytes(32).toString('base64url');
    const r = {
      id: sha(token), subject: String(subject), version: Number(version) || 0, csrf: crypto.randomBytes(24).toString('base64url'),
      created_at: iso(), expires_at: iso(now() + d * 864e5), last_seen_at: iso(),
      user_agent: String(req.headers?.['user-agent'] || '').slice(0, 200) || null,
    };
    store.put(r);
    return { cookie: set(req, token, d * 86400), session: view(r) };
  }
  /** The Set-Cookie value for a new session. */
  const issue = (req, options) => start(req, options).cookie;

  const rowOf = (req) => {
    const token = parseCookies(req)[cookieName];
    if (!token || !TOKEN.test(token)) return null;
    const r = store.get(sha(token));
    if (!r) return null;
    if (r.expires_at <= iso()) { ended(r, 'expired'); return null; }
    return r;
  };

  /** The request's session, or null. Its last-seen time is written at most every ten minutes. */
  function read(req) {
    const r = rowOf(req);
    if (!r) return null;
    if (!r.last_seen_at || now() - Date.parse(r.last_seen_at) > 10 * 60e3) { r.last_seen_at = iso(); store.seen(r.id, r.last_seen_at); }
    return view(r);
  }

  /** Signing out: ends this browser's session, and gives the Set-Cookie value that removes the cookie. */
  function clear(req) {
    const r = rowOf(req);
    if (r) ended(r, 'signed-out');
    return set(req, '', 0);
  }

  /**
   * The same session for `days` more from now (the same cookie, a new Max-Age): the Set-Cookie value, or null when
   * the request has no session.
   */
  function renew(req, { days: d = days } = {}) {
    const token = parseCookies(req)[cookieName];
    const r = rowOf(req);
    if (!r) return null;
    store.extend(r.id, iso(now() + d * 864e5));
    return set(req, token, d * 86400);
  }

  /** Whether a form's or header's CSRF token is the session's (compared in constant time). */
  function csrfMatches(session, given) {
    if (!session?.csrf || typeof given !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(session.csrf);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** A subject's sessions, newest first (for a "where you're signed in" page), without their CSRF tokens. */
  const list = (subject) => store.bySubject(String(subject)).filter((r) => r.expires_at > iso()).map((r) => {
    const { csrf: _c, ...shown } = view(r);
    return shown;
  });
  /** End one session by its id (from list()). Whether there was one. */
  function end(id) {
    const r = store.get(String(id));
    if (r) ended(r, 'ended');
    return Boolean(r);
  }
  /** End every session of a subject, but the one with id `except` if given. How many ended. */
  function endAll(subject, { except = null } = {}) {
    const rs = store.bySubject(String(subject)).filter((r) => r.id !== except);
    for (const r of rs) ended(r, 'ended');
    return rs.length;
  }

  return { cookieName, stored: true, issue, start, read, clear, renew, csrfMatches, list, end, endAll, prune };
}
