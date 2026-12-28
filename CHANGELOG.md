# Changelog

## 0.12.0

The tool loop runs on the Claude Code CLI too, on the user's own Claude plan. An app needs no change: without `backend`,
`runToolLoop` works as before.

- `keeperkit/llm`:
  - `runToolLoop({ backend: 'claude-code' })`: the CLI runs the loop on its own login and reaches only the app's tools,
    over an MCP server on `127.0.0.1` that lasts as long as the run. `isFinished`, `shouldStop`, `onTurn`, `signal`,
    `maxTurns` and the outcomes work as on the API. The run ends as an `error` if the CLI offers a tool that isn't the
    app's. However it ends, the CLI is ended, the server closed and its files deleted. New options: `command`,
    `configDir`, `ignoreApiKeys`, `timeoutSeconds`, `toolTimeoutSeconds`, `concurrency` and `name`. What only the API has
    (`serverTools`, `tokenBudget`, `messages` and the like) is refused by name. Tested with Claude Code 2.1.358.
  - `runToolLoop({ backend: 'fake', script })`: the loop on a script of answers, for tests and demos. The tools really
    run.
  - The loop's result has `errorCode` (an `LlmError` code when the outcome is `error`, else null), on every backend. On
    `claude-code` and `fake` also `rateLimit`: the plan's limits as the CLI last reported them. On `claude-code` also
    `cliVersion`.
  - A new error code, `usage_limit`: Claude Code's plan limit is reached, or the account is out of credit. `ask()` on
    `claude-code` throws it too, where it threw `failed` or `not_signed_in` before.
  - `ignoreApiKeys` for `claude-code`: `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` in the environment are left out, so
    the CLI uses its plan login.
  - A CLI that is stopped (a timeout, the signal) is ended together with what it started. On Windows a CLI behind a
    `.cmd` could live on before.
- `keeperkit/mcp`: a tool gets what the client sent along with the call (`_meta`) as `ctx.meta`.
- CI also runs on macOS.

## 0.11.0

Sign-in: a session in use ends after a year. And the security review's other judgement calls. An app needs no change for
them, but its users and clients may notice the ones in bold.

- `keeperkit/auth`:
  - **A session in use ends a year after signing in**: `renewCookie` renews it no further (`createUsers({ maxDays })`, 365;
    `null` for no end, as before). For signed cookies the year counts from the last renewal before this version. A renewed
    cookie also holds when the session began. Older versions don't read it, so going back to one signs those people out.
    `days` over `maxDays` counts as `maxDays`.
  - `setPassword(id, password, { removePasskeys: true })` and `removePasskeys(userId)`. Without the option a new password
    leaves the passkeys working, as before.
  - Passkeys: starting many sign-ins keeps no one else's out. A challenge to sign in is signed, not kept in memory.
  - `createTokens`: a `scope` that is given but `undefined` fits no token in `find`, `fromRequest` and `consume`. Before, a
    typo in the app meant any scope.
  - `sessions.list()` leaves out the sessions' CSRF tokens.
  - `createSessions`: `issue` takes `start`, and `read` gives it back, for an app that renews the cookies itself.
- `keeperkit/oauth`:
  - **A client that asks only for scopes that don't exist gets `invalid_scope`.** Before, the consent page offered all of
    them. Naming none still asks for all, and an unknown one beside a known one is left out.
  - `verify(req, { scope })` with a scope that is `undefined` or empty lets no one in.
  - `grantDays`: the longest a grant lasts, however often it is refreshed. Not set by default.
- `keeperkit/http`: `checkRequest` and `requestRefusal` refuse a WebSocket from another website, as they do a change. An app
  calls them in its `upgrade` handler.
- `keeperkit/mcp`: a batch has at most 100 messages, and 4 of them run at a time.
- `keeperkit/llm` on Windows: a command given by its name is looked for on `PATH` only, no longer in the app's current
  folder first. One that is there needs its path (`.\tool`).

## 0.10.0

Sign-in: a limit on guessing at each account, and stronger password hashes. What an app changes is in the README, under
"Moving an app to 0.10.0".

- `keeperkit/auth`: **`createSignInLimit`**, the limit on guessing for a sign-in route, by address and by account. **An
  app changes its sign-in route to get it**: `signIns.run(req, login, check)` takes the place of `limiter.wait`, `fail`
  and `ok`, and gives a cookie to send with the session's.
  - A right sign-in forgets only the wrong tries at that same account. With `limiter.ok(ip)`, someone with an account
    could sign in between guesses at another one and never wait.
  - Guesses at one account are slowed wherever they come from: 20, then one every 30 seconds. Browsers and addresses
    that signed in to it before aren't held up by strangers' tries, and no account is ever locked.
  - `signIns.remember(req, login)` makes the browser known after a passkey sign-in.
- `createLimiter`: `fail(key, part)` and `ok(key, part)`, to forget the wrong tries at one thing only. Without `part` it
  works as before.
- **Stronger password hashes**: scrypt with N=2^15, r=8, p=3 (p was 1), one of the settings OWASP advises.
  - Every hash made before keeps working. `createUsers` makes it again at the person's next right sign-in. **A hash in an
    app's config stays as it is** until someone makes a new one with `npx keeperkit password`.
  - A check takes three times as long (0.5 s on a small home server, was 0.18) and the same 32 MiB. The cap stays at 2 at
    a time and 16 waiting, so a flood takes no more CPU or memory than before, but a full queue takes longer to drain
    (4.6 s there, was 1.7).
  - A wrong password for an old hash takes as long as a login name nobody has, so the time doesn't tell which accounts
    exist.
  - `needsRehash` compares the work (N * r * p), so a hash with N=2^17 and p=1 isn't taken for a weak one.
  - An app's test that expects `scrypt:32768:8:1:` changes to `scrypt:32768:8:3:`.

## 0.9.1

Fixes from a security review.

- `keeperkit/llm`, the CLI backends (**worth updating to soon** for an app that uses them):
  - Claude Code and Codex start with fewer of their own features on: a call is a prompt in and an answer out.
  - Codex with a `configDir`: `OPENAI_API_KEY` and `CODEX_API_KEY` in the environment are left out, as the README says.
- `keeperkit/oauth`:
  - Registrations sent all at once from one address count towards `registrationsPerHour`. Before, each saw the count
    from before the others, so one address could fill all the places for clients.
  - `approve(id, { scopes })` takes one string too, as a form sends one ticked box: whole names, with spaces between.
    Before, `'read_all'` also allowed a scope named `read`, and an empty string allowed everything asked for.
- `keeperkit/auth`:
  - **`createUsers` with `sessions` (stored ones) also needs a `secret`** of at least 16 characters: it is the key of the
    code lookups. Without one they were made with a key anyone can guess.
  - The limiter goes through its keys at most once a minute. With over 10,000 addresses it did so on every wrong try.
- `keeperkit/http`: an `X-Forwarded-For` entry that isn't an address ends the chain, so `clientAddress` and `limitKey`
  give the last hop known and not something the caller may have written.

## 0.9.0

Fixes from a review of the whole kit. **Worth updating to soon** for an app with passwords or `keeperkit/oauth`.

- Sign-in:
  - A password changed while a sign-in with the old one waited no longer lets it in, and making an old hash again never
    overwrites a newer password.
  - A new setup code ends a session that began with an earlier one. **Setup sessions from before this version end**: the
    person uses their code again.
  - Every password hash made at sign-in counts towards the cap. Hashes with a key of another length than 32 bytes are
    checked. A role or kind of token named like `constructor` is refused. Signed cookies work for any fraction of a day.
- `keeperkit/oauth`:
  - A request for `//` no longer throws, nor does a caller who hangs up halfway through a body.
  - Waiting sign-ins take no room on the server, so a flood of them keeps nobody out. **A request's `id` is longer now**
    (often 700 characters).
  - The registration limit counts an IPv6 address as its /64. When the clients are full, the ones nobody ever allowed go
    after an hour, whatever they sent to the token endpoint.
  - `revokeAll` also ends codes not exchanged yet. Tokens refresh while a client's metadata can't be fetched.
    `clientMetadataHosts: '*'` leaves out addresses and local names.
- `keeperkit/mcp` and `keeperkit/oauth`: `handle(…, { body })` takes a body a framework has read already (Fastify).
  Without it they answer 500 instead of never. A body far over the limit no longer leaves a call waiting.
- `keeperkit/llm`:
  - Letters like æ, ø and å stay whole in long answers from a CLI. A timeout or `signal` answers at once, and a signal
    aborted before the call starts nothing. CLIs run in an empty folder of the user's own instead of the shared temp folder.
  - An answer without JSON is asked for once more, like one that doesn't fit. **`checkAnswer` also checks `const`, number
    bounds, `$ref`, `oneOf`, `allOf` and `additionalProperties` schemas**, so an answer that passed before may be asked for again.
  - Codex: a null the schema allows stays, optional `anyOf` and nested schemas get a valid strict form, and `effort` is
    passed on. A request's own `effort` counts for Claude Code too.
  - Costs: Haiku's prices for prompts over 100,000 tokens, the prices of older models (a fallback's), and models that
    declined before the fallback, when billed. `costOf` is for one request; `costByModel` for sums. Errors have `costUsd`.
  - `runToolLoop`: a full context window is `cut_off`, not `done`; the signal is `stopped` during a request too; an error
    from the app's own functions keeps its message; `turns` is the number of answers, however the loop ended.
  - `status()` on the API looks where the login is on Windows, and in `ANTHROPIC_CONFIG_DIR`.
- Types: `BACKENDS`, `CLIS`, `onPath`, and the codes `busy` and `passkey_*`.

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
