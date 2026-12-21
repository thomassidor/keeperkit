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
  /** A Set-Cookie value. */
  issue(req: IncomingMessage, session: { subject: string; version?: number; days?: number }): string;
  read(req: IncomingMessage): { subject: string; version: number; expires: number } | null;
  clear(req: IncomingMessage): string;
}
export function createSessions(options: { secret: string; cookieName?: string; days?: number; sameSite?: 'Strict' | 'Lax' | 'None'; trustProxy?: TrustProxy }): Sessions;

export interface Limiter { wait(key: string): number; fail(key: string): void; ok(key: string): void }
export function createLimiter(options?: { max?: number; windowMs?: number; backoffMs?: number; maxDelayMs?: number; now?: () => number }): Limiter;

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
  /** Every column but the secret ones, the app's own columns too. */
  row: Record<string, unknown>;
}
/** Thrown for bad input, with an HTTP status (400, 404, 409) and a code to word an app's own message by. */
export interface UserError extends Error {
  status: number;
  code: 'no_user' | 'name_missing' | 'name_too_long' | 'bad_role' | 'bad_login' | 'login_taken' | 'login_missing' | 'password_too_short' | 'setup_expired';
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
  setPassword(id: number, password: string | null): Promise<User>;
  update(id: number, patch: { name?: string; role?: string; note?: string | null; login?: string | null }): { before: User; after: User };
  setDisabled(id: number, disabled: boolean): User;
  signOutEverywhere(id: number): User;
  get(id: number): User | null;
  list(): User[];
  countAtLeast(role: string): number;
  actorName(actor: string): string;
  signInWithCode(code: string): Promise<User | null>;
  signInWithPassword(login: string, password: string): Promise<User | null>;
  /** A Set-Cookie value. */
  cookieFor(req: IncomingMessage, user: { id: number }): string;
  clearCookie(req: IncomingMessage): string;
  /** A fresh Set-Cookie value when the request's session was issued more than afterDays (1) ago, else null. */
  renewCookie(req: IncomingMessage, options?: { afterDays?: number }): string | null;
  fromRequest(req: IncomingMessage): User | null;
}
export function createUsers(db: SqliteDatabase, options: {
  secret: string; roles?: string[]; table?: string; cookieName?: string; days?: number | Record<string, number>;
  sameSite?: 'Strict' | 'Lax' | 'None'; trustProxy?: TrustProxy; minPasswordLength?: number;
  /** The app's own columns that must never be shown (left out of user.row), e.g. a calendar link's key. */
  secretColumns?: string[];
  /** How long a setup code lasts (24). */
  setupHours?: number;
}): Users;
