# Changelog

## 0.8.0

- `keeperkit/mcp`: `createMcp({ name, version, instructions, tools })`, an MCP server for an app's own tools without
  the SDK. `handle(req, res, { ctx })` is Streamable HTTP (POST, a JSON answer to each request, 202 for
  notifications, 405 for GET and DELETE, 400 for an unknown `MCP-Protocol-Version`, 403 for a foreign Origin);
  `serveStdio()` is the same over stdio; `handleMessage()` for any other transport. A tool's `run(args, ctx)`
  returns text, `{ text, image }` or a whole result, and a throw is an error result the model reads. `tools` can be a
  function of `ctx`, so callers can see fewer tools.
- `keeperkit/oauth`: `createOAuth(db, { issuer, scopes, onAuthorize })`, an OAuth 2.1 authorization server so Claude
  (claude.ai, the apps and Claude Code) can connect as a custom connector, with the app's own sign-in deciding who
  may. The metadata (RFC 9728, RFC 8414), dynamic client registration (RFC 7591, limited per address), client
  metadata documents (CIMD, from `clientMetadataHosts`: claude.ai by default), the code flow with PKCE S256 only,
  `resource` (RFC 8707), refresh tokens that rotate (a used one later ends the grant), revocation (RFC 7009),
  `verify(req)` and the 401 `challenge()`. Grants are listed and revoked (`grants`, `revokeGrant`, `revokeAll`);
  tokens are kept as SHA-256 only.

## 0.7.0

- Passkeys: `createUsers({ passkeys: { name } })` adds `registrationOptions`, `register`, `signInOptions`, `signIn`,
  `listPasskeys`, `removePasskey` and `renamePasskey`. WebAuthn without attestation on `node:crypto` (from
  Tallykeeper's `lib/webauthn.js`, with its tests); discoverable passkeys, one random user handle per user, challenges
  used once. A passkey signs in only a user who is still on. Errors: `passkey_expired`, `passkey_failed`,
  `passkey_taken`. Tallykeeper's `passkeys` table carries over.

## 0.6.0

- `createCheckQueue({ running, waiting, perKey })`: a cap on password checks, 2 at a time, 16 waiting and 2 from one key
  by default. Beyond that a check is refused at once with `busy` (status 503), never held, so nobody is locked out
  longer than the queue takes to drain.
- `createUsers` checks passwords through one (option `checks`, `false` to turn it off). `signInWithPassword(login,
  password, { key })` takes the caller's `limitKey`, and throws `busy` when there is no room: **an app's sign-in route
  should answer it with 503 and "try again in a moment"**. Replaces Panelkeeper's logins one at a time and
  Tallykeeper's limit for all addresses together.

## 0.5.2

- `keeperkit/llm` knows Claude Mythos 5.2 (`claude-mythos-5-2`, short name `mythos`; verified organizations only):
  its prices, and the server-side fallback when it declines.

## 0.5.1

- `keeperkit/llm`, the `api` backend: a schema goes through the SDK's own `transformJSONSchema` before it is sent,
  as the SDK's zod helper does. A schema from `z.toJSONSchema` works now: its integer bounds and other keywords the
  API refuses go into the description, and every object is closed.
- `checkAnswer` reads `anyOf` (zod's nullable objects): a value fits when one of the schemas fits.

## 0.5.0

- `createStoredSessions({ db })`: sessions kept on the server, one per browser, in SQLite or (no db) in memory. The
  cookie holds a random token, the server its SHA-256 with a CSRF token (`csrfMatches`). Signing out (`clear`) ends
  that browser's session only; `list`, `end`, `endAll`, `renew`, `prune`; `onEnd` when one ends; `secure: true`
  forces the Secure flag (a `__Host-` cookie).
- `createUsers({ sessions })` takes them instead of signed cookies. Then a new code or password, turning a user off
  and `signOutEverywhere` end their kept sessions, `fromRequest` gives `user.session` ({ id, csrf, expiresAt }), and
  `renewCookie` renews the same session.

## 0.4.0

- `createTokens(db, { kinds })`: tokens for programs and links (API tokens, share links, enrollment tokens).
  Random, shown once, kept as their SHA-256; with a kind (its prefix), a name, a scope, a subject, an expiry and a
  number of uses. `find`, `fromRequest` (a Bearer header), `consume` (one use; never the last one twice), `list`,
  `get` and `revoke`. Errors carry a `code`. A token made before carries over by its hash.

## 0.3.1

- `trustProxy: 'private'` no longer trusts 100.64.0.0/10 (Tailscale, carrier NAT) or link-local addresses
  (169.254.0.0/16, fe80::/10). A peer there isn't a proxy of the app's, and believing its X-Forwarded-For
  let it choose its own address for the limiter. It is now the same set Familykeeper had.

## 0.3.0

- `keeperkit/http`, behind proxies: `trustProxy` takes a number of proxies, or a list of addresses, CIDRs, `loopback`
  and `private` (an array, or a comma-separated string from the environment). `clientAddress` gives the address the
  nearest untrusted hop wrote. **Changed:** with `trustProxy: true` that's the last X-Forwarded-For entry, not the
  first, which a caller could write themselves to get past the limiter. With a list, X-Forwarded-Proto and -Host
  count only from those proxies.
- `limitKey(req)`: the caller's address for a limiter, an IPv6 one as its /64.
- `requestRefusal(req)`: `{ code, message }` (`cross_site`, `bad_origin`, `unknown_host`, `no_origin`), where
  `checkRequest` gives only the message. `requireOrigin: true` refuses a change without an Origin header.
- `createUsers`: `secretColumns`, the app's own columns left out of `user.row` (familykeeper's calendar key);
  `renewCookie(req)`, a fresh cookie once a session is a day old; errors carry a `code` (and `min`, `max`, `roles`).
- `loadSecret(file)`: the session secret from a file, made the first time (mode 0600).

## 0.2.0

- `createUsers`: setup codes, so no app needs a password hash in a secret. `ensureAdmin({ login, name })` at
  start-up gives a fresh one-time code (24 hours, `setupHours`) while no admin has a password; `add({ …, setup:
  true })` and `issueSetupCode(id)` give one to someone added later or who forgot their password.
  `signInWithSetupCode()` signs them in with `mustSetPassword: true` until `setPassword()`, which retires the code.

## 0.1.0

- `keeperkit/llm`: `createLlm` with the `api`, `claude-code`, `codex`, `gemini`, `command` and `fake` backends; `runToolLoop`; models, prices and costs.
- `keeperkit/auth`: password hashes, personal codes, signed sessions, the limiter, `createUsers` on SQLite.
- `keeperkit/http`: cookies, HTTPS behind a proxy, `checkRequest`.
- TypeScript declarations; `keeperkit password`.
