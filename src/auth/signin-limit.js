// The limit on guessing at sign-in, by address and by account. The limiter (limiter.js) alone knows only the address:
// guesses at one account from many addresses pass it, and forgetting everything after a right sign-in would let
// someone with an account of their own sign in between guesses at another.
//
//   const signIns = createSignInLimit({ secret, trustProxy, cookieName: 'app_known' })
//   const { who, wait, cookies } = await signIns.run(req, login, (key) => users.signInWithPassword(login, password, { key }))
//   if (wait) return 429 with Math.ceil(wait / 1000)
//   if (!who) return 401
//   res.setHeader('Set-Cookie', [users.cookieFor(req, who), ...cookies])
//
// - An address has its limiter: a wait that doubles, and a block after 10 wrong tries in 15 minutes. A right sign-in
//   forgets only the wrong tries at that same account.
// - An account has an allowance of tries (20) that comes back one every 30 seconds. When it's used up, a try waits
//   for the next one: slower, never locked. Only wrong tries use it. One address can't use it up, as its own limit
//   stops it first.
// - A login name makes it easy to use up someone else's allowance, so a browser or address that has signed in to
//   the account before has another one, which strangers can't touch. A browser shows it with a cookie, signed for that
//   account, and has a limiter of its own too, so a stranger at the same address doesn't hold it up either.
//
// Nothing here looks at whether the account exists: a name nobody has gets the same answers. All of it is in memory but
// the cookie, which outlasts a restart.
import crypto from 'node:crypto';
import { cookie, isSecure, limitKey, parseCookies } from '../http.js';
import { createLimiter } from './limiter.js';
import { normalLogin } from './users.js';

const MAX_ACCOUNTS = 5;          // in one browser's cookie, the last ones signed in to
const MAX_ADDRESSES = 10_000;    // remembered, the oldest out first
const NONCE = /^[\w-]{22}$/;

export function createSignInLimit({
  secret, trustProxy, cookieName = 'known_browser', sameSite = 'Lax', secure, knownDays = 365,
  accountTries = 20, accountEveryMs = 30e3, max = 10, windowMs = 15 * 60e3, backoffMs = 1000, maxDelayMs = 60e3, now = Date.now,
} = {}) {
  if (!secret || String(secret).length < 16) throw new Error('createSignInLimit needs a secret of at least 16 characters (loadSecret(file) keeps one).');
  if (!(accountTries >= 1) || !(accountEveryMs > 0)) throw new Error('accountTries needs at least 1, accountEveryMs more than 0.');
  const limiter = createLimiter({ max, windowMs, backoffMs, maxDelayMs, now });
  const knownMs = knownDays * 864e5;

  // what an account is called here: of one length, whatever was typed as the name
  const accountOf = (login) => (login === null || login === undefined ? null : crypto.createHash('sha256').update(normalLogin(login)).digest('base64url'));

  // --- the accounts' allowances ---
  const used = new Map();   // allowance -> { tries: how many are used, at: when that was counted }
  let swept = -Infinity;
  const usedNow = (u) => Math.max(0, u.tries - (now() - u.at) / accountEveryMs);
  /** Takes one try: 0, or how long until there is one (and none is taken). */
  function take(key) {
    // those that are whole again go, at most once a minute (as in limiter.js)
    if (used.size > 10000 && now() - swept > 60e3) {
      swept = now();
      for (const [k, u] of used) if (!usedNow(u)) used.delete(k);
    }
    const u = used.get(key);
    const tries = u ? usedNow(u) : 0;
    if (tries > accountTries - 1) return Math.ceil((tries - accountTries + 1) * accountEveryMs);
    used.set(key, { tries: tries + 1, at: now() });
    return 0;
  }
  function giveBack(key) {
    const u = used.get(key);
    if (u) used.set(key, { tries: Math.max(0, usedNow(u) - 1), at: now() });
  }

  // --- who has signed in to an account before ---
  const addresses = new Map();   // "<account> <address>" -> when it last signed in
  const knownAddress = (account, ip) => now() - (addresses.get(`${account} ${ip}`) ?? -Infinity) < knownMs;

  // the cookie: "<nonce>.<expiry ms>.<signature>" for each account, joined by "~". The account is only in what is signed
  const sign = (nonce, expires, account) => crypto.createHmac('sha256', String(secret)).update(`known-browser:${nonce}.${expires}.${account}`).digest('base64url');
  const marksOf = (req) => (parseCookies(req)[cookieName] || '').split('~').slice(0, MAX_ACCOUNTS).filter(Boolean);
  /** The nonce of a mark that is good for this account, else null. */
  function nonceOf(mark, account) {
    const [nonce, expires, sig, more] = mark.split('.');
    if (more !== undefined || !NONCE.test(nonce) || !/^\d{1,16}$/.test(expires || '') || !(Number(expires) > now())) return null;
    const got = Buffer.from(sig || '', 'utf8'), want = Buffer.from(sign(nonce, expires, account), 'utf8');
    return got.length === want.length && crypto.timingSafeEqual(got, want) ? nonce : null;
  }
  const knownBrowser = (req, account) => {
    for (const mark of marksOf(req)) { const nonce = nonceOf(mark, account); if (nonce) return nonce; }
    return null;
  };

  /**
   * Remembers that this browser and address signed in to the account, and gives the Set-Cookie values for it (one, or
   * none without a login name). run() does this itself; for a sign-in outside it, like a passkey.
   */
  function remember(req, login) {
    const account = accountOf(login || null);
    if (!account) return [];
    const at = `${account} ${limitKey(req, { trustProxy })}`;
    addresses.delete(at);   // so it goes to the end: the newest
    addresses.set(at, now());
    if (addresses.size > MAX_ADDRESSES) addresses.delete(addresses.keys().next().value);

    const nonce = knownBrowser(req, account) || crypto.randomBytes(16).toString('base64url');
    const expires = Math.round(now() + knownMs);
    const others = marksOf(req).filter((m) => /^[\w.-]{1,100}$/.test(m) && !nonceOf(m, account));
    const value = [`${nonce}.${expires}.${sign(nonce, expires, account)}`, ...others].slice(0, MAX_ACCOUNTS).join('~');
    return [cookie(cookieName, value, { maxAge: knownMs / 1000, sameSite, secure: secure === undefined ? isSecure(req, { trustProxy }) : Boolean(secure) })];
  }

  /**
   * One try at signing in: runs check(key) unless the caller must wait. `login` is the name typed, or null for a
   * personal code or a setup code, which name no account. `key` is the caller's address, for signInWithPassword. What
   * check() gives is `who`: the user, or anything falsy for a wrong try. What it throws (busy) is thrown on, and counts
   * as no try. Returns { who, wait, cookies }: wait in milliseconds, 0 when the check ran.
   */
  async function run(req, login, check) {
    const ip = limitKey(req, { trustProxy });
    const account = accountOf(login);
    const browser = account && knownBrowser(req, account);
    const caller = browser ? `browser ${browser}` : ip;
    const allowance = account && `${account} ${browser || knownAddress(account, ip) ? 'known' : 'new'}`;

    // the caller's own limit first, so one that must wait uses up nothing of the account's
    const wait = limiter.wait(caller) || (allowance ? take(allowance) : 0);
    if (wait) return { who: null, wait, cookies: [] };

    let who;
    try { who = await check(ip); } catch (e) { if (allowance) giveBack(allowance); throw e; }
    if (!who) { limiter.fail(caller, account); return { who: null, wait: 0, cookies: [] }; }
    if (allowance) giveBack(allowance);
    // whose sign-in it was: the user's own name when there is one to see. A form that takes a setup code in the
    // password field lets someone in as themselves with another's name typed, which must clear nothing of the other's
    const signedInAs = typeof who === 'object' && 'login' in who ? who.login : login;
    if (account && accountOf(signedInAs) === account) limiter.ok(caller, account);
    return { who, wait: 0, cookies: remember(req, signedInAs) };
  }

  return { run, remember, cookieName };
}
