import type { IncomingMessage } from 'node:http';

export interface CookieOptions { maxAge?: number | null; sameSite?: 'Strict' | 'Lax' | 'None' | false; secure?: boolean; path?: string; httpOnly?: boolean }
export function parseCookies(req: IncomingMessage | { headers: Record<string, unknown> }): Record<string, string>;
export function cookie(name: string, value: string, options?: CookieOptions): string;
/**
 * Which proxies to believe: false (none), true / 1 / 'all' (one, any address), a number of proxies in a row, or a
 * list of addresses, CIDRs, 'loopback' and 'private' (an array or a comma-separated string).
 */
export type TrustProxy = boolean | number | string | string[] | ProxyTrust;
export interface ProxyTrust { hops: number; trusts(address: string): boolean; headers(req: IncomingMessage): boolean }
export function proxyTrust(spec: TrustProxy): ProxyTrust;
export function isSecure(req: IncomingMessage, options?: { trustProxy?: TrustProxy }): boolean;
export function clientAddress(req: IncomingMessage, options?: { trustProxy?: TrustProxy }): string;
/** clientAddress, with an IPv6 address cut to its /64. */
export function limitKey(req: IncomingMessage, options?: { trustProxy?: TrustProxy }): string;
export function isPrivateHostName(name: string, options?: { hosts?: string[] }): boolean;
export interface RequestCheck { needsLogin?: boolean; hosts?: string[]; trustProxy?: TrustProxy; requireOrigin?: boolean }
export interface Refusal { code: 'unknown_host' | 'bad_origin' | 'cross_site' | 'no_origin'; message: string; host?: string }
/** null when fine, else why the request is refused. */
export function requestRefusal(req: IncomingMessage, options?: RequestCheck): Refusal | null;
/** null when fine, else why the request is refused (requestRefusal's message). */
export function checkRequest(req: IncomingMessage, options?: RequestCheck): string | null;
