// Password hashes: scrypt, written as scrypt:<N>:<r>:<p>:<salt>:<key> with salt and key in base64url. No "$"
// in it, so a hash can go into a shell, an .env file or a compose file without escaping. checkPassword also
// reads standard base64 and "$" as the separator, as older apps wrote them, so their hashes keep working.
import crypto from 'node:crypto';

export const SCRYPT = { N: 2 ** 15, r: 8, p: 1 };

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

/** Whether a hash was made with weaker settings than today's, so it's worth making again at the next sign-in. */
export function needsRehash(hash, params = SCRYPT) {
  const h = parseHash(hash);
  return !h || h.N < params.N || h.r < params.r || h.p < params.p;
}
