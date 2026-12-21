import type { IncomingMessage } from 'node:http';

export interface CookieOptions { maxAge?: number | null; sameSite?: 'Strict' | 'Lax' | 'None' | false; secure?: boolean; path?: string; httpOnly?: boolean }
export function parseCookies(req: IncomingMessage | { headers: Record<string, unknown> }): Record<string, string>;
export function cookie(name: string, value: string, options?: CookieOptions): string;
export function isSecure(req: IncomingMessage, options?: { trustProxy?: boolean }): boolean;
export function clientAddress(req: IncomingMessage, options?: { trustProxy?: boolean }): string;
export function isPrivateHostName(name: string, options?: { hosts?: string[] }): boolean;
/** null when fine, else why the request is refused. */
export function checkRequest(req: IncomingMessage, options?: { needsLogin?: boolean; hosts?: string[]; trustProxy?: boolean }): string | null;
