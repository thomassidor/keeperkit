// People who can sign in, in a SQLite table (node:sqlite's DatabaseSync, or anything with the same
// prepare/exec): a name, a role, and a personal code, a login name with a password, or both. Users are
// turned off, never deleted, so a change log can always name who made a change. Sessions are signed
// cookies (session.js) carrying the user's session version: a new code or password, or turning a user
// off, signs out every session they had. The role is read on every request, so a new role counts at once.
//
//   const users = createUsers(db, { secret, roles: ['viewer', 'admin'], cookieName: 'app_session' })
//   const { user, code } = users.add({ name: 'Ada', role: 'admin' })       // show the code once
//   const user = await users.signInWithCode(typed)                        // or signInWithPassword(login, pw)
//   res.setHeader('Set-Cookie', users.cookieFor(req, user))
//   users.fromRequest(req)                                                // the user, or null
//
// The table (default "users") is created if missing. An app may keep columns of its own on it: they are
// left alone, and come back in user.row, except those in secretColumns. A table an app made before is fine too:
// missing columns are added.
// The format of codes and cookies stays the same, so that users and sessions made in it before carry over with the same
// secret: a code's lookup is the HMAC-SHA256 of "user-code:<code>" (as hex, the code without dashes), its hash
// "<salt>:<hex>" (scrypt's defaults), and a cookie "u<id>.<expiry>.<version>.<signature>".
import crypto from 'node:crypto';
import { makeCode, normalizeCode } from './codes.js';
import { SCRYPT, checkPassword, hashPassword, makeUpWork, needsRehash } from './password.js';
import { createCheckQueue } from './checks.js';
import { createPasskeyStore } from './passkeys.js';
import { createSessions } from './session.js';

// thrown for bad input: an HTTP status, a code an app can word its own message for, and an English message
const httpError = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const now = () => new Date().toISOString();
const SECRET_COLUMNS = new Set(['code_lookup', 'code_hash', 'password_hash', 'setup_lookup', 'setup_hash']);

// the columns this module uses, as they can be added to an existing table
const COLUMNS = {
  note: 'TEXT', login: 'TEXT', password_hash: 'TEXT', code_lookup: 'TEXT', code_hash: 'TEXT',
  session_version: 'INTEGER NOT NULL DEFAULT 1', created_by: 'TEXT', disabled_at: 'TEXT', last_seen_at: 'TEXT',
  setup_lookup: 'TEXT', setup_hash: 'TEXT', setup_expires_at: 'TEXT',
};

/** A login name as it is kept and looked up. */
export const normalLogin = (login) => String(login ?? '').normalize('NFKC').trim().toLowerCase();

export function createUsers(db, {
  secret, roles = ['viewer', 'admin'], table = 'users', cookieName = 'session', days = 30, maxDays = 365,
  sameSite = 'Lax', trustProxy = true, minPasswordLength = 10, setupHours = 24, secretColumns = [], sessions: given = null,
  checks: givenChecks, passkeys: passkeyOptions = null,
} = {}) {
  if (!/^[A-Za-z_]\w*$/.test(table)) throw new Error(`Not a table name: ${table}`);
  if (!roles.length) throw new Error('Give at least one role.');
  // with stored sessions too: it is the key of the code lookups
  if (!secret || String(secret).length < 16) throw new Error('createUsers needs a secret of at least 16 characters (loadSecret(file) keeps one).');
  const hidden = new Set([...SECRET_COLUMNS, ...secretColumns]);
  const rank = Object.assign(Object.create(null), Object.fromEntries(roles.map((r, i) => [r, i + 1])));   // no "constructor" in it
  // signed cookies (nothing kept), or sessions kept on the server (createStoredSessions), one per browser
  const sessions = given || createSessions({ secret, cookieName, days: 30, sameSite, trustProxy });
  // password checks take turns (checks.js); false turns the cap off
  const checks = givenChecks === false ? { run: (f) => f() } : givenChecks || createCheckQueue();
  // how long a session is good for from now, and from sign-in however often it is renewed (null: no end to that)
  if (maxDays !== null && !(Number(maxDays) > 0)) throw new Error('maxDays is a number of days above 0, or null for no longest age.');
  const longest = maxDays === null ? Infinity : Number(maxDays);
  const daysFor = (role) => Math.min(typeof days === 'object' ? days[role] ?? 30 : days, longest);

  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, note TEXT, login TEXT,
    password_hash TEXT, code_lookup TEXT, code_hash TEXT, session_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, created_by TEXT, disabled_at TEXT, last_seen_at TEXT,
    setup_lookup TEXT, setup_hash TEXT, setup_expires_at TEXT)`);
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [col, type] of Object.entries(COLUMNS)) if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_login ON ${table}(login)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_code_lookup ON ${table}(code_lookup)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_setup_lookup ON ${table}(setup_lookup)`);

  const q = (sql) => db.prepare(sql);
  const st = {
    byId: q(`SELECT * FROM ${table} WHERE id = ?`),
    byLookup: q(`SELECT * FROM ${table} WHERE code_lookup = ?`),
    byLogin: q(`SELECT * FROM ${table} WHERE login = ?`),
    bySetup: q(`SELECT * FROM ${table} WHERE setup_lookup = ?`),
    all: q(`SELECT * FROM ${table} ORDER BY disabled_at IS NOT NULL, name COLLATE NOCASE`),
    insert: q(`INSERT INTO ${table} (name, role, note, login, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)`),
    setCode: q(`UPDATE ${table} SET code_lookup = ?, code_hash = ?, session_version = session_version + 1 WHERE id = ?`),
    dropCode: q(`UPDATE ${table} SET code_lookup = NULL, code_hash = NULL, session_version = session_version + 1 WHERE id = ?`),
    setPassword: q(`UPDATE ${table} SET password_hash = ?, setup_lookup = NULL, setup_hash = NULL, setup_expires_at = NULL, session_version = session_version + 1 WHERE id = ?`),
    setSetup: q(`UPDATE ${table} SET setup_lookup = ?, setup_hash = ?, setup_expires_at = ? WHERE id = ?`),
    active: q(`SELECT * FROM ${table} WHERE disabled_at IS NULL ORDER BY id`),
    firstPassword: q(`UPDATE ${table} SET password_hash = ? WHERE id = ?`),
    rehash: q(`UPDATE ${table} SET password_hash = ? WHERE id = ? AND password_hash = ?`),   // never over a newer password
    update: q(`UPDATE ${table} SET name = ?, role = ?, note = ?, login = ? WHERE id = ?`),
    disable: q(`UPDATE ${table} SET disabled_at = ?, session_version = session_version + 1 WHERE id = ?`),
    enable: q(`UPDATE ${table} SET disabled_at = NULL WHERE id = ?`),
    bump: q(`UPDATE ${table} SET session_version = session_version + 1 WHERE id = ?`),
    seen: q(`UPDATE ${table} SET last_seen_at = ? WHERE id = ?`),
    activeWith: q(`SELECT role, COUNT(*) n FROM ${table} WHERE disabled_at IS NULL GROUP BY role`),
  };

  const lookupOf = (code) => crypto.createHmac('sha256', String(secret)).update(`user-code:${normalizeCode(code)}`).digest('hex');
  const setupLookupOf = (code) => crypto.createHmac('sha256', String(secret)).update(`setup-code:${normalizeCode(code)}`).digest('hex');
  const setupPending = (u) => Boolean(u.setup_hash && u.setup_expires_at && Date.parse(u.setup_expires_at) > Date.now());
  // the version a setup session carries: its code's own, so a new setup code (or a new session version) ends it
  const setupVersion = (u) => crypto.createHash('sha256').update(`${u.session_version}:${u.setup_lookup}`).digest().readUIntBE(0, 6);
  // a code's hash: scrypt on the normalized code; kept as "salt:hex" (scrypt's defaults), as codes made before are
  const codeHash = (code) => { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(normalizeCode(code), salt, 32).toString('hex')}`; };
  const codeMatches = (code, stored) => {
    const [salt, h] = String(stored || '').split(':');
    if (!salt || !h) return false;
    const a = crypto.scryptSync(normalizeCode(code), salt, 32), b = Buffer.from(h, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  /** What may be shown of a user: never the secret columns. row has every other column, the app's own too. */
  function view(u, { mustSetPassword = false, session = null } = {}) {
    if (!u) return null;
    const row = Object.fromEntries(Object.entries(u).filter(([k]) => !hidden.has(k)));
    return {
      id: u.id, name: u.name, role: u.role, note: u.note ?? null, login: u.login ?? null,
      createdAt: u.created_at, createdBy: u.created_by ?? null, disabledAt: u.disabled_at ?? null, lastSeenAt: u.last_seen_at ?? null,
      hasCode: Boolean(u.code_hash), hasPassword: Boolean(u.password_hash),
      hasSetupCode: setupPending(u), setupExpiresAt: setupPending(u) ? u.setup_expires_at : null, mustSetPassword, actor: `user:${u.id}`, row,
      session,
    };
  }
  const must = (id) => { const u = st.byId.get(Number(id)); if (!u) throw httpError(404, 'no_user', 'No such user.'); return u; };
  // the session version moved on: kept sessions of theirs are ended too (their onEnd runs), not only refused
  const endSessions = (id) => { if (sessions.endAll) { sessions.endAll(`u${id}`); sessions.endAll(`s${id}`); } };

  const cleanName = (name) => {
    const n = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!n) throw httpError(400, 'name_missing', 'Give the person a name.');
    if (n.length > 80) throw httpError(400, 'name_too_long', 'A name can be at most 80 characters.', { max: 80 });
    return n;
  };
  const cleanRole = (role) => { if (!rank[role]) throw httpError(400, 'bad_role', `The role must be ${roles.join(', ')}.`, { roles }); return role; };
  const cleanNote = (note) => (note ? String(note).slice(0, 300) : null);
  const cleanLogin = (login, id = null) => {
    if (login == null || login === '') return null;
    const l = normalLogin(login);
    if (!/^[\p{L}\p{N}._@+-]{2,100}$/u.test(l)) throw httpError(400, 'bad_login', 'A login name is 2 to 100 letters, digits or . _ @ + -, no spaces.');
    const other = st.byLogin.get(l);
    if (other && other.id !== id) throw httpError(409, 'login_taken', 'Someone else has that login name.');
    return l;
  };
  const checkLength = (password) => {
    if (String(password ?? '').length < minPasswordLength) throw httpError(400, 'password_too_short', `A password needs at least ${minPasswordLength} characters.`, { min: minPasswordLength });
  };
  function newCode() {
    for (;;) { const code = makeCode(); if (!st.byLookup.get(lookupOf(code))) return code; }
  }

  /** Whether `role` may do what `need` may do (roles are in rising order). */
  const atLeast = (role, need) => (rank[role] || 0) >= (rank[need] || Infinity);

  /**
   * Add a person. With a password (and a login name), they sign in with those; with code: true (the default
   * without a password), they get a personal code. Returns { user, code }: show the code once, it isn't kept.
   */
  async function add({ name, role = roles[0], note = null, login = null, password = null, setup = false, code = password == null && !setup }, by = null) {
    const n = cleanName(name), r = cleanRole(role), l = cleanLogin(login);
    if (password != null) { checkLength(password); if (!l) throw httpError(400, 'login_missing', 'A password needs a login name to go with it.'); }
    if (setup && !l) throw httpError(400, 'login_missing', 'Someone who chooses a password needs a login name.');
    const hash = password != null ? await hashPassword(password) : null;
    const id = Number(st.insert.run(n, r, cleanNote(note), l, now(), by).lastInsertRowid);
    if (hash) st.firstPassword.run(hash, id);
    let made = null;
    if (code) { made = newCode(); st.setCode.run(lookupOf(made), codeHash(made), id); }
    if (setup) return { ...issueSetupCode(id), code: made };
    return { user: view(st.byId.get(id)), code: made, setupCode: null, expiresAt: null };
  }

  /**
   * A one-time setup code: whoever signs in with it must choose a password (for the user's login name) before
   * anything else. It lasts `hours` (setupHours, 24, by default), and stops working when the password is set or a
   * new setup code is made, and so does a session that began with it. Returns { user, setupCode, expiresAt }: hand the code over once, it isn't kept.
   */
  function issueSetupCode(id, { hours = setupHours } = {}) {
    const u = must(id);
    if (!u.login) throw httpError(400, 'login_missing', 'Give the user a login name first: the password they choose goes with it.');
    let setupCode;
    do { setupCode = makeCode(); } while (st.bySetup.get(setupLookupOf(setupCode)));
    const expiresAt = new Date(Date.now() + hours * 36e5).toISOString();
    st.setSetup.run(setupLookupOf(setupCode), codeHash(setupCode), expiresAt, u.id);
    sessions.endAll?.(`s${u.id}`);
    return { user: view(st.byId.get(u.id)), setupCode, expiresAt };
  }

  /**
   * For start-up: makes sure someone can become the first admin without a hash in a secret. While no active user
   * with `role` (the highest role by default) has a password, it makes that admin (with `login` and `name`) if there
   * is none, and returns a fresh setup code for them: { user, setupCode, expiresAt }, to show once (the app's log).
   * Every call makes a new code, so the last one shown is the one that works. Once an admin has a password: null.
   */
  async function ensureAdmin({ login, name = 'Admin', role = roles.at(-1), hours = setupHours } = {}) {
    cleanRole(role);
    const admins = st.active.all().filter((u) => atLeast(u.role, role));
    if (admins.some((u) => u.password_hash)) return null;
    if (!normalLogin(login)) throw httpError(400, 'login_missing', 'ensureAdmin needs the login name the admin will use.');
    // the login name may already be one of these admins'
    const holder = st.byLogin.get(normalLogin(login));
    const l = cleanLogin(login, holder && admins.some((a) => a.id === holder.id) ? holder.id : null);
    let u = admins.find((a) => a.login === l) || admins.find((a) => !a.login) || admins[0];
    if (!u) {
      if (st.byLogin.get(l)) throw httpError(409, 'login_taken', `"${l}" is someone else's login name: give the admin another one.`);
      u = st.byId.get((await add({ name, role, login: l, code: false })).user.id);
    } else if (!u.login) {
      update(u.id, { login: l });
    }
    return issueSetupCode(u.id, { hours });
  }

  /** A new personal code; the old one stops working and every session of theirs ends. */
  function resetCode(id) {
    const u = must(id);
    const code = newCode();
    st.setCode.run(lookupOf(code), codeHash(code), u.id);
    endSessions(u.id);
    return { user: view(st.byId.get(u.id)), code };
  }
  /** No personal code any more (sessions end). */
  function removeCode(id) { const u = must(id); st.dropCode.run(u.id); endSessions(u.id); return view(st.byId.get(u.id)); }

  /**
   * A new password (null: none); every session of theirs ends, and a setup code stops working. After a user sets
   * their own, sign them in again with the user this returns: res.setHeader('Set-Cookie', users.cookieFor(req, user)).
   * Their passkeys keep working, unless removePasskeys: true (when someone else may have added one).
   */
  async function setPassword(id, password, { removePasskeys = false } = {}) {
    const u = must(id);
    if (removePasskeys && !passkeys) throw new Error('removePasskeys needs createUsers({ passkeys }).');
    if (password != null) { checkLength(password); if (!u.login) throw httpError(400, 'login_missing', 'Give the user a login name first.'); }
    const hash = password == null ? null : await hashPassword(password);
    st.setPassword.run(hash, u.id);
    if (removePasskeys) passkeys.removePasskeys(u.id);
    endSessions(u.id);
    return view(st.byId.get(u.id));
  }

  /** Change name, role, note or login name. Returns { before, after }. */
  function update(id, patch = {}) {
    const u = must(id);
    const name = 'name' in patch ? cleanName(patch.name) : u.name;
    const role = 'role' in patch ? cleanRole(patch.role) : u.role;
    const note = 'note' in patch ? cleanNote(patch.note) : u.note;
    const login = 'login' in patch ? cleanLogin(patch.login, u.id) : u.login;
    if (!login && u.password_hash) throw httpError(400, 'login_missing', 'Someone with a password needs a login name.');
    st.update.run(name, role, note, login, u.id);
    return { before: view(u), after: view(st.byId.get(u.id)) };
  }

  /** Turn a user off (their sessions end) or on again. */
  function setDisabled(id, disabled) {
    const u = must(id);
    if (disabled) { st.disable.run(now(), u.id); endSessions(u.id); } else st.enable.run(u.id);
    return view(st.byId.get(u.id));
  }
  /** End every session of a user, without changing how they sign in. */
  function signOutEverywhere(id) { const u = must(id); st.bump.run(u.id); endSessions(u.id); return view(st.byId.get(u.id)); }

  const get = (id) => view(st.byId.get(Number(id)));
  const list = () => st.all.all().map(view);
  /** How many active users have `role` or a higher one. */
  const countAtLeast = (role) => st.activeWith.all().filter((r) => atLeast(r.role, role)).reduce((s, r) => s + r.n, 0);
  /** A display name for a change-log actor "user:<id>"; anything else is returned as it is. */
  const actorName = (actor) => {
    const m = /^user:(\d+)$/.exec(actor || '');
    return m ? st.byId.get(Number(m[1]))?.name || `user ${m[1]}` : actor || '';
  };

  const usable = (u) => u && !u.disabled_at && rank[u.role];
  const seen = (u) => { st.seen.run(now(), u.id); return view(st.byId.get(u.id)); };

  /** The user a personal code belongs to, or null. */
  async function signInWithCode(code) {
    const typed = normalizeCode(code);
    if (!typed) return null;
    const u = st.byLookup.get(lookupOf(typed));
    return usable(u) && u.code_hash && codeMatches(typed, u.code_hash) ? seen(u) : null;
  }

  /**
   * The user a setup code belongs to, with mustSetPassword: true, or null (a wrong or expired code). Their session
   * (cookieFor) is good for choosing a password and nothing else: the app checks user.mustSetPassword.
   */
  async function signInWithSetupCode(code) {
    const typed = normalizeCode(code);
    if (!typed) return null;
    const u = st.bySetup.get(setupLookupOf(typed));
    if (!usable(u) || !setupPending(u) || !codeMatches(typed, u.setup_hash)) return null;
    st.seen.run(now(), u.id);
    return view(st.byId.get(u.id), { mustSetPassword: true });
  }

  // checked against when the login name is unknown, so a wrong name takes as long as a wrong password (random bytes
  // where the key goes: no password matches, and making it costs nothing)
  const dummy = ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, crypto.randomBytes(16).toString('base64url'), crypto.randomBytes(32).toString('base64url')].join(':');
  /**
   * The user a login name and password belong to, or null. A hash made with weaker settings is made again. The check
   * waits its turn (`checks`); `key` (the caller's limitKey) keeps one caller from taking every turn. When there is
   * no room it throws `busy` (status 503). A password changed, or a user turned off, while the check waited: null.
   */
  async function signInWithPassword(login, password, { key = null } = {}) {
    const u = st.byLogin.get(normalLogin(login));
    if (!usable(u) || !u.password_hash) {
      await checks.run(() => checkPassword(password, dummy), key);
      return null;
    }
    const { ok, better } = await checks.run(async () => {
      const right = await checkPassword(password, u.password_hash);
      if (!right) await makeUpWork(u.password_hash);   // an old hash is quicker to check than the dummy
      return { ok: right, better: right && needsRehash(u.password_hash) ? await hashPassword(password) : null };
    }, key);
    if (!ok) return null;
    // the check took a while: what was checked must still be their password. Another sign-in may have made the hash
    // again meanwhile, which keeps the session version; a new password moves it on.
    const nowU = st.byId.get(u.id);
    if (!usable(nowU) || (nowU.password_hash !== u.password_hash && nowU.session_version !== u.session_version)) return null;
    if (better) st.rehash.run(better, u.id, u.password_hash);
    return seen(nowU);
  }

  /**
   * The Set-Cookie value that signs the user in on this browser (days by role when `days` is an object). For a user
   * from signInWithSetupCode, a session for choosing a password only, for as long as the setup code lasts.
   */
  function cookieFor(req, user) {
    const u = must(user.id);
    if (user.mustSetPassword) {
      if (!setupPending(u)) throw httpError(400, 'setup_expired', 'That setup code has expired.');
      return sessions.issue(req, { subject: `s${u.id}`, version: setupVersion(u), days: (Date.parse(u.setup_expires_at) - Date.now()) / 864e5 });
    }
    return sessions.issue(req, { subject: `u${u.id}`, version: u.session_version, days: daysFor(u.role) });
  }
  const clearCookie = (req) => sessions.clear(req);

  /**
   * A fresh cookie for a session that is in use, so it doesn't end on a fixed date: the Set-Cookie value when the
   * request's session is good and was issued more than `afterDays` (1) ago, else null. Call it where the app answers
   * a signed-in request (a page, or /api/me) and add the header. A setup session isn't renewed. No session gets older
   * than maxDays (a year) from sign-in this way: then the person signs in again.
   */
  function renewCookie(req, { afterDays = 1 } = {}) {
    const s = sessions.read(req);
    const m = s && /^u(\d+)$/.exec(s.subject);
    if (!m) return null;
    const u = st.byId.get(Number(m[1]));
    if (!usable(u) || Number(u.session_version) !== s.version) return null;
    const full = daysFor(u.role) * 864e5;
    // when they signed in; a signed cookie that was never renewed doesn't say, but it was issued then
    const start = s.createdAt ? Date.parse(s.createdAt) : s.start ?? s.expires - full;
    const until = Math.min(Date.now() + full, start + longest * 864e5);
    if (until - s.expires <= afterDays * 864e5) return null;
    // a kept session is the same session for longer; a signed one is a new cookie
    const more = (until - Date.now()) / 864e5;
    return sessions.renew ? sessions.renew(req, { days: more }) : sessions.issue(req, { subject: s.subject, version: s.version, days: more, start });
  }

  /**
   * The signed-in user of a request, or null (no cookie, a bad or old one, a user turned off). A session from a
   * setup code gives the user with mustSetPassword: true while the code lasts.
   */
  function fromRequest(req) {
    const s = sessions.read(req);
    const m = s && /^([us])(\d+)$/.exec(s.subject);
    if (!m) return null;
    const u = st.byId.get(Number(m[2]));
    if (!usable(u) || (m[1] === 's' ? setupVersion(u) : Number(u.session_version)) !== s.version) return null;
    const session = s.id ? { id: s.id, csrf: s.csrf, expiresAt: s.expiresAt } : null;
    if (m[1] === 's') return setupPending(u) ? view(u, { mustSetPassword: true, session }) : null;
    // last seen, at most every ten minutes
    if (!u.last_seen_at || Date.now() - Date.parse(u.last_seen_at) > 10 * 60e3) st.seen.run(now(), u.id);
    return view(st.byId.get(u.id), { session });
  }

  // passkeys (passkeys.js), when asked for: { name } of the site, and the table (passkeys by default)
  const passkeys = passkeyOptions && createPasskeyStore(db, {
    name: passkeyOptions.name, table: passkeyOptions.table, usersTable: table,
    hooks: { user: (id) => { const u = st.byId.get(Number(id)); return usable(u) ? u : null; }, seen },
  });

  return {
    ...(passkeys || {}),
    roles, atLeast, add, resetCode, removeCode, setPassword, update, setDisabled, signOutEverywhere, get, list,
    countAtLeast, actorName, signInWithCode, signInWithPassword, cookieFor, clearCookie, renewCookie, fromRequest,
    issueSetupCode, ensureAdmin, signInWithSetupCode,
  };
}
