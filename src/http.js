// Small pieces every web app here needs around sign-in, on a plain Node request (http.IncomingMessage;
// with Fastify, pass request.raw):
//
//   parseCookies(req)                       { name: value }
//   cookie(name, value, { maxAge, sameSite, secure, path, httpOnly })   a Set-Cookie value
//   isSecure(req, { trustProxy })           whether the request came over HTTPS
//   clientAddress(req, { trustProxy })      the caller's address, for rate limits
//   isPrivateHostName(name, { hosts })      a name no public website can be served from
//   checkRequest(req, { needsLogin, hosts, trustProxy })   null, or why a request from another website is refused
//   requestRefusal(req, …)                  the same as { code, message }, for an app that words its own
//
// trustProxy says which proxies in front of the app to believe (X-Forwarded-For, -Proto, -Host):
//   false                 none: the headers are ignored
//   true, 1, 'all'        one proxy, whatever its address: the caller is the last X-Forwarded-For entry
//   2, 3 …                that many proxies in a row (a CDN, then Caddy)
//   a list                only these: addresses, CIDRs, 'loopback' and 'private', as an array or a comma-separated
//                         string ('loopback,10.0.0.0/8', from an environment variable). The headers count only when
//                         the request comes from one of them, and the caller is the last X-Forwarded-For entry that
//                         isn't one of them.
// Never the first X-Forwarded-For entry: the caller writes that one themselves.
import net from 'node:net';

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

const headerList = (v) => (Array.isArray(v) ? v.join(',') : String(v || '')).split(',').map((x) => x.trim()).filter(Boolean);
const firstForwarded = (v) => headerList(v)[0] || '';

/** An address as written in a socket or a header, without brackets, a port or "::ffff:" before an IPv4 one. */
function plainAddress(a) {
  let s = String(a || '').trim();
  let m = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (m) s = m[1];
  else if ((m = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(s))) s = m[1];
  m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  return (m ? m[1] : s).toLowerCase();
}

const NAMED = {
  loopback: ['127.0.0.0/8', '::1/128'],
  // a home or office network. Not 100.64.0.0/10 (Tailscale, and carrier NAT) or link-local addresses: a peer there
  // isn't a proxy of the app's, and believing its X-Forwarded-For would let it choose its own address.
  private: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1/128', 'fc00::/7'],
};
const compiled = new Map();

/** trustProxy (see the top of this file) as { headers(req), trusts(address), hops }. Throws on an entry it can't read. */
export function proxyTrust(spec) {
  if (spec && typeof spec === 'object' && !Array.isArray(spec) && spec.trusts) return spec;
  const key = Array.isArray(spec) ? `list:${spec.join(',')}` : `${typeof spec}:${spec}`;
  if (compiled.has(key)) return compiled.get(key);
  let t;
  const s = typeof spec === 'string' ? spec.trim().toLowerCase() : spec;
  if (!s || s === 'none' || s === 'false') t = { forward: false, hops: 0, list: null };
  else if (s === true || s === 'true' || s === 'all') t = { forward: true, hops: 1, list: null };
  else if (typeof s === 'number' || /^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0) throw new Error(`trustProxy: not a number of proxies: ${spec}`);
    t = { forward: n > 0, hops: n, list: null };
  } else {
    const list = new net.BlockList();
    for (const raw of Array.isArray(s) ? s : String(s).split(',')) {
      const e = String(raw).trim().toLowerCase();
      if (!e) continue;
      for (const item of NAMED[e] || [e]) {
        const [addr, bits, extra] = item.split('/');
        const a = plainAddress(addr), v = net.isIP(a);
        if (!v || extra !== undefined || (bits !== undefined && !/^\d+$/.test(bits)) || Number(bits) > (v === 4 ? 32 : 128)) {
          throw new Error(`trustProxy: not an address, a CIDR, "loopback" or "private": ${raw}`);
        }
        if (bits === undefined) list.addAddress(a, v === 4 ? 'ipv4' : 'ipv6');
        else list.addSubnet(a, Number(bits), v === 4 ? 'ipv4' : 'ipv6');
      }
    }
    t = { forward: true, hops: 0, list };
  }
  const trusts = (address) => {
    if (!t.list) return t.forward;
    const a = plainAddress(address), v = net.isIP(a);
    return Boolean(v) && t.list.check(a, v === 4 ? 'ipv4' : 'ipv6');
  };
  const out = {
    hops: t.hops,
    trusts,
    /** Whether this request's X-Forwarded-* headers are to be believed. */
    headers: (req) => t.forward && trusts(req.socket?.remoteAddress),
  };
  if (compiled.size > 100) compiled.clear();
  compiled.set(key, out);
  return out;
}

/**
 * Whether the request came over HTTPS: directly, or through a trusted proxy that says so in X-Forwarded-Proto
 * (trustProxy, true by default: it only decides the cookie's Secure flag). Set it to false when the app is reachable
 * without the proxy, or give the proxy's address.
 */
export function isSecure(req, { trustProxy = true } = {}) {
  if (req.socket?.encrypted) return true;
  return proxyTrust(trustProxy).headers(req) && firstForwarded(req.headers?.['x-forwarded-proto']).toLowerCase() === 'https';
}

/**
 * The caller's address, for rate limits and logs. Without trustProxy (the default), the connection's own address.
 * Behind proxies, the entry the nearest untrusted hop wrote in X-Forwarded-For: see trustProxy at the top.
 */
export function clientAddress(req, { trustProxy = false } = {}) {
  const peer = plainAddress(req.socket?.remoteAddress);
  const t = proxyTrust(trustProxy);
  if (!t.headers(req)) return peer;
  // from the nearest hop outwards. An entry that isn't an address ("unknown") ends it: what stands before it was
  // written further out, by the caller perhaps, so the last hop known is the answer
  const chain = headerList(req.headers?.['x-forwarded-for']).map(plainAddress);
  let last = peer;
  for (let i = chain.length - 1, hop = 1; i >= 0; i--, hop++) {
    if (!net.isIP(chain[i])) return last;
    last = chain[i];
    if (t.hops ? hop >= t.hops : !t.trusts(last)) return last;
  }
  return last;
}

/**
 * A key for rate limits: the caller's address, with an IPv6 one cut to its /64 (one home or one server has a whole
 * /64, so it could otherwise try from a new address each time).
 */
export function limitKey(req, { trustProxy = false } = {}) {
  const a = clientAddress(req, { trustProxy });
  if (net.isIP(a) !== 6) return a;
  const [head, tail = ''] = a.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = a.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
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

const CROSS_SITE = { code: 'cross_site', message: 'Changes from another website are refused.' };

/**
 * Refuses what a page on another website could make a browser send: null when fine, else { code, message }.
 * - Without a login (needsLogin false), any request for a public host name (code "unknown_host", with `host`):
 *   that stops DNS rebinding, where a website's name points at the app's address and the browser takes it for
 *   the same origin.
 * - A change (anything but GET, HEAD, OPTIONS) or a WebSocket (call this in the "upgrade" handler too: a page may open
 *   one to any site, and the browser sends the cookies it has for it) whose Origin isn't this app, or that the browser marks cross-site
 *   ("cross_site"); an Origin that isn't a URL ("bad_origin"). With requireOrigin, a change without an Origin too
 *   ("no_origin"): every browser in use sends one. Behind a trusted proxy (trustProxy, true by default),
 *   X-Forwarded-Host also counts as this app's name.
 */
export function requestRefusal(req, { needsLogin = true, hosts = [], trustProxy = true, requireOrigin = false } = {}) {
  const host = String(req.headers?.host || '').toLowerCase();
  if (!needsLogin && !isPrivateHostName(host, { hosts })) {
    const name = hostName(host);
    return { code: 'unknown_host', host: name, message: `This app doesn't answer to "${name}". Add the name to its hosts setting if it's yours.` };
  }
  const webSocket = headerList(req.headers?.upgrade).some((u) => u.toLowerCase() === 'websocket');
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !webSocket) return null;
  const origin = req.headers?.origin;
  if (origin && origin !== 'null') {
    let o;
    try { o = new URL(origin); } catch { return { code: 'bad_origin', message: 'Bad Origin header.' }; }
    const forwarded = proxyTrust(trustProxy).headers(req) ? firstForwarded(req.headers['x-forwarded-host']).toLowerCase() : '';
    const theirs = o.host.toLowerCase();
    return theirs === host || (forwarded && theirs === forwarded) ? null : { ...CROSS_SITE };
  }
  if (origin === 'null' || req.headers?.['sec-fetch-site'] === 'cross-site') return { ...CROSS_SITE };
  if (requireOrigin) return { code: 'no_origin', message: `A ${webSocket ? 'WebSocket' : 'change'} needs an Origin header.` };
  return null;
}

/** requestRefusal's message, or null: what to answer with a 403. */
export function checkRequest(req, options) {
  return requestRefusal(req, options)?.message ?? null;
}
