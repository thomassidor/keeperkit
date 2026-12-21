// Personal codes: what a person types to sign in when they have no password, like "k7mq-2xpa-ftc9". No
// letters that look alike (l/1, o/0, i). 12 characters of 31 give about 59 bits: enough for a code that is
// hashed, rate limited and can be reset.
import crypto from 'node:crypto';

export const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** A new code: `groups` groups of `size` characters, joined by dashes. */
export function makeCode({ groups = 3, size = 4 } = {}) {
  const n = groups * size;
  // rejection sampling, so every character is equally likely
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let s = '';
  while (s.length < n) {
    for (const b of crypto.randomBytes(n)) if (b < limit && s.length < n) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  }
  return Array.from({ length: groups }, (_, i) => s.slice(i * size, (i + 1) * size)).join('-');
}

/** A code as typed: case, spaces and dashes do not matter. */
export const normalizeCode = (code) => String(code || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
