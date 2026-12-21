// Passkeys for createUsers: a user adds passkeys while signed in, and signs in with one without a login name (they
// are discoverable: the browser offers the ones it has for the site). webauthn.js does the cryptography. A passkey
// signs in only a user who is still on, like a password; turning a user off or signOutEverywhere ends their
// sessions, and removing a passkey stops it signing in.
//
// Each user has one random user handle for all their passkeys (never their id or name, which the authenticator
// would keep). Challenges live in memory for 5 minutes and are used once; a restart only means trying again.

import crypto from 'node:crypto';
import * as webauthn from './webauthn.js';

const CHALLENGE_MS = 5 * 60e3;
const MAX_CHALLENGES = 1000;
const httpError = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

/** The site an origin is: { origin, rpId }. The origin is the site's own address, never a header taken as it is. */
function site(origin) {
  let u;
  try { u = new URL(String(origin)); } catch { throw new Error(`Not an origin: ${origin}`); }
  if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') throw new Error(`Passkeys need https: ${origin}`);
  return { origin: u.origin, rpId: u.hostname };
}

/**
 * The passkey half of createUsers. `hooks` are createUsers' own: user(id) gives the row of a user who may sign in
 * (or null), seen(row) gives their view after a sign-in.
 */
export function createPasskeyStore(db, { table = 'passkeys', usersTable = 'users', name = 'keeperkit', hooks, now = Date.now }) {
  if (!/^[A-Za-z_]\w*$/.test(table)) throw new Error(`Not a table name: ${table}`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES ${usersTable}(id), cred_id TEXT NOT NULL UNIQUE,
    public_key BLOB NOT NULL, alg INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, name TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER, user_handle TEXT)`);
  // a table from before (Tallykeeper's) gets the user handle
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  if (!have.has('user_handle')) db.exec(`ALTER TABLE ${table} ADD COLUMN user_handle TEXT`);

  const q = (sql) => db.prepare(sql);
  const st = {
    byCred: q(`SELECT * FROM ${table} WHERE cred_id = ?`),
    ofUser: q(`SELECT id, cred_id, name, created_at, last_used_at FROM ${table} WHERE user_id = ? ORDER BY created_at, id`),
    handle: q(`SELECT user_handle FROM ${table} WHERE user_id = ? AND user_handle IS NOT NULL LIMIT 1`),
    insert: q(`INSERT INTO ${table} (user_id, cred_id, public_key, alg, sign_count, name, created_at, user_handle) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    used: q(`UPDATE ${table} SET sign_count = ?, last_used_at = ? WHERE id = ?`),
    remove: q(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`),
    rename: q(`UPDATE ${table} SET name = ? WHERE id = ? AND user_id = ?`),
  };

  const open = new Map();   // challenge -> { kind, userId, handle, expires }
  function makeChallenge(kind, userId = null, handle = null) {
    const t = now();
    for (const [c, v] of open) if (v.expires <= t) open.delete(c);
    while (open.size >= MAX_CHALLENGES) open.delete(open.keys().next().value);
    const c = webauthn.challenge();
    open.set(c, { kind, userId, handle, expires: t + CHALLENGE_MS });
    return c;
  }
  // the challenge the browser signed, taken out if it is open and of the right kind
  function takeChallenge(clientDataJSON, kind) {
    let c;
    try { c = JSON.parse(webauthn.fromB64u(clientDataJSON).toString('utf8')).challenge; } catch { return null; }
    const v = typeof c === 'string' && open.get(c);
    if (!v) return null;
    open.delete(c);
    return v.kind === kind && v.expires > now() ? { challenge: c, userId: v.userId, handle: v.handle } : null;
  }
  const expired = () => httpError(400, 'passkey_expired', 'The passkey request expired. Try again.');

  const mustUser = (id) => {
    const u = hooks.user(id);
    if (!u) throw httpError(404, 'no_user', 'No such user.');
    return u;
  };
  const handleOf = (userId) => st.handle.get(userId)?.user_handle || webauthn.b64u(crypto.randomBytes(32));
  const shown = (p) => ({ id: p.id, name: p.name, createdAt: new Date(p.created_at).toISOString(), lastUsedAt: p.last_used_at ? new Date(p.last_used_at).toISOString() : null });
  const cleanName = (n) => String(n ?? '').trim().slice(0, 80) || 'Passkey';

  return {
    /** What navigator.credentials.create() needs, as JSON (binary as base64url), for a signed-in user to add one. */
    registrationOptions(userId, { origin }) {
      const u = mustUser(userId);
      const { rpId } = site(origin);
      const handle = handleOf(u.id);
      return {
        challenge: makeChallenge('create', u.id, handle),
        rp: { id: rpId, name },
        user: { id: handle, name: u.login || u.name, displayName: u.name },
        pubKeyCredParams: Object.keys(webauthn.ALGS).map((alg) => ({ type: 'public-key', alg: Number(alg) })),
        excludeCredentials: st.ofUser.all(u.id).map((p) => ({ type: 'public-key', id: p.cred_id })),
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        attestation: 'none',
        timeout: CHALLENGE_MS,
      };
    },
    /** Adds the passkey the browser made ({ clientDataJSON, attestationObject }). Returns { id, name, createdAt, lastUsedAt }. */
    register(userId, response, { origin, name: label } = {}) {
      const u = mustUser(userId);
      const where = site(origin);
      const ch = takeChallenge(response?.clientDataJSON, 'create');
      if (!ch || ch.userId !== u.id) throw expired();
      let reg;
      try { reg = webauthn.verifyRegistration(response, { ...where, challenge: ch.challenge }); }
      catch (e) { throw httpError(400, 'passkey_failed', `That passkey didn't work: ${e.message}.`); }
      if (st.byCred.get(reg.credId)) throw httpError(409, 'passkey_taken', 'That passkey is added already.');
      // the handle the options gave the browser: the user's own, or the new one their first passkey brings
      const r = st.insert.run(u.id, reg.credId, reg.publicKey, reg.alg, reg.signCount, cleanName(label), now(), ch.handle);
      return shown(q(`SELECT * FROM ${table} WHERE id = ?`).get(Number(r.lastInsertRowid)));
    },
    /** What navigator.credentials.get() needs to sign in with any passkey for the site. */
    signInOptions({ origin }) {
      const { rpId } = site(origin);
      return { challenge: makeChallenge('get'), rpId, userVerification: 'required', timeout: CHALLENGE_MS };
    },
    /**
     * The user a passkey sign-in ({ id, clientDataJSON, authenticatorData, signature, userHandle? }) proves, or null:
     * an unknown or removed passkey, a bad signature, a user who is turned off. An expired challenge throws
     * passkey_expired (400), so the page can ask again.
     */
    signIn(response, { origin }) {
      const where = site(origin);
      const ch = takeChallenge(response?.clientDataJSON, 'get');
      if (!ch) throw expired();
      const stored = st.byCred.get(String(response?.id || ''));
      if (!stored) return null;
      if (response.userHandle && stored.user_handle && response.userHandle !== stored.user_handle) return null;
      let count;
      try { count = webauthn.verifyAssertion(response, stored, { ...where, challenge: ch.challenge }); } catch { return null; }
      const u = hooks.user(stored.user_id);
      if (!u) return null;
      st.used.run(count, now(), stored.id);
      return hooks.seen(u);
    },
    /** A user's passkeys: { id, name, createdAt, lastUsedAt }. */
    listPasskeys: (userId) => st.ofUser.all(Number(userId)).map(shown),
    /** Removes one of a user's passkeys; it signs no one in after this. True when there was one. */
    removePasskey: (userId, id) => st.remove.run(Number(id), Number(userId)).changes > 0,
    renamePasskey: (userId, id, label) => st.rename.run(cleanName(label), Number(id), Number(userId)).changes > 0,
  };
}
