// The server side of WebAuthn (passkeys), with node:crypto only: enough CBOR
// to read an attestation object and a COSE key, and the checks of
// https://www.w3.org/TR/webauthn-3/#sctn-registering-a-new-credential and
// #sctn-verifying-assertion that matter without attestation ('none').
// From Tallykeeper (lib/webauthn.js), where it signed people in first.

import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  return Buffer.from(s, 'base64url');
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

// A minimal CBOR decoder (RFC 8949): integers, byte and text strings, arrays,
// maps, false/true/null. Returns [value, nextOffset].
function cbor(buf, at = 0, depth = 0) {
  if (depth > 16) throw new Error('CBOR too deep');
  if (at >= buf.length) throw new Error('CBOR ends early');
  const head = buf[at];
  const major = head >> 5;
  const info = head & 31;
  let p = at + 1;
  let n;
  if (info < 24) n = info;
  else if (info === 24) { n = buf.readUInt8(p); p += 1; }
  else if (info === 25) { n = buf.readUInt16BE(p); p += 2; }
  else if (info === 26) { n = buf.readUInt32BE(p); p += 4; }
  else if (info === 27) { const big = buf.readBigUInt64BE(p); p += 8; if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR number too big'); n = Number(big); }
  else throw new Error('CBOR: indefinite lengths are not supported');
  switch (major) {
    case 0: return [n, p];
    case 1: return [-1 - n, p];
    case 2: if (p + n > buf.length) throw new Error('CBOR ends early'); return [buf.subarray(p, p + n), p + n];
    case 3: if (p + n > buf.length) throw new Error('CBOR ends early'); return [buf.toString('utf8', p, p + n), p + n];
    case 4: {
      const out = [];
      for (let i = 0; i < n; i++) { const [v, q] = cbor(buf, p, depth + 1); out.push(v); p = q; }
      return [out, p];
    }
    case 5: {
      const out = new Map();
      for (let i = 0; i < n; i++) {
        const [k, q] = cbor(buf, p, depth + 1);
        const [v, r] = cbor(buf, q, depth + 1);
        out.set(k, v); p = r;
      }
      return [out, p];
    }
    case 7:
      if (info === 20) return [false, p];
      if (info === 21) return [true, p];
      if (info === 22) return [null, p];
      throw new Error('CBOR: unsupported simple value');
    default: throw new Error('CBOR: unsupported type');
  }
}

const ALGS = { [-7]: 'ES256', [-8]: 'EdDSA', [-257]: 'RS256' };

// A COSE_Key (RFC 9053) as a node KeyObject, and its algorithm.
function coseKey(map) {
  if (!(map instanceof Map)) throw new Error('the public key is not a COSE key');
  const kty = map.get(1);
  const alg = map.get(3);
  let jwk;
  if (kty === 2 && alg === -7 && map.get(-1) === 1) jwk = { kty: 'EC', crv: 'P-256', x: b64u(map.get(-2)), y: b64u(map.get(-3)) };
  else if (kty === 1 && alg === -8 && map.get(-1) === 6) jwk = { kty: 'OKP', crv: 'Ed25519', x: b64u(map.get(-2)) };
  else if (kty === 3 && alg === -257) jwk = { kty: 'RSA', n: b64u(map.get(-1)), e: b64u(map.get(-2)) };
  else throw new Error('the passkey uses an algorithm this site does not support');
  return { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), alg };
}

// Authenticator data: the RP ID hash, flags, sign count, and on registration
// the credential's ID and public key.
function authData(buf) {
  if (buf.length < 37) throw new Error('authenticator data too short');
  const flags = buf[32];
  const out = { rpIdHash: buf.subarray(0, 32), up: !!(flags & 1), uv: !!(flags & 4), signCount: buf.readUInt32BE(33) };
  if (flags & 64) {
    if (buf.length < 55) throw new Error('authenticator data too short');
    const len = buf.readUInt16BE(53);
    if (55 + len > buf.length) throw new Error('authenticator data too short');
    out.credId = buf.subarray(55, 55 + len);
    out.publicKey = cbor(buf, 55 + len)[0];
  }
  return out;
}

function checkClient(clientDataJSON, type, { challenge, origin }) {
  let c;
  try { c = JSON.parse(clientDataJSON.toString('utf8')); } catch { throw new Error('bad client data'); }
  if (c.type !== type) throw new Error('wrong ceremony');
  if (typeof c.challenge !== 'string' || c.challenge !== challenge) throw new Error('wrong or expired challenge');
  if (c.origin !== origin) throw new Error(`wrong origin ${c.origin}`);
  if (c.crossOrigin === true) throw new Error('cross-origin use is not allowed');
}

function checkAuthData(ad, rpId) {
  if (!crypto.timingSafeEqual(ad.rpIdHash, sha256(Buffer.from(rpId)))) throw new Error('the passkey is for another site');
  if (!ad.up || !ad.uv) throw new Error('the passkey did not verify the user');
}

// A new passkey from navigator.credentials.create(). Returns what to store:
// { credId (base64url), publicKey (SPKI DER), alg, signCount }.
function verifyRegistration({ clientDataJSON, attestationObject }, { challenge, origin, rpId }) {
  const client = fromB64u(clientDataJSON);
  checkClient(client, 'webauthn.create', { challenge, origin });
  const [att] = cbor(fromB64u(attestationObject));
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) throw new Error('bad attestation object');
  const ad = authData(att.get('authData'));
  checkAuthData(ad, rpId);
  if (!ad.credId || !ad.publicKey) throw new Error('no credential in the attestation');
  const { key, alg } = coseKey(ad.publicKey);
  return { credId: b64u(ad.credId), publicKey: key.export({ type: 'spki', format: 'der' }), alg, signCount: ad.signCount };
}

// A login from navigator.credentials.get(), against the stored passkey.
// Returns the new sign count.
function verifyAssertion({ clientDataJSON, authenticatorData, signature }, stored, { challenge, origin, rpId }) {
  const client = fromB64u(clientDataJSON);
  checkClient(client, 'webauthn.get', { challenge, origin });
  const adBuf = fromB64u(authenticatorData);
  const ad = authData(adBuf);
  checkAuthData(ad, rpId);
  const key = crypto.createPublicKey({ key: Buffer.from(stored.public_key), format: 'der', type: 'spki' });
  const data = Buffer.concat([adBuf, sha256(client)]);
  const sig = fromB64u(signature);
  const ok = stored.alg === -8 ? crypto.verify(null, data, key, sig) : crypto.verify('sha256', data, key, sig);
  if (!ok) throw new Error('bad signature');
  // A counter that doesn't go up (when the authenticator keeps one) means a cloned key.
  if ((ad.signCount || stored.sign_count) && ad.signCount <= stored.sign_count) throw new Error('the passkey\'s counter went back');
  return ad.signCount;
}

function challenge() {
  return b64u(crypto.randomBytes(32));
}

export { cbor, coseKey, authData, verifyRegistration, verifyAssertion, challenge, ALGS, b64u, fromB64u };
