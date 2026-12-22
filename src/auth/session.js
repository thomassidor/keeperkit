// Signed session cookies: "<subject>.<expiry ms>.<version>.<signature>", the signature an HMAC-SHA256 of the
// rest with the app's secret. A renewed one also says when the person signed in, after the version (issue's
// `start`). Nothing is kept on the server, so a restart signs no one out. The version is
// the user's session version: bump it (a new password or code, a user turned off) and every cookie issued
// before stops working. Checking it, and that the user may still sign in, is the caller's part (users.js
// does both).
//
//   const sessions = createSessions({ secret, cookieName: 'app_session', days: 30 })
//   res.setHeader('Set-Cookie', sessions.issue(req, { subject: 'u3', version: 1 }))
//   sessions.read(req)   // { subject, version, expires } or null
//   res.setHeader('Set-Cookie', sessions.clear(req))
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cookie, isSecure, parseCookies } from '../http.js';

const SUBJECT = /^[\w-]{1,100}$/;

/** A random secret for signing, as hex. Keep it with the app's data, out of git. */
export const newSecret = () => crypto.randomBytes(32).toString('hex');

/**
 * The secret kept in `file`, made (newSecret(), the file only the app's user may read) the first time. Keep the file
 * with the app's data, out of git and out of backups that are shared. A file that holds less than 16 characters
 * is an error, not replaced: a new secret would sign everyone out and make every personal code stop working.
 *
 *   const secret = process.env.APP_SECRET || loadSecret(path.join(dataDir, 'session.secret'))
 */
export function loadSecret(file) {
  const read = () => {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (s.length < 16) throw new Error(`${file} holds no secret (at least 16 characters). Fix or remove it.`);
    return s;
  };
  try { return read(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const secret = newSecret();
  try {
    fs.writeFileSync(file, `${secret}\n`, { mode: 0o600, flag: 'wx' });
    return secret;
  } catch (e) {
    if (e.code === 'EEXIST') return read();   // another process made it first
    throw e;
  }
}

export function createSessions({ secret, cookieName = 'session', days = 30, sameSite = 'Lax', trustProxy = true } = {}) {
  if (!secret || String(secret).length < 16) throw new Error('createSessions needs a secret of at least 16 characters (newSecret() makes one).');
  const sign = (s) => crypto.createHmac('sha256', String(secret)).update(s).digest('base64url');
  const secure = (req) => isSecure(req, { trustProxy });

  /**
   * The Set-Cookie value for a new session. `days` here overrides the default for this cookie. When it renews one,
   * `start` is when that one began (ms), for read() to give back: a renewal can then stop at a longest age.
   */
  function issue(req, { subject, version = 0, days: d = days, start = null }) {
    if (!SUBJECT.test(String(subject))) throw new Error('A session subject is letters, digits, "_" and "-" only.');
    const exp = Math.round(Date.now() + d * 864e5);   // whole: a "." would split the cookie
    const body = `${subject}.${exp}.${Number(version) || 0}${start == null ? '' : `.${Math.round(start)}`}`;
    return cookie(cookieName, `${body}.${sign(body)}`, { maxAge: d * 86400, sameSite, secure: secure(req) });
  }

  /** { subject, version, expires, start } from a valid, unexpired cookie, else null. start: null in one never renewed. */
  function read(req) {
    const raw = parseCookies(req)[cookieName];
    if (!raw) return null;
    const parts = raw.split('.');
    if (parts.length !== 4 && parts.length !== 5) return null;
    const sig = parts.pop();
    const [subject, exp, version, start = null] = parts;
    // compared as bytes of equal length: timingSafeEqual throws otherwise
    const got = Buffer.from(sig, 'utf8'), want = Buffer.from(sign(parts.join('.')), 'utf8');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    if (!(Number(exp) >= Date.now()) || !SUBJECT.test(subject) || !/^\d+$/.test(version)) return null;
    return { subject, version: Number(version), expires: Number(exp), start: start === null ? null : Number(start) };
  }

  /** The Set-Cookie value that removes the cookie. */
  const clear = (req) => cookie(cookieName, '', { maxAge: 0, sameSite, secure: secure(req) });

  return { issue, read, clear, cookieName };
}
