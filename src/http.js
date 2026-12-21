// Small pieces every web app here needs around sign-in, on a plain Node request (http.IncomingMessage;
// with Fastify, pass request.raw):
//
//   parseCookies(req)                       { name: value }
//   cookie(name, value, { maxAge, sameSite, secure, path, httpOnly })   a Set-Cookie value
//   isSecure(req, { trustProxy })           whether the request came over HTTPS
//   clientAddress(req, { trustProxy })      the caller's address, for rate limits
//   isPrivateHostName(name, { hosts })      a name no public website can be served from
//   checkRequest(req, { needsLogin, hosts, trustProxy })   null, or why a request from another website is refused

/** The request's cookies as { name: value }. A malformed or repeated cookie keeps its first value. */
export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers?.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** A Set-Cookie header value. maxAge in seconds (0 clears the cookie). HttpOnly unless httpOnly: false. */
export function cookie(name, value, { maxAge = null, sameSite = 'Lax', secure = false, path = '/', httpOnly = true } = {}) {
  if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) throw new Error(`Not a cookie name: ${name}`);
  if (/[\s;,"\\]/.test(String(value))) throw new Error('A cookie value cannot hold spaces, ";", ",", quotes or backslashes.');
  return [`${name}=${value}`, `Path=${path}`, httpOnly && 'HttpOnly', sameSite && `SameSite=${sameSite}`,
    maxAge != null && `Max-Age=${Math.max(0, Math.floor(maxAge))}`, secure && 'Secure'].filter(Boolean).join('; ');
}

const firstForwarded = (v) => String(v || '').split(',')[0].trim();

/**
 * Whether the request came over HTTPS: directly, or (trustProxy, the default) through a proxy that says
 * so in X-Forwarded-Proto. Only set trustProxy: false when the app is reachable without the proxy and
 * a caller could send the header themselves; it only decides the cookie's Secure flag.
 */
export function isSecure(req, { trustProxy = true } = {}) {
  if (req.socket?.encrypted) return true;
  return trustProxy && firstForwarded(req.headers?.['x-forwarded-proto']).toLowerCase() === 'https';
}

/** The caller's address. With trustProxy, the first X-Forwarded-For entry (only behind a proxy you run). */
export function clientAddress(req, { trustProxy = false } = {}) {
  const fwd = trustProxy && firstForwarded(req.headers?.['x-forwarded-for']);
  return fwd || req.socket?.remoteAddress || '';
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const LOCAL_SUFFIX = /\.(local|lan|home|internal|home\.arpa|localhost)$/;
const hostName = (host) => String(host || '').replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1').toLowerCase();

/**
 * Whether a host name is one a page on the internet can't be served from: an IP address, localhost, a
 * one-word name (a NAS on the home network), a name under .local/.lan/.home/.internal/.home.arpa, or one
 * of `hosts`.
 */
export function isPrivateHostName(name, { hosts = [] } = {}) {
  const n = hostName(name);
  if (!n) return false;
  if (LOOPBACK.has(n) || LOCAL_SUFFIX.test(n) || hosts.map((h) => String(h).trim().toLowerCase()).includes(n)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(n) || n.includes(':')) return true;
  return !n.includes('.');
}

const CROSS_SITE = 'Changes from another website are refused.';

/**
 * Refuses what a page on another website could make a browser send. Returns null when fine, else the reason.
 * - Without a login (needsLogin false), any request for a public host name: that stops DNS rebinding, where a
 *   website's name points at the app's address and the browser takes it for the same origin.
 * - A change (anything but GET, HEAD, OPTIONS) whose Origin isn't this app, or that the browser marks cross-site.
 *   Behind a proxy (trustProxy, the default), X-Forwarded-Host also counts as this app's name.
 */
export function checkRequest(req, { needsLogin = true, hosts = [], trustProxy = true } = {}) {
  const host = String(req.headers?.host || '').toLowerCase();
  if (!needsLogin && !isPrivateHostName(host, { hosts })) {
    return `This app doesn't answer to "${hostName(host)}". Add the name to its hosts setting if it's yours.`;
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return null;
  const origin = req.headers?.origin;
  if (origin && origin !== 'null') {
    let o;
    try { o = new URL(origin); } catch { return 'Bad Origin header.'; }
    const forwarded = trustProxy ? firstForwarded(req.headers['x-forwarded-host']).toLowerCase() : '';
    const theirs = o.host.toLowerCase();
    return theirs === host || (forwarded && theirs === forwarded) ? null : CROSS_SITE;
  }
  if (origin === 'null' || req.headers?.['sec-fetch-site'] === 'cross-site') return CROSS_SITE;
  return null;
}
