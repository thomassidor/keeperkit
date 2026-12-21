# keeperkit

Shared building blocks for small self-hosted Node apps, so each app doesn't write them again:

- **`keeperkit/llm`**: ask a model for an answer held to a JSON schema, on the Claude API or through a coding-agent CLI (Claude Code, Codex, Gemini, or a command of your own); a tool loop on the Claude API with budgets, caching and context clearing; model ids, prices and costs in one place.
- **`keeperkit/auth`**: password hashes, personal sign-in codes, signed session cookies, a limit on wrong tries, and users with roles in SQLite.
- **`keeperkit/http`**: cookies, HTTPS behind a proxy, and the checks that refuse requests from other websites.

No runtime dependencies. ESM without top-level await (so `require()` works on Node 22.12+), with TypeScript declarations. Node 22.13 or later.

## Installing

From a tag on GitHub, as its tarball:

```json
"dependencies": { "keeperkit": "https://github.com/thomassidor/keeperkit/archive/refs/tags/v0.3.1.tar.gz" }
```

A tarball needs neither git nor credentials: `npm ci` works in a slim Docker image and on a PC without git.
(`github:thomassidor/keeperkit#v0.3.1` works too, but the lockfile then records `git+ssh`, which fails without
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
- **On the API**, a call is one streamed request with adaptive thinking, the effort given, and the answer held to the schema through `output_config.format`, not forced tool use, which current models refuse. The SDK retries 429s and 5xx itself (`maxRetries`, 2 by default). Pass a `client` for more retries.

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
const who = await users.signInWithPassword(login, password);   // or signInWithCode(code)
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
- **Errors** for bad input carry an HTTP `status` and a `code` to word the app's own message by: `no_user`, `name_missing`, `name_too_long` (`max`), `bad_role` (`roles`), `bad_login`, `login_taken`, `login_missing`, `password_too_short` (`min`) or `setup_expired`. The `message` is English.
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
- **`npx keeperkit password`** prints a password's hash for an app's config. It reads the password at a prompt or one line on stdin, never as an argument.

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

## Testing

```sh
npm test
```

The tests need no network, account or key. `test/fake-cli.js` stands in for the CLIs, and a scripted object stands in for the Anthropic client.

## Moving the apps over

Every app with a sign-in moves to keeperkit. Shelfkeeper started on it.

1. **Feedbackkeeper** (on 0.1.0: agents, the password check, sessions, the limiter, `checkRequest`):
   - On 0.3.0 (feedbackkeeper#22): `requestRefusal()` codes instead of matching the English refusal, and `limitKey(req, { trustProxy })` instead of the connection's address.
   - It keeps its one shared password, its own renewal (it has no users table) and its own `data/session-key.json`, which also holds the version **Log out** moves on.
2. **Familykeeper:**
   - The photo dating, geocoding and planner calls become `llm.ask()`, with zod schemas through `z.toJSONSchema()`.
   - `core/research/runner-api.mjs` becomes `runToolLoop()`, with its budgets in `shouldStop` and its transcript in `onTurn`.
   - `usage.mjs` keeps only the Claude Code transcript reader and takes its prices from `keeperkit/llm`.
   - `server/auth.mjs` becomes `createUsers(db, { secret: <session_secret>, cookieName: 'ft_session', roles: ['viewer', 'contributor', 'admin'], days: { viewer: 90, contributor: 60, admin: 30 }, secretColumns: ['calendar_key'], trustProxy: <TRUST_PROXY> })`. Its users, codes and sessions carry over.
   - It keeps its own columns (the person link, calendar key and digest), its first admin with a code, `actorName` for `cli` and `server`, and its audit log.
   - `backup --no-secrets` also empties `password_hash`, `setup_lookup` and `setup_hash`, which keeperkit adds.
3. **Tallykeeper.** Its hashes read already (scrypt, the same settings), and `require('keeperkit/auth')` works from its CommonJS. First keeperkit gains:
   - **Stored sessions:** a row per session, so signing out ends that browser's only, with a CSRF token per session.
   - **Passkeys:** WebAuthn on `node:crypto`, from Tallykeeper's `lib/webauthn.js` and `lib/passkeys.js`.
   - **Tokens:** `createTokens(db, { prefix })`, made random, kept as SHA-256, shown once, named, scoped, revocable, with when last used. Tallykeeper's API tokens and share and live links are three of them.
   - **A limiter across all addresses**, beside the one per address.

   Then Tallykeeper's `users` gets keeperkit's columns (`username` becomes `login`, everyone is `admin`, ids are kept for the passkeys). `TK_TRUST_PROXY` becomes `trustProxy`, the login limit uses `limitKey`, and everyone signs in once more. Its CLAUDE.md rule, "maxmind is the only dependency", needs keeperkit added to it.
4. **Panelkeeper.** First keeperkit gains:
   - **argon2id hashes** in `checkPassword`, on Node 24's `crypto.argon2`. On Node 22 one is refused, not a crash. Its admin hash is in the environment, so it can't be made again as scrypt at a sign-in.
   - **Stored sessions in memory**, with an id and a callback when one ends, so signing out closes that session's streams. A restart still signs the admin out (Decision 6).
   - **One password check at a time**, with a short queue (8, and 2 per address), so parallel argon2 checks can't use up the memory (Decision 25).
   - **Tokens**, as for Tallykeeper: its API tokens and enrollment tokens.

   Then its sign-in is `checkPassword` against `PK_ADMIN_PASSWORD_HASH`, and `checkRequest(request.raw, { requireOrigin: true, trustProxy: PK_TRUST_PROXY })` (both in 0.3.0). Device secrets, the maintenance PIN and RTSP tickets stay its own.
5. **New apps** start on it.
6. **Widgetkeeper** stays as it is: it's a Homey app, with sessions in the URL and secrets in Homey's settings.

## License

MIT
