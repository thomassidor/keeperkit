// Cookies and the checks against requests from other websites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRequest, clientAddress, cookie, isPrivateHostName, isSecure, limitKey, parseCookies, proxyTrust, requestRefusal } from '../src/http.js';

const req = (method, headers = {}, socket = {}) => ({ method, headers, socket });

test('cookies are read and written', () => {
  assert.deepEqual(parseCookies(req('GET', { cookie: 'a=1; b=x=y;  c=; a=2; junk' })), { a: '1', b: 'x=y', c: '' });
  assert.equal(cookie('s', 'v', { maxAge: 60, secure: true }), 's=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure');
  assert.throws(() => cookie('s', 'a;b'), /cookie value/);
});

test('HTTPS and the caller address, directly or through a proxy', () => {
  assert.equal(isSecure(req('GET', {}, { encrypted: true })), true);
  assert.equal(isSecure(req('GET', { 'x-forwarded-proto': 'https, http' })), true);
  assert.equal(isSecure(req('GET', { 'x-forwarded-proto': 'https' }), { trustProxy: false }), false);
  assert.equal(clientAddress(req('GET', { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, { remoteAddress: '10.0.0.1' })), '10.0.0.1');
  // one proxy: the entry it wrote (the last), never the first, which the caller can write themselves
  assert.equal(clientAddress(req('GET', { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, { remoteAddress: '10.0.0.1' }), { trustProxy: true }), '10.0.0.1');
});

test('host names a public website can not have', () => {
  for (const h of ['localhost:8080', '10.1.2.3', '[::1]:80', 'nas', 'box.local', 'x.home.arpa']) assert.equal(isPrivateHostName(h), true, h);
  for (const h of ['example.com', 'evil.example.com:8080']) assert.equal(isPrivateHostName(h), false, h);
  assert.equal(isPrivateHostName('desk.example.com', { hosts: ['desk.example.com'] }), true);
});

test('changes from another website are refused; without a login, so is a public host name', () => {
  assert.equal(checkRequest(req('POST', { host: 'app.example.com', origin: 'https://app.example.com' })), null);
  assert.match(checkRequest(req('POST', { host: 'app.example.com', origin: 'https://evil.example' })), /another website/);
  assert.equal(checkRequest(req('POST', { host: '10.0.0.5:8080', origin: 'https://app.example.com', 'x-forwarded-host': 'app.example.com' })), null);
  assert.match(checkRequest(req('POST', { host: 'app.example.com', 'sec-fetch-site': 'cross-site' })), /another website/);
  assert.match(checkRequest(req('POST', { host: 'app.example.com', origin: 'null' })), /another website/);
  assert.equal(checkRequest(req('GET', { host: 'app.example.com', origin: 'https://evil.example' })), null, 'reading is fine');
  assert.match(checkRequest(req('GET', { host: 'rebound.example.com' }), { needsLogin: false }), /doesn't answer to "rebound.example.com"/);
  assert.equal(checkRequest(req('GET', { host: 'nas:8080' }), { needsLogin: false }), null);
});

test('trusted proxies: a number of hops or a list, and the caller is never the entry they wrote themselves', () => {
  const via = (xff, peer, extra = {}) => req('POST', { 'x-forwarded-for': xff, ...extra }, { remoteAddress: peer });
  // a caller who sends "X-Forwarded-For: 6.6.6.6" to Caddy, which appends their real address
  const spoofed = via('6.6.6.6, 1.2.3.4', '::ffff:127.0.0.1');
  assert.equal(clientAddress(spoofed), '127.0.0.1', 'no trust: the connection');
  assert.equal(clientAddress(spoofed, { trustProxy: true }), '1.2.3.4');
  assert.equal(clientAddress(spoofed, { trustProxy: 'loopback' }), '1.2.3.4');
  assert.equal(clientAddress(spoofed, { trustProxy: ['private'] }), '1.2.3.4');
  // a Tailscale peer or a link-local one is no proxy, even with "private"
  for (const peer of ['100.101.102.103', '169.254.1.1', 'fe80::1']) assert.equal(clientAddress(via('6.6.6.6', peer), { trustProxy: 'private' }), peer);
  // a CDN, then Caddy
  assert.equal(clientAddress(via('6.6.6.6, 1.2.3.4, 198.51.100.7', '127.0.0.1'), { trustProxy: 2 }), '1.2.3.4');
  assert.equal(clientAddress(via('6.6.6.6, 1.2.3.4, 10.0.0.2', '127.0.0.1'), { trustProxy: 'loopback, 10.0.0.0/8' }), '1.2.3.4');
  // a list: headers from anyone else are ignored, X-Forwarded-Proto and -Host too
  const direct = via('1.2.3.4', '203.0.113.9', { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'app.example.com', host: '203.0.113.5', origin: 'https://app.example.com' });
  assert.equal(clientAddress(direct, { trustProxy: 'loopback' }), '203.0.113.9');
  assert.equal(isSecure(direct, { trustProxy: 'loopback' }), false);
  assert.equal(isSecure(direct), true, 'true still believes any proxy');
  assert.match(checkRequest(direct, { trustProxy: 'loopback' }), /another website/);
  assert.equal(checkRequest(direct), null);
  // all entries trusted: the first; no header or garbage: the connection
  assert.equal(clientAddress(via('10.0.0.3, 10.0.0.2', '127.0.0.1'), { trustProxy: 'private' }), '10.0.0.3');
  assert.equal(clientAddress(via('', '127.0.0.1'), { trustProxy: true }), '127.0.0.1');
  assert.equal(clientAddress(via('unknown, [2001:db8::7]:443', '127.0.0.1'), { trustProxy: true }), '2001:db8::7');
  assert.equal(clientAddress(via('9.9.9.9:5555', '127.0.0.1'), { trustProxy: 1 }), '9.9.9.9');
  assert.equal(clientAddress(spoofed, { trustProxy: 0 }), '127.0.0.1');
  assert.equal(clientAddress(spoofed, { trustProxy: 'none' }), '127.0.0.1');
  assert.throws(() => proxyTrust('lopback'), /not an address/);
  assert.throws(() => proxyTrust(['10.0.0.0/33']), /not an address/);
});

test('limitKey: an IPv6 caller counts as their /64', () => {
  const at = (a) => req('POST', {}, { remoteAddress: a });
  assert.equal(limitKey(at('2001:db8:abcd:12:1::5')), '2001:db8:abcd:12::/64');
  assert.equal(limitKey(at('2001:db8:abcd:12:ffff:1:2:3')), '2001:db8:abcd:12::/64');
  assert.equal(limitKey(at('2001:db8::1')), '2001:db8:0:0::/64');
  assert.equal(limitKey(at('::ffff:192.0.2.1')), '192.0.2.1');
  assert.equal(limitKey(req('POST', { 'x-forwarded-for': '2001:db8:1:2::9' }, { remoteAddress: '127.0.0.1' }), { trustProxy: true }), '2001:db8:1:2::/64');
});

test("requestRefusal: a code to word an app's own message by, and requireOrigin", () => {
  assert.deepEqual(requestRefusal(req('POST', { host: 'app.example.com', origin: 'https://evil.example' })),
    { code: 'cross_site', message: 'Changes from another website are refused.' });
  assert.equal(requestRefusal(req('POST', { host: 'app.example.com', origin: '::' })).code, 'bad_origin');
  const r = requestRefusal(req('GET', { host: 'rebound.example.com' }), { needsLogin: false });
  assert.equal(r.code, 'unknown_host');
  assert.equal(r.host, 'rebound.example.com');
  assert.equal(requestRefusal(req('POST', { host: 'app.example.com' })), null, 'no Origin passes by default');
  assert.equal(requestRefusal(req('POST', { host: 'app.example.com' }), { requireOrigin: true }).code, 'no_origin');
  assert.equal(requestRefusal(req('GET', { host: 'app.example.com' }), { requireOrigin: true }), null);
});
