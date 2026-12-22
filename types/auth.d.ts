import type { IncomingMessage } from 'node:http';
import type { TrustProxy } from './http.js';

export const SCRYPT: { N: number; r: number; p: number };
export function hashPassword(password: string, params?: { N: number; r: number; p: number }): Promise<string>;
export function checkPassword(password: string | null | undefined, hash: string | null | undefined): Promise<boolean>;
export function needsRehash(hash: string, params?: { N: number; r: number; p: number }): boolean;
export function parseHash(hash: string): { N: number; r: number; p: number; salt: Buffer; key: Buffer } | null;

export const CODE_ALPHABET: string;
export function makeCode(options?: { groups?: number; size?: number }): string;
export function normalizeCode(code: string): string;

export function newSecret(): string;
/** The secret in `file`, made the first time (mode 0600). */
export function loadSecret(file: string): string;
export interface Sessions {
  cookieName: string;
  /** A Set-Cookie value. `start`, for a renewal: when the session began (ms), which read() then gives back. */
  issue(req: IncomingMessage, session: { subject: string; version?: number; days?: number; start?: number | null }): string;
  /** `start` is null in a cookie never renewed. A stored session has createdAt instead. */
  read(req: IncomingMessage): { subject: string; version: number; expires: number; start?: number | null } | null;
  clear(req: IncomingMessage): string;
}
export function createSessions(options: { secret: string; cookieName?: string; days?: number; sameSite?: 'Strict' | 'Lax' | 'None'; trustProxy?: TrustProxy }): Sessions;

export interface StoredSession {
  /** The SHA-256 of the cookie's token: names the session, and is no token itself. */
  id: string; subject: string; version: number;
  /** For forms and requests that change things: compare with csrfMatches. */
  csrf: string;
  expires: number; createdAt: string; expiresAt: string; lastSeenAt: string | null; userAgent: string | null;
}
export interface StoredSessions extends Sessions {
  stored: true;
  start(req: IncomingMessage, session: { subject: string; version?: number; days?: number }): { cookie: string; session: StoredSession };
  read(req: IncomingMessage): StoredSession | null;
  /** Signing out: ends this browser's session; the Set-Cookie value that removes the cookie. */
  clear(req: IncomingMessage): string;
  /** The same session for `days` more: the Set-Cookie value, or null. */
  renew(req: IncomingMessage, options?: { days?: number }): string | null;
  csrfMatches(session: { csrf?: string } | null | undefined, given: unknown): boolean;
  /** Without the CSRF tokens: read() and fromRequest() give a browser its own. */
  list(subject: string): Omit<StoredSession, 'csrf'>[];
  end(id: string): boolean;
  endAll(subject: string, options?: { except?: string | null }): number;
  prune(): void;
}
/** Sessions kept in SQLite (db), or in memory without one. onEnd runs when one ends: signed out, ended, expired. */
export function createStoredSessions(options?: {
  db?: SqliteDatabase | null; table?: string; cookieName?: string; days?: number; sameSite?: 'Strict' | 'Lax' | 'None';
  trustProxy?: TrustProxy;
  /** Force the Secure flag (true for a __Host- cookie), instead of HTTPS as the request says. */
  secure?: boolean;
  onEnd?: (session: StoredSession, why: 'signed-out' | 'ended' | 'expired') => void;
  now?: () => number;
}): StoredSessions;

export interface Limiter {
  wait(key: string): number;
  /** `part`: which of the things this key tries at. */
  fail(key: string, part?: string | null): void;
  /** Forgets the key's wrong tries; with `part`, only those. */
  ok(key: string, part?: string | null): void;
}
export function createLimiter(options?: { max?: number; windowMs?: number; backoffMs?: number; maxDelayMs?: number; now?: () => number }): Limiter;

export interface SignInLimit {
  cookieName: string;
  /**
   * One try at signing in. `login` is the name typed, or null for a personal code or a setup code. check(key) runs unless
   * the caller must wait (`wait`, in milliseconds, is 0 then), and gives the user, or anything falsy for a wrong try;
   * what it throws (busy) is thrown on and counts as no try. `cookies` are Set-Cookie values to send with the session's.
   */
  run<T>(req: IncomingMessage, login: string | null | undefined, check: (key: string) => Promise<T> | T): Promise<{ who: NonNullable<T> | null; wait: number; cookies: string[] }>;
  /** After a sign-in outside run() (a passkey): the Set-Cookie values that make this browser known to the account. */
  remember(req: IncomingMessage, login: string | null | undefined): string[];
}
/** The limit on guessing at sign-in, by address and by account. */
export function createSignInLimit(options: {
  secret: string; trustProxy?: TrustProxy; cookieName?: string; sameSite?: 'Strict' | 'Lax' | 'None';
  /** Force the Secure flag (true for a __Host- cookie), instead of HTTPS as the request says. */
  secure?: boolean;
  /** How long a browser or address that signed in stays known (365). */
  knownDays?: number;
  /** An account's allowance of wrong tries (20), and how often one comes back (30 seconds). Keep accountTries above max. */
  accountTries?: number; accountEveryMs?: number;
  /** One address's or known browser's limit, as in createLimiter. */
  max?: number; windowMs?: number; backoffMs?: number; maxDelayMs?: number;
  now?: () => number;
}): SignInLimit;

export interface CheckQueue {
  /** Runs check() when there is room and gives its result; throws `busy` (status 503) at once when there is none. */
  run<T>(check: () => Promise<T> | T, key?: string | null): Promise<T>;
  readonly size: { running: number; waiting: number };
}
/** A cap on password checks: `running` at a time, `waiting` behind them, at most `perKey` from one key. Defaults 2, 16, 2. */
export function createCheckQueue(options?: { running?: number; waiting?: number; perKey?: number }): CheckQueue;

/** node:sqlite's DatabaseSync, better-sqlite3's Database, or anything with the same prepare and exec. */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): { get(...args: unknown[]): any; all(...args: unknown[]): any[]; run(...args: unknown[]): { lastInsertRowid: number | bigint } };
}
export interface User {
  id: number; name: string; role: string; note: string | null; login: string | null;
  createdAt: string; createdBy: string | null; disabledAt: string | null; lastSeenAt: string | null;
  hasCode: boolean; hasPassword: boolean;
  /** A setup code that still works, and until when. */
  hasSetupCode: boolean; setupExpiresAt: string | null;
  /** Signed in with a setup code: allow nothing but choosing a password (setPassword), then cookieFor again. */
  mustSetPassword: boolean;
  /** "user:<id>", for a change log. */
  actor: string;
  /** From fromRequest with stored sessions: this browser's session, and its CSRF token. */
  session: { id: string; csrf: string; expiresAt: string } | null;
  /** Every column but the secret ones, the app's own columns too. */
  row: Record<string, unknown>;
}
/** Thrown for bad input, with an HTTP status (400, 404, 409, 503) and a code to word an app's own message by. */
export interface UserError extends Error {
  status: number;
  code: 'no_user' | 'name_missing' | 'name_too_long' | 'bad_role' | 'bad_login' | 'login_taken' | 'login_missing' | 'password_too_short' | 'setup_expired'
    /** 503: too many sign-ins at once */ | 'busy'
    | 'passkey_expired' | 'passkey_failed' | 'passkey_taken';
  /** password_too_short: the shortest allowed. */
  min?: number;
  /** name_too_long: the longest allowed. */
  max?: number;
  /** bad_role: the roles there are. */
  roles?: string[];
}
export interface Users {
  roles: string[];
  atLeast(role: string, need: string): boolean;
  add(user: { name: string; role?: string; note?: string | null; login?: string | null; password?: string | null; setup?: boolean; code?: boolean }, by?: string | null): Promise<{ user: User; code: string | null; setupCode: string | null; expiresAt: string | null }>;
  issueSetupCode(id: number, options?: { hours?: number }): { user: User; setupCode: string; expiresAt: string };
  /** null once an admin has a password; else a fresh setup code for the (made if missing) admin. */
  ensureAdmin(options: { login: string; name?: string; role?: string; hours?: number }): Promise<{ user: User; setupCode: string; expiresAt: string } | null>;
  signInWithSetupCode(code: string): Promise<User | null>;
  resetCode(id: number): { user: User; code: string };
  removeCode(id: number): User;
  /** removePasskeys (false): their passkeys stop working too. */
  setPassword(id: number, password: string | null, options?: { removePasskeys?: boolean }): Promise<User>;
  update(id: number, patch: { name?: string; role?: string; note?: string | null; login?: string | null }): { before: User; after: User };
  setDisabled(id: number, disabled: boolean): User;
  signOutEverywhere(id: number): User;
  get(id: number): User | null;
  list(): User[];
  countAtLeast(role: string): number;
  actorName(actor: string): string;
  signInWithCode(code: string): Promise<User | null>;
  signInWithPassword(login: string, password: string, options?: { key?: string | null }): Promise<User | null>;
  /** A Set-Cookie value. */
  cookieFor(req: IncomingMessage, user: { id: number }): string;
  clearCookie(req: IncomingMessage): string;
  /** A fresh Set-Cookie value when the request's session was issued more than afterDays (1) ago, else null. Never past maxDays from sign-in. */
  renewCookie(req: IncomingMessage, options?: { afterDays?: number }): string | null;
  fromRequest(req: IncomingMessage): User | null;
}
export function createUsers(db: SqliteDatabase, options: {
  secret: string; roles?: string[]; table?: string; cookieName?: string; days?: number | Record<string, number>;
  /** The longest a session lasts from sign-in, however often renewCookie renews it (365); null for no longest age. */
  maxDays?: number | null;
  sameSite?: 'Strict' | 'Lax' | 'None'; trustProxy?: TrustProxy; minPasswordLength?: number;
  /** The app's own columns that must never be shown (left out of user.row), e.g. a calendar link's key. */
  secretColumns?: string[];
  /** How long a setup code lasts (24). */
  setupHours?: number;
  /** Sessions kept on the server (createStoredSessions) instead of signed cookies. */
  sessions?: StoredSessions;
  /** Password checks take turns here (default createCheckQueue()); false turns the cap off. */
  checks?: CheckQueue | false;
  /** Passkeys, with the site's name (shown by the browser) and their table (passkeys by default). */
  passkeys?: { name: string; table?: string };
}): Users & Partial<Passkeys>;

export interface Passkey { id: number; name: string; createdAt: string; lastUsedAt: string | null }
/** createUsers({ passkeys }) adds these. `origin` is the site's own address (https, or localhost). */
export interface Passkeys {
  registrationOptions(userId: number, options: { origin: string }): Record<string, unknown>;
  register(userId: number, response: { clientDataJSON: string; attestationObject: string }, options: { origin: string; name?: string }): Passkey;
  signInOptions(options: { origin: string }): Record<string, unknown>;
  /** The user, or null; an expired challenge throws passkey_expired. */
  signIn(response: { id: string; clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string }, options: { origin: string }): User | null;
  listPasskeys(userId: number): Passkey[];
  removePasskey(userId: number, id: number): boolean;
  /** All of a user's. How many there were. */
  removePasskeys(userId: number): number;
  renamePasskey(userId: number, id: number, name: string): boolean;
}

export interface TokenKind {
  /** What every token of this kind starts with, like "app_": it shows the kind, and no prefix may start another. */
  prefix: string;
  /** When given, every token of this kind has one of these. */
  scopes?: string[];
  /** Defaults for create(): hours until it expires, and how many uses it has (none: no limit). */
  hours?: number | null;
  maxUses?: number | null;
}
export interface TokenInfo {
  id: number; kind: string; name: string; scope: string | null;
  /** What the token is for (a site's id, say), as text. */
  subject: string | null;
  createdAt: string; createdBy: string | null; expiresAt: string | null;
  maxUses: number | null; useCount: number; lastUsedAt: string | null; revokedAt: string | null;
  /** Not revoked, expired or used up. */
  active: boolean;
  /** Every column but the hash, the app's own too. */
  row: Record<string, unknown>;
}
/** Thrown for bad input, with an HTTP status (400, 404) and a code. */
export interface TokenError extends Error {
  status: number;
  code: 'bad_kind' | 'name_missing' | 'name_too_long' | 'bad_scope' | 'bad_hours' | 'bad_max_uses' | 'no_token';
  kinds?: string[]; scopes?: string[]; max?: number;
}
export interface Tokens {
  kinds: Record<string, TokenKind>;
  /** A new token: show `token` once, only its hash is kept. */
  create(token: { kind: string; name: string; scope?: string | null; subject?: string | number | null; hours?: number | null; maxUses?: number | null }, by?: string | null): { token: string; info: TokenInfo };
  /**
   * The token's info, or null (unknown, another kind or scope, revoked, expired, used up). Stamps last used. A scope
   * that is given but undefined fits no token: leave it out for any.
   */
  find(token: string | null | undefined, options: { kind: string; scope?: string | null }): TokenInfo | null;
  /** One use of the token, or null when it has none left. */
  consume(token: string | null | undefined, options: { kind: string; scope?: string | null }): TokenInfo | null;
  /** The token in "Authorization: Bearer <token>", as find() gives it. */
  fromRequest(req: IncomingMessage | { headers: Record<string, unknown> }, options: { kind: string; scope?: string | null }): TokenInfo | null;
  list(options?: { kind?: string; subject?: string | number | null; includeRevoked?: boolean }): TokenInfo[];
  get(id: number): TokenInfo | null;
  revoke(id: number): TokenInfo;
  /** The SHA-256 hex a token is kept as, for moving tokens made before. */
  hashOf(token: string): string;
}
export function createTokens(db: SqliteDatabase, options: { kinds: Record<string, TokenKind>; table?: string; touchEveryMs?: number; now?: () => number }): Tokens;
