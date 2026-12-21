// Cookies and the checks against requests from other websites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRequest, clientAddress, cookie, isPrivateHostName, isSecure, parseCookies } from '../src/http.js';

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
  assert.equal(clientAddress(req('GET', { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, { remoteAddress: '10.0.0.1' }), { trustProxy: true }), '1.2.3.4');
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
