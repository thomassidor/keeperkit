// Password hashes: scrypt, written as scrypt:<N>:<r>:<p>:<salt>:<key> with salt and key in base64url. No "$"
// in it, so a hash can go into a shell, an .env file or a compose file without escaping. checkPassword also
// reads standard base64 and "$" as the separator, as older apps wrote them, so their hashes keep working.
import crypto from 'node:crypto';

// One of the settings OWASP's Password Storage Cheat Sheet counts as equal (read December 2026): N 2^17 with p 1, 2^16
// with 2, 2^15 with 3, 2^14 with 5. This one takes 32 MiB a check, where 2^17 takes 128, so checks at the same time
// fit on a small server. About 0.5 s on a Celeron J4125 NAS (2^17: 0.7 s).
export const SCRYPT = { N: 2 ** 15, r: 8, p: 3 };

const scrypt = (secret, salt, { N, r, p }, length = 32) => new Promise((resolve, reject) =>
  crypto.scrypt(secret, salt, length, { N, r, p, maxmem: 128 * N * r * 2 }, (e, key) => (e ? reject(e) : resolve(key))));

/** The hash of a password (normalized to NFC first). */
export async function hashPassword(password, params = SCRYPT) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password).normalize('NFC'), salt, params);
  return ['scrypt', params.N, params.r, params.p, salt.toString('base64url'), key.toString('base64url')].join(':');
}

/** { N, r, p, salt, key } of a hash this module (or an older app) made, or null. */
export function parseHash(hash) {
  const m = /^scrypt[:$](\d+)[:$](\d+)[:$](\d+)[:$]([\w+/=-]{16,})[:$]([\w+/=-]{40,})$/.exec(String(hash || '').trim());
  if (!m) return null;
  const [N, r, p] = [m[1], m[2], m[3]].map(Number);
  if (N < 2 ** 10 || N > 2 ** 20 || (N & (N - 1)) || r < 1 || r > 32 || p < 1 || p > 16) return null;
  // Node's base64 decoder reads both alphabets
  const salt = Buffer.from(m[4], 'base64'), key = Buffer.from(m[5], 'base64');
  if (salt.length < 8 || key.length < 16) return null;
  return { N, r, p, salt, key };
}

/** Whether the password matches the hash. False for a hash that isn't one (never throws on bad input). */
export async function checkPassword(password, hash) {
  const h = parseHash(hash);
  if (!h) return false;
  const key = await scrypt(String(password ?? '').normalize('NFC'), h.salt, h, h.key.length);   // some apps' keys were 64 bytes
  return crypto.timingSafeEqual(key, h.key);
}

// the work in a hash: how much memory is filled, times how often
const work = ({ N, r, p }) => N * r * p;

/** Whether a hash took less work than today's settings (N * r * p), so it's worth making again at the next sign-in. */
export function needsRehash(hash, params = SCRYPT) {
  const h = parseHash(hash);
  return !h || work(h) < work(params);
}

/**
 * The work a check of this hash falls short of one with today's settings, done for nothing. After a wrong password for
 * an old hash, so the answer takes as long as for a login name nobody has, and doesn't tell that the account exists.
 */
export async function makeUpWork(hash, params = SCRYPT) {
  const h = parseHash(hash);
  const p = h ? Math.round((work(params) - work(h)) / (h.N * h.r)) : 0;
  if (p > 0) await scrypt('', h.salt, { N: h.N, r: h.r, p });
}
