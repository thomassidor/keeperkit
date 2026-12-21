# keeperkit

Shared building blocks for small self-hosted Node apps, so each app doesn't write them again:

- **`keeperkit/llm`**: ask a model for an answer held to a JSON schema, on the Claude API or through a coding-agent CLI (Claude Code, Codex, Gemini, or a command of your own); a tool loop on the Claude API with budgets, caching and context clearing; model ids, prices and costs in one place.
- **`keeperkit/auth`**: password hashes, personal sign-in codes, signed session cookies or sessions kept on the server, a limit on wrong tries, users with roles in SQLite, and tokens for programs and links (API tokens, share links, enrollment).
- **`keeperkit/http`**: cookies, HTTPS behind a proxy, and the checks that refuse requests from other websites.
- **`keeperkit/mcp`** and **`keeperkit/oauth`**: an app's own tools as an MCP server, over HTTP or stdio, and the OAuth
  sign-in that lets Claude (claude.ai, the apps, Claude Code) connect to it as a custom connector.

No runtime dependencies. ESM without top-level await (so `require()` works on Node 22.12+), with TypeScript declarations. Node 22.13 or later.

## Installing

From a tag on GitHub, as its tarball:

```json
"dependencies": { "keeperkit": "https://github.com/thomassidor/keeperkit/archive/refs/tags/v0.5.1.tar.gz" }
```

A tarball needs neither git nor credentials: `npm ci` works in a slim Docker image and on a PC without git.
(`github:thomassidor/keeperkit#v0.5.1` works too, but the lockfile then records `git+ssh`, which fails without
an SSH key.)

For the Claude API backend and the tool loop, the app also installs `@anthropic-ai/sdk` (an optional peer dependency). The CLI backends need only the CLI.

## `keeperkit/llm`

```js
import { createLlm, LlmError } from 'keeperkit/llm';

const llm = createLlm({ backend: 'api', model: 'claude-opus-5-5', effort: 'high' });
const schema = { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string' } } };
const { data, usage, costUsd } = await llm.ask({
  system: 'You name photos.',
  prompt: 'A title for this photo.',
  images: [{ mediaType: 'image/jpeg', buffer: jpegBytes }],
  schema,
});
```

| Backend | Runs on | Schema | Images |
|---|---|---|---|
| `api` | `@anthropic-ai/sdk`: an API key, or `ant auth login` | structured output | yes |
| `claude-code` | the `claude` CLI's own login (a Claude plan) | `--json-schema` | yes (stream-json) |
| `codex` | the Codex CLI's login | `--output-schema` (strict form) | yes (`--image`) |
| `gemini` | Gemini CLI | in the prompt, checked here | no |
| `command` | a command of yours: prompt on stdin, JSON on stdout; `KEEPERKIT_SCHEMA`, `KEEPERKIT_MODEL`, `KEEPERKIT_IMAGES` in its environment | in the prompt, checked here | as files |
| `fake` | canned answers (`answer`: a value, a list, or a function) for tests and demos | checked here | yes |

- **Options:** `model` and `effort` for every backend.
  - `api`: `client` (an `Anthropic` client of your own: a key, `maxRetries`, a proxy), `maxTokens` (32000) and `fallback` (on: the server-side fallback on models that have one).
  - CLIs: `command`, `configDir` (a login of its own: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`; keys in the environment are then left out), `timeoutSeconds` (600) and `name` (for temp folders).
  - `command`: also `args`, plus `schemaEnv`, `modelEnv` and `imagesEnv` to rename its environment variables.
- **Answers:** every answer with a schema is checked against it. One that doesn't fit is asked for once more, with what was wrong (`retries`). `ask()` resolves `{ data, text, model, usage, costUsd, tries }`. Without a schema, `data` is null and `text` holds the answer.
- **Errors** are `LlmError` with a `code`: `not_installed`, `not_signed_in`, `refused`, `cut_off`, `bad_answer`, `timeout` or `failed`.
- **`llm.status()`** says who the backend is signed in as (`{ loggedIn, who }`), for a settings page, and `llm.signInHint()` says how to sign in.
- **On the API**, a call is one streamed request with adaptive thinking, the effort given, and the answer held to the schema through `output_config.format`, not forced tool use, which current models refuse. The schema goes through the SDK's own `transformJSONSchema` first, so one from zod (`z.toJSONSchema`) works: what the API can't hold to, like a number's bounds, goes into the description. The SDK retries 429s and 5xx itself (`maxRetries`, 2 by default). Pass a `client` for more retries.

### The tool loop

```js
import { runToolLoop } from 'keeperkit/llm';

const r = await runToolLoop({
  model: 'claude-opus-5-5', system, prompt: brief, effort: 'high', tokenBudget: 300000,
  tools: [{ name: 'record_finding', description: '…', input_schema: { … }, run: async (input) => 'Recorded.' }],
  serverTools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 15, blocked_domains: [...] }],
  isFinished: (call, result) => call.name === 'finish_task' && !result.isError,
  shouldStop: ({ costUsd }) => (costUsd >= 3 ? 'the task budget of $3 is used up' : null),
  onTurn: ({ messages, costUsd }) => save(messages, costUsd),
});
// r.outcome: finished | done | stopped | refused | cut_off | max_turns | error; r.usage, r.byModel, r.costUsd, r.messages
```

- **Each turn:**
  - One cache breakpoint sits on the newest block.
  - Old tool results are cleared on the server once the context passes 100,000 tokens, keeping the newest 4 and clearing at least 30,000 (`contextClearing`, or `false`).
  - A task budget of 20,000 tokens or more is sent as `task_budget`.
  - Models that have the server-side fallback use it.
- **Tools:** a `run()` returns text or `{ text, image, isError }`, and one that throws becomes an error result. An unknown tool gets an error result too. `request` adds fields of your own to every request.

### Models and costs

`MODELS` lists each model's id, short name, price and whether it has a fallback. `resolveModel('opus')` gives `claude-opus-5-5`, and `aliasOf()` goes the other way. `costOf(usage, model)` gives USD at list prices (an unknown model costs as Opus), and `addUsage()` and `costByModel()` sum usage. When a model comes or goes, update `src/llm/models.js` and release.

## `keeperkit/auth`

```js
import { DatabaseSync } from 'node:sqlite';
import { createUsers, createLimiter, loadSecret } from 'keeperkit/auth';
import { checkRequest, limitKey } from 'keeperkit/http';

const trustProxy = process.env.APP_TRUST_PROXY || 'loopback';   // Caddy on the same box
const users = createUsers(new DatabaseSync('app.db'), {
  secret: process.env.APP_SECRET || loadSecret('data/session.secret'),   // made the first time
  roles: ['viewer', 'contributor', 'admin'], // rising order
  cookieName: 'app_session',
  days: { viewer: 90, admin: 30 },          // or one number
  trustProxy,
  secretColumns: ['calendar_key'],          // the app's own columns that are never shown
});
const { user, code } = await users.add({ name: 'Ada', role: 'admin' });                       // a personal code
await users.add({ name: 'Bo', login: 'bo@example.com', password: 'a long password', role: 'viewer' });

// sign-in route
const limiter = createLimiter();
const ip = limitKey(req, { trustProxy });     // the caller's address (an IPv6 one as its /64)
if (limiter.wait(ip)) return send(429);
const who = await users.signInWithPassword(login, password, { key: ip });   // or signInWithCode(code); busy: 503
if (!who) { limiter.fail(ip); return send(401); }
limiter.ok(ip);
res.setHeader('Set-Cookie', users.cookieFor(req, who));

// every request
const refused = checkRequest(req, { trustProxy });   // requests from another website
const me = users.fromRequest(req);          // the user, or null; me.row has the app's own columns
const renewed = me && users.renewCookie(req);       // a fresh cookie once a day, so a session in use doesn't end
if (renewed) res.setHeader('Set-Cookie', renewed);
```

- **Users** sign in with a personal code, a login name and password, or both.
  - A new code or password, or turning a user off, ends every session they had (the session version).
  - A new role counts on the next request.
  - Users are never deleted, so a change log can always name who made a change (`actor` is `user:<id>`, and `actorName()` gives the name).
- **The table** (`users` by default) is created if missing, and missing columns are added to an existing one. An app's own columns are left alone and come back in `user.row`, except those in `secretColumns`. It works with `node:sqlite` and with `better-sqlite3`.
- **Errors** for bad input carry an HTTP `status` and a `code` to word the app's own message by: `no_user`, `name_missing`, `name_too_long` (`max`), `bad_role` (`roles`), `bad_login`, `login_taken`, `login_missing`, `password_too_short` (`min`), `setup_expired` or `busy` (503, too many sign-ins at once). The `message` is English.
- **Password checks take turns**, so guesses sent all at once (from many addresses) can't run the server out of memory or CPU: 2 at a time, 16 waiting, at most 2 from one `key` (the caller's `limitKey`; without one a check counts only towards the totals). Beyond that `signInWithPassword` throws `busy` (status 503) at once: tell the person to try again in a moment. Nobody is locked out for longer than the queue takes to drain. `checks: createCheckQueue({ running, waiting, perKey })` sets other numbers, and an app that checks passwords itself (`checkPassword`) can use one too; `checks: false` turns the cap off.
- **Sessions** last `days` from sign-in. `renewCookie(req)` gives a fresh cookie once the session is a day old (`afterDays`), so one in use doesn't end on a fixed date.
- **The secret** signs the cookies and the code lookups. `loadSecret(file)` reads it, or makes it the first time (mode 0600). A broken file is an error, never replaced: a new secret signs everyone out and makes every personal code stop working.
- **familykeeper's** users, codes and session cookies carry over unchanged with the same secret and cookie name. The tests show it.
- **Behind a proxy**, `trustProxy` says which one to believe (X-Forwarded-For, -Proto and -Host):
  - `false`: none. The default for `clientAddress` and `limitKey`.
  - `true`, `1` or `'all'`: one proxy at any address. The default for `checkRequest` and the cookie's Secure flag, where a lie does no harm.
  - `2`, `3` …: that many proxies in a row (a CDN, then Caddy).
  - A list of addresses, CIDRs, `loopback` and `private`, as an array or a comma-separated string (`'loopback,10.0.0.0/8'`, from the environment): the headers count only from those. `private` is 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, ::1 and fc00::/7, not Tailscale's 100.64.0.0/10 or link-local addresses.

  The caller is the address the nearest untrusted hop wrote, never the first X-Forwarded-For entry, which the caller writes themselves. `requestRefusal()` gives `{ code, message }` where `checkRequest()` gives the message (`cross_site`, `bad_origin`, `unknown_host`, `no_origin`). `requireOrigin: true` also refuses a change without an Origin header.
- **The pieces** work on their own too:
  - `hashPassword` and `checkPassword`: scrypt, written `scrypt:N:r:p:salt:key`. Older hashes in base64 or with `$` still read, and `needsRehash` flags weak ones.
  - `makeCode` and `normalizeCode` for personal codes.
  - `createSessions` for signed cookies with a version and no server state.
  - `createLimiter` for the wait after wrong tries.
  - `createCheckQueue` for the cap on password checks.
- **`npx keeperkit password`** prints a password's hash for an app's config. It reads the password at a prompt or one line on stdin, never as an argument.

### Passkeys

`createUsers(db, { passkeys: { name: 'Tallykeeper' } })` lets users sign in with passkeys, beside their code or password. They're discoverable, so signing in needs no login name: the browser offers the passkeys it has for the site.

```js
const origin = 'https://stats.example';   // the site's own address, never a header taken as it is

// adding one, signed in: POST /passkeys/options, then POST /passkeys with what the browser made
res.json(users.registrationOptions(me.id, { origin }));            // → navigator.credentials.create({ publicKey })
users.register(me.id, body, { origin, name: 'Laptop' });           // passkey_expired, passkey_failed, passkey_taken

// signing in: POST /login/passkey/options (rate-limit it per address), then POST /login/passkey
res.json(users.signInOptions({ origin }));                         // → navigator.credentials.get({ publicKey })
const who = users.signIn(body, { origin });                        // the user, or null; then cookieFor(req, who)
```

- **The checks** are WebAuthn's without attestation: ES256, EdDSA and RS256 keys, the origin and site, user verification, the challenge (used once, 5 minutes, kept in memory) and a sign counter that may not go back. `node:crypto` only.
- **A passkey signs in only a user who is still on.** Turning a user off, or `signOutEverywhere`, ends their sessions as before; removing a passkey (`removePasskey`) stops it signing in. Adding or removing one ends no session.
- **Each user has one random user handle** for all their passkeys, never their id or name, which the authenticator keeps.
- `listPasskeys(userId)` and `renamePasskey()` are for the account page. The table is `passkeys` (`passkeys: { table }`); Tallykeeper's carries over, with `user_handle` set to the handles its passkeys were made with.

### Sessions kept on the server

Signed cookies keep nothing on the server: a restart signs no one out, but signing out on one browser can only end
every session of that user. With `createStoredSessions`, each browser has a session of its own, kept in SQLite (or
in memory, when a restart may sign everyone out), with a CSRF token:

```js
import { createStoredSessions, createUsers } from 'keeperkit/auth';

const sessions = createStoredSessions({ db, cookieName: 'app_session', onEnd: (s, why) => closeStreams(s.id) });
const users = createUsers(db, { secret, sessions, … });   // the same sign-in as before
const me = users.fromRequest(req);           // me.session: { id, csrf, expiresAt }
sessions.csrfMatches(me.session, body._csrf);
res.setHeader('Set-Cookie', users.clearCookie(req));     // signs out this browser only
sessions.list(`u${me.id}`);                  // where they're signed in; sessions.end(id) ends one
```

- **The cookie** holds a random token; the server keeps its SHA-256 (the session's `id`), the subject, the user's
  session version, a CSRF token, when it was made, last seen and ends, and the browser's User-Agent.
- **With `createUsers`**, a new code or password, turning a user off and `signOutEverywhere` end their kept
  sessions (so `onEnd` runs), and `renewCookie` gives the same session more days.
- **On its own**, `issue`, `read` and `clear` are those of `createSessions`. `secure: true` forces the Secure flag,
  for a `__Host-` cookie name. Expired sessions are removed as new ones start, at most every ten minutes, or with
  `prune()`.

### Tokens for programs and links

For what signs in without a person: an API token for a script, a share link, a live feed, an enrollment token
for a device. A token is random (32 bytes), shown once, and kept as its SHA-256 only.

```js
import { createTokens } from 'keeperkit/auth';

const tokens = createTokens(db, { kinds: {
  api: { prefix: 'app_api_', scopes: ['read', 'write'] },  // each of these has one of the scopes
  share: { prefix: 'app_share_' },
  enroll: { prefix: 'app_enr_', hours: 24, maxUses: 1 },  // defaults for this kind
} });
const { token, info } = tokens.create({ kind: 'share', name: 'For the board', subject: site.id }, me.actor);   // show token once
tokens.fromRequest(req, { kind: 'api', scope: 'read' });   // Authorization: Bearer app_api_…, or null
tokens.find(linkToken, { kind: 'share' })?.subject;        // the site a share link shows
tokens.consume(enrollToken, { kind: 'enroll' });           // one use, or null when none is left
tokens.list({ kind: 'share', subject: site.id });          // for a settings page; never the hashes
tokens.revoke(info.id);
```

- **A token** has a kind, a name, a scope, a subject (what it is for, as text), an expiry, a number of uses, and when
  it was last used (stamped at most once a minute). `find` gives null for one that is unknown, of another kind or
  scope, revoked, expired or used up. `consume` takes one use, and two requests can't both take the last one.
- **The table** (`tokens` by default, or `table`) is created if missing, like the users table: an app's own columns
  are left alone and come back in `info.row`. A token made before carries over by copying its SHA-256 hex
  (`hashOf`).
- **Errors** carry a `code`: `bad_kind`, `name_missing`, `name_too_long`, `bad_scope`, `bad_hours`, `bad_max_uses` or
  `no_token`.

### Choosing a password on first sign-in

No app needs a password hash in a secret. At start-up, ask for the first admin, and show the code that comes back
once, where the box's owner sees it (the app's log):

```js
const setup = await users.ensureAdmin({ login: process.env.ADMIN_LOGIN || 'admin', name: 'Admin' });
if (setup) console.log(`First sign-in: ${setup.setupCode} (until ${setup.expiresAt}). Use it on the sign-in page to choose the admin's password.`);
```

While no admin has a password, every start gives a new code (the last one shown is the one that works); once one
has, `ensureAdmin` returns null. Someone added later gets one the same way, to hand over:
`await users.add({ name, login, setup: true })` or `users.issueSetupCode(id)` (a forgotten password). A code lasts
24 hours (`setupHours`).

What the app does with it:

1. **The sign-in page** takes a setup code as well as a password (one field, or a link "I have a setup code").
   `await users.signInWithSetupCode(code)` gives the user with `mustSetPassword: true`; sign them in with
   `users.cookieFor(req, user)`. That session lasts as long as the code.
2. **Every request:** when `users.fromRequest(req)?.mustSetPassword`, allow only the "choose your password" page and
   its form (and signing out); send everything else there.
3. **Choose your password:** a page with the login name, a new password typed twice, and the rule
   (`minPasswordLength`, 10). On submit, `const me = await users.setPassword(user.id, password)`, then sign them in
   again with `res.setHeader('Set-Cookie', users.cookieFor(req, me))`. The code stops working, and so does the setup
   session.

With Fastify, pass `request.raw` where a Node request is wanted.

## `keeperkit/mcp` and `keeperkit/oauth`

An app's own tools for Claude, as a custom connector: added once in claude.ai (Settings → Connectors), they work in
the web app, the desktop and mobile apps and Claude Code. The app's own sign-in decides who may connect.

```js
import { createMcp } from 'keeperkit/mcp';
import { createOAuth } from 'keeperkit/oauth';

const mcp = createMcp({
  name: 'tallykeeper', version: pkg.version, instructions: 'Tools for the household accounts.',
  tools: [{
    name: 'balance', description: 'The balance of an account.',
    inputSchema: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] },
    run: ({ account }, ctx) => `${balanceOf(account, ctx.user)} kr.`,
  }],
});
const oauth = createOAuth(db, {
  issuer: 'https://tally.example.com',        // the app's public origin
  scopes: { accounts: 'Read and change the accounts' },
  onAuthorize(req, res, request) {           // the app's page: sign in first, then Allow or Deny
    const me = users.fromRequest(req);
    if (!me) return redirect(res, `/login?next=${encodeURIComponent(req.url)}`);
    if (me.role !== 'admin') return page(res, 403, 'Only an admin can connect an app.');
    page(res, 200, consentForm(request, me.session.csrf));   // shows request.client.name and .redirectHost
  },
});

// every request, before the app's own routes and its cross-site check (these carry no cookie):
if (await oauth.handle(req, res)) return;
if (url.pathname === '/mcp') {
  const caller = oauth.verify(req);          // { subject, scopes, client: { id, name }, grantId, label } or null
  if (!caller) return oauth.unauthorized(req, res);
  const user = users.get(caller.subject);    // still there, still allowed?
  if (!user?.active) return oauth.unauthorized(req, res);
  return mcp.handle(req, res, { ctx: { user, client: caller.client } });
}
// the consent form's POST /oauth/authorize, after the app's session and CSRF checks:
const { redirect: to } = body.allow ? oauth.approve(body.id, { subject: String(me.id), label: me.name }) : oauth.deny(body.id);
redirect(res, to);
```

- **The MCP server** answers `initialize`, `ping`, `tools/list` and `tools/call`.
  - **Over HTTP** (`handle`) it is Streamable HTTP without sessions or a stream: each POST gets one JSON answer, so a
    restart loses nothing. GET and DELETE answer 405, which the spec allows. An `MCP-Protocol-Version` it doesn't know
    gets a 400, and an Origin header that isn't the request's host (or one of `origins`) gets a 403 against DNS
    rebinding.
  - **Over stdio** (`serveStdio`) for Claude Code on the same machine: `claude mcp add app -- node bin/app.js mcp`.
  - **A tool** returns a string, `{ text, image: { data, mimeType }, isError }` or a whole MCP result. A throw is an
    error result with its message, which the model reads (`onError` sees it too). `tools` can be a function of `ctx`
    to show a caller fewer tools; `ctx.protocolVersion` is the version in use.
- **The OAuth server** is what Claude's connector expects:
  - **Discovery:** a 401 with `WWW-Authenticate: Bearer resource_metadata=…` (`challenge`, `unauthorized`), the
    protected resource metadata at `/.well-known/oauth-protected-resource` (and `…/mcp`), and the authorization server
    metadata at `/.well-known/oauth-authorization-server`.
  - **Clients:** Claude registers itself (`/oauth/register`, at most `registrationsPerHour` per address, 20), or uses
    a client id that is the URL of its metadata document (CIMD). Those are fetched only from `clientMetadataHosts`
    (`['claude.ai']`; `'*'` for any, `[]` for none). Redirects go to https, or to http on localhost on any port (Claude
    Code), with localhost and 127.0.0.1 counted the same.
  - **Sign-in:** `GET /oauth/authorize` checks the client, the redirect, PKCE (S256 only) and the `resource`, then
    calls `onAuthorize` with the request. An unknown client or redirect gets an error page, never a redirect. The app
    answers with `approve(id, { subject, scopes, label })` or `deny(id)`, and sends the browser to the redirect it
    gets. A request waits 10 minutes (`requestMinutes`) and is answered once.
  - **Tokens:** `/oauth/token` takes form or JSON bodies, with public clients (PKCE alone) and secrets by Basic or
    in the body. Access tokens last an hour (`accessMinutes`). Refresh tokens last 30 days from each use
    (`refreshDays`) and rotate. A used refresh token sent again within a minute gets a new pair (a retry); later, it
    ends the whole grant. So does a code used twice. `/oauth/revoke` ends a grant by its refresh token.
  - **Grants:** each Allow is a grant, with the client's name, its redirect host, the subject and `label`.
    `grants({ subject })` lists them for a "connected apps" page; `revokeGrant(id)` and `revokeAll(subject)` end them
    at once. A user turned off or a new password should call `revokeAll`.
  - **The tables** are `oauth_clients`, `oauth_grants` and `oauth_tokens` (`table`), created if missing. Tokens are
    random and kept as SHA-256 only.
- **Claude's side:** the connector's URL is the MCP endpoint (`https://tally.example.com/mcp`). claude.ai connects
  from Anthropic's servers, so the app must be reachable from the internet, and Claude's callback is
  `https://claude.ai/api/mcp/auth_callback`. A tool call may take up to about 4 minutes there.

## Testing

```sh
npm test
```

The tests need no network, account or key. `test/fake-cli.js` stands in for the CLIs, and a scripted object stands in for the Anthropic client.

## Moving the apps over

Every app with a sign-in moves to keeperkit.

Tallykeeper and Panelkeeper were reviewed before anything is built for them (December 2026). keeperkit only takes on
what any app would want; where an app's choice was a workaround for something else, the app changes instead.

1. **Shelfkeeper** started on it, and is on 0.3.1 (shelfkeeper#6).
2. **Feedbackkeeper** is on 0.3.0 (feedbackkeeper#22): the password check, sessions, the limiter (`limitKey`) and `requestRefusal()`. It keeps its one shared password, its own renewal (it has no users table) and its own `data/session-key.json`, which also holds the version **Log out** moves on.
3. **Familykeeper** is on 0.5.2: sign-in (familykeeper#64, #67) and its calls to Claude (familykeeper#75): places, photo dating and the planner through `llm.ask()` with zod schemas, the API research runner through `runToolLoop()`, prices from `keeperkit/llm`.
4. **Tallykeeper.** Its hashes read already (scrypt, the same settings), and `require('keeperkit/auth')` works from its
   CommonJS.
   - **Passkeys: into keeperkit, designed there** (in 0.7.0). A real gain for any app with users. Its `lib/webauthn.js` is a sound
     base (the W3C checks without attestation, ES256, EdDSA and RS256, on `node:crypto`) and is lifted with its tests.
     `lib/passkeys.js` is redone in keeperkit's style, next to `createUsers`: a random user handle instead of
     `tk-user-<id>`, the app's name instead of `tallykeeper`, error codes, and a check that the user is still on, so
     turning a user off or `signOutEverywhere` covers passkeys too.
   - **The limit across all addresses: becomes a cap on password checks in keeperkit**, shared with Panelkeeper below.
     Its 30 logins a minute for everyone mainly bounds the scrypt work (32 MiB a check) when guesses come from many
     addresses; as a lock it would let anyone keep everyone out. keeperkit gets a few checks at a time with a short
     queue, beyond which a sign-in is told to try again soon, beside the per-address limiter it has.
   - **The admin from `TK_ADMIN_PASSWORD_HASH`: Tallykeeper changes to `ensureAdmin`**, keeperkit's way: no password
     hash in a secret. An installation that has its admin keeps them; a new one shows a setup code in its log once, and
     the admin chooses their password on the sign-in page. `TK_ADMIN_PASSWORD_HASH` goes away. (Panelkeeper keeps its
     hash in the environment: it has no users table, and `checkPassword` reads the hash.)
   - **Tallykeeper changes:** `users` gets keeperkit's columns (`username` becomes `login`, everyone is `admin`, ids are
     kept for the passkeys), its sessions become `createStoredSessions` (`__Host-tk_session`, `SameSite=Strict`),
     its API tokens and share and live links become three kinds of `createTokens` (their hashes carry over),
     `TK_TRUST_PROXY` becomes `trustProxy`, and everyone signs in once more. keeperkit normalises passwords to NFC and
     Tallykeeper did not, so a password with accents typed in decomposed form may need setting again. Its CLAUDE.md
     rule, "maxmind is the only dependency", needs keeperkit added to it.
5. **Panelkeeper.** One admin, from `PK_ADMIN_PASSWORD_HASH`, with sessions in memory (Decision 6).
   - **argon2id: Panelkeeper changes, keeperkit stays on scrypt.** scrypt is as sound a choice; argon2 needs Node 24
     where keeperkit supports 22; and a second scheme would be for one stored hash. The admin makes a new hash with
     `keeperkit password` once and puts it in `PK_ADMIN_PASSWORD_HASH`.
   - **Device secrets: Panelkeeper changes them to SHA-256.** They are 32 random bytes, and Decision 30 already says a
     SHA-256 is as hard to guess, so argon2 there buys nothing and costs the hour-long cache of known secrets and the
     queue of 4 checks. They stay Panelkeeper's, stored as `createTokens` stores its tokens. An argon2 hash still stored is checked
     once more and replaced at the device's next connect; later releases drop the old path.
   - **Logins take turns (Decision 25): the shared cap above.** With scrypt one check at a time is no longer needed;
     the cap keeps its point, that many guesses at once can't use up the memory, and its short queue with 2 per
     address, so one address can't fill it and keep the admin out.
   - **Panelkeeper changes:** the login check becomes keeperkit's (`checkPassword`, the limiter, the cap), its sessions
     `createStoredSessions({ onEnd })` without a db, so signing out closes that session's streams (by `session.id`)
     and a restart still signs the admin out, and `PK_TRUST_PROXY` becomes `trustProxy` (Decision 34 matches it).
     Its API tokens and enrollment tokens (`consume`) become kinds of `createTokens`, and cookie requests go through
     `checkRequest(request.raw, { requireOrigin: true, trustProxy })`. Device secrets (now SHA-256), the maintenance PIN
     and RTSP tickets stay its own.
6. **New apps** start on it.
7. **Widgetkeeper** stays as it is: it's a Homey app, with sessions in the URL and secrets in Homey's settings.

## License

MIT
