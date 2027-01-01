# keeperkit

Shared building blocks for small self-hosted Node apps, so each app doesn't write them again:

- **`keeperkit/llm`**: ask a model for an answer held to a JSON schema, on the Claude API or through a coding-agent CLI (Claude Code, Codex, Gemini, or a command of your own); a tool loop on the Claude API (with budgets, caching and context clearing) or on the Claude Code CLI's own login; model ids, prices and costs in one place.
- **`keeperkit/auth`**: password hashes, personal sign-in codes, signed session cookies or sessions kept on the server, a limit on wrong tries, users with roles in SQLite, and tokens for programs and links (API tokens, share links, enrollment).
- **`keeperkit/http`**: cookies, HTTPS behind a proxy, and the checks that refuse requests from other websites.
- **`keeperkit/mcp`** and **`keeperkit/oauth`**: an app's own tools as an MCP server, over HTTP or stdio, and the OAuth
  sign-in that lets Claude (claude.ai, the apps, Claude Code) connect to it as a custom connector.

No runtime dependencies. ESM without top-level await (so `require()` works on Node 22.12+), with TypeScript declarations. Node 22.13 or later.

## Installing

From a tag on GitHub, as its tarball:

```json
"dependencies": { "keeperkit": "https://github.com/thomassidor/keeperkit/archive/refs/tags/v0.12.0.tar.gz" }
```

From npm 12 on, npm refuses a dependency given as a URL (`EALLOWREMOTE`) unless the app allows it. Put this in the
app's `.npmrc`, next to its `package.json`:

```ini
allow-remote=root
```

`root` allows the URLs in the app's own `package.json` and no others, so a package the app depends on can't bring one
in. npm 10 and 11 install with the line there too. In a Dockerfile, copy `.npmrc` together with `package.json`, before
`npm ci`.

A tarball needs neither git nor credentials: `npm ci` works in a slim Docker image and on a PC without git.
(`github:thomassidor/keeperkit#v0.12.0` works too, but the lockfile then records `git+ssh`, which fails without
an SSH key, and npm 12 refuses it by default as well: its setting is `allow-git`.)

For the Claude API backend, also of the tool loop, the app installs `@anthropic-ai/sdk` (an optional peer dependency). The CLI backends need only the CLI.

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

- **Options:** `model` for every backend, and `effort` for `api`, `claude-code` and `codex` (Gemini CLI has no setting for it).
  - `api`: `client` (an `Anthropic` client of your own: a key, `maxRetries`, a proxy), `maxTokens` (32000) and `fallback` (on: the server-side fallback on models that have one).
  - CLIs: `command`, `configDir` (a login of its own: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`; keys in the environment are then left out), `timeoutSeconds` (600) and `name` (for temp folders).
  - `claude-code`: `ignoreApiKeys` (on: `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` in the environment are left out, so the CLI uses its plan login and not a key that happens to be set).
  - `command`: also `args`, plus `schemaEnv`, `modelEnv` and `imagesEnv` to rename its environment variables.
- **Answers:** every answer with a schema is checked against it (types, enums, constants, number bounds, required and extra properties, `anyOf`, `$ref`; not lengths, patterns or formats). One that doesn't fit, or holds no JSON, is asked for once more, with what was wrong (`retries`). `ask()` resolves `{ data, text, model, usage, costUsd, tries }`. Without a schema, `data` is null and `text` holds the answer.
- **Errors** are `LlmError` with a `code`: `not_installed`, `not_signed_in`, `usage_limit` (Claude Code: the plan's limit is reached, or the account is out of credit), `refused`, `cut_off`, `bad_answer`, `timeout` or `failed`, and `costUsd` when the call cost something.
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

The model calls the app's tools until one finishes the task (`isFinished`), the model stops by itself (`done`), or the app stops it (`shouldStop`, `signal`, `maxTurns`). It never throws for how a run went: `r.outcome` says, with `r.error` and, for `error`, `r.errorCode` (an `LlmError` code).

| Backend | Runs on | For |
|---|---|---|
| `api` (default) | `@anthropic-ai/sdk`: an API key, or `ant auth login` | everything below |
| `claude-code` | the `claude` CLI's own login (a Claude plan) | the app's own tools, on the user's plan |
| `fake` | a `script` of answers | tests and demos, with no model |

- **Tools:** a `run(input, { call, turn, messages })` returns text or `{ text, image, isError }`, and one that throws becomes an error result. An unknown tool gets an error result too.
- **`shouldStop`** is asked before every request on the API. On Claude Code and `fake` it is asked before each tool runs (the CLI makes the requests), and an input that doesn't fit the tool's `input_schema` gets an error result without the tool running.
- **`signal`** stops the run from outside (a Stop button). On Claude Code and `fake` a tool also gets a `signal` of its own in its second argument: it fires when the run ends, or when the CLI gives up on the call.

#### On the Claude API

- **Each turn:**
  - One cache breakpoint sits on the newest block.
  - Old tool results are cleared on the server once the context passes 100,000 tokens, keeping the newest 4 and clearing at least 30,000 (`contextClearing`, or `false`).
  - A task budget of 20,000 tokens or more is sent as `task_budget`.
  - Models that have the server-side fallback use it.
- `request` adds fields of your own to every request. `serverTools` are tools Anthropic runs (web search).

#### On Claude Code

```js
const r = await runToolLoop({
  backend: 'claude-code', model: 'opus', system, prompt: brief, effort: 'high',
  tools, isFinished, shouldStop, onTurn, signal,
});
if (r.errorCode === 'usage_limit') tell(`Your Claude plan's limit is reached. It resets ${new Date(r.rateLimit.resetsAt * 1000)}.`);
```

The CLI runs the loop on its own login, so the app needs no API key and never sees the user's credentials. KeeperKit serves the tools over MCP on `127.0.0.1`, on a port of its own, for as long as the run lasts, and starts `claude -p` with its own tools off, no other MCP servers, no slash commands and no saved session.

- **Only the app's tools.** Each run has a new random token, kept in a file only this user can read and deleted after the run; a request without it gets a 401. The CLI says which tools it offers before the model starts: if one isn't the app's, or the app's server isn't connected, the run ends as an `error` and no tool runs.
- **It always cleans up.** However the run ends, the CLI and what it started are ended, the server is closed and the files are deleted. A tool still running then is waited for, so the app's work is never left half done. A call that arrives after the run has ended is refused and changes nothing.
- **Options:** `model` is a name the CLI takes (`opus`, `sonnet`, or a full id). `command`, `configDir` and `ignoreApiKeys` are those of `createLlm`. `timeoutSeconds` (600) is for the whole run and `toolTimeoutSeconds` (300) for one tool call: the CLI's own limits on a call are raised to it, since by default it gives up after a minute while the tool goes on. `concurrency` (1) is how many tools run at the same time when the model calls several. `name` (`keeperkit`) names the server: the model sees `mcp__<name>__<tool>`.
- **Not here:** `client`, `messages`, `serverTools`, `maxTokens`, `tokenBudget`, `contextClearing`, `cache`, `fallback` and `request` are the API's, and the loop throws when one is given. `prompt` and `system` are text.
- **What differs from the API:**
  - `r.messages` is what the CLI reported, for a log. It can't be sent back to continue a run.
  - `r.costUsd` is the CLI's estimate at list prices. On a plan nothing is charged per run.
  - `r.rateLimit` is the plan's limits as the CLI last reported them (`status`: `allowed`, `allowed_warning` or `rejected`; `resetsAt`). `onTurn` gets it too.
  - `maxTurns` is the CLI's `--max-turns`, which counts a turn per tool result, not per answer. `r.turns` counts the model's answers.
  - The CLI adds context of its own to the prompt (about 1,500 tokens), including the user's own Claude Code settings.
  - The result of the call that finishes the run isn't sent to the model: the CLI is ended instead.
- **Tested with Claude Code 2.1.358** (`r.cliVersion` says which one ran). A much older CLI fails at once with `unknown option`.

#### In tests

```js
const r = await runToolLoop({
  backend: 'fake', prompt: brief, tools, isFinished,
  script: [
    { text: 'Measuring.', calls: [{ name: 'measure', input: { track: 't1' } }] },
    { calls: [{ name: 'finish_task', input: { summary: 'Done.' } }] },
  ],
});
```

The tools really run, with the same checks, callbacks and outcomes as on Claude Code. A step is one answer: `text`, `calls`, `usage`, `stop` (`refusal`, `max_tokens`) and `rateLimit`; `{ error: 'usage_limit' }` ends the run as a failing CLI would. The script can be a function `({ turn, results, messages }) => step` that answers to what the tools returned.

### Models and costs

`MODELS` lists each model's id, short name, price and whether it has a fallback. `resolveModel('opus')` gives `claude-opus-5-5`, and `aliasOf()` goes the other way. `costOf(usage, model)` gives USD at list prices for one request (an unknown model costs as Opus). `addUsage()` sums usage and `costByModel()` prices the sums: use it for more than one request, since Haiku costs more for a prompt over 100,000 tokens. With the server-side fallback, a model that declined is counted too when it's billed. When a model comes or goes, update `src/llm/models.js` and release.

## `keeperkit/auth`

```js
import { DatabaseSync } from 'node:sqlite';
import { createUsers, createSignInLimit, loadSecret } from 'keeperkit/auth';
import { checkRequest } from 'keeperkit/http';

const trustProxy = process.env.APP_TRUST_PROXY || 'loopback';   // Caddy on the same box
const secret = process.env.APP_SECRET || loadSecret('data/session.secret');   // made the first time
const users = createUsers(new DatabaseSync('app.db'), {
  secret,
  roles: ['viewer', 'contributor', 'admin'], // rising order
  cookieName: 'app_session',
  days: { viewer: 90, admin: 30 },          // or one number
  trustProxy,
  secretColumns: ['calendar_key'],          // the app's own columns that are never shown
});
const { user, code } = await users.add({ name: 'Ada', role: 'admin' });                       // a personal code
await users.add({ name: 'Bo', login: 'bo@example.com', password: 'a long password', role: 'viewer' });

const signIns = createSignInLimit({ secret, trustProxy, cookieName: 'app_known' });   // one, for as long as the app runs

// sign-in route; with a code: signIns.run(req, null, () => users.signInWithCode(code)). It throws busy: 503
const { who, wait, cookies } = await signIns.run(req, login, (key) => users.signInWithPassword(login, password, { key }));
if (wait) return send(429, { 'Retry-After': Math.ceil(wait / 1000) });
if (!who) return send(401);
res.setHeader('Set-Cookie', [users.cookieFor(req, who), ...cookies]);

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
- **Password checks take turns**, so guesses sent all at once (from many addresses) can't run the server out of memory or CPU: 2 at a time, 16 waiting, at most 2 from one `key` (the caller's `limitKey`; without one a check counts only towards the totals). Beyond that `signInWithPassword` throws `busy` (status 503) at once: tell the person to try again in a moment. Nobody is locked out for longer than the queue takes to drain. `checks: createCheckQueue({ running, waiting, perKey })` sets other numbers, and an app that checks passwords itself (`checkPassword`) can use one too; `checks: false` turns the cap off. One check takes 32 MiB and about 0.5 s of one core on a small home server, so the default cap is 64 MiB, two cores and at most about 5 s in the queue there.
- **Guessing is limited** by `createSignInLimit`, by address and by account:
  - **An address** waits 1 s, 2 s, 4 s … after each wrong try, and after 10 in 15 minutes for those to end. A right sign-in forgets only the wrong tries at that same account, so an account of one's own gives no fresh tries at another.
  - **An account** has 20 wrong tries, wherever they come from, and gets one back every 30 seconds (`accountTries`, `accountEveryMs`). Beyond that a try waits for the next one: guessing is slowed to 120 an hour, and the account is never locked. One address can't use that up, as its own limit stops it first (keep `accountTries` above `max`).
  - **Strangers hold up only strangers.** A browser that has signed in to the account before (the `known_browser` cookie, for a year, in `cookies`) or an address that has (kept in memory) has a separate allowance. A known browser doesn't share its address's limit either. What's left: while someone guesses at an account from many addresses, its owner may have to try more than once from a new browser at a new address. A passkey or a personal code still works there.
  - **A name nobody has** gets the same answers as one that exists.
  - **Codes** (personal and setup codes) name no account, so pass `null` for the login: only the address counts, and a right code forgets no wrong tries. They are too long to guess (59 bits).
  - **An app without login names** passes a fixed one (`'admin'`). One that checks the password itself gives the user or `true` from the function.
- **Sessions** last `days` from sign-in. `renewCookie(req)` gives a fresh cookie once the session is a day old (`afterDays`), so one in use lasts longer, up to a year from sign-in (`maxDays`; `null` for no longest age).
  Then the person signs in again, so a stolen cookie doesn't work forever either.
- **The secret** signs the cookies and the code lookups. `loadSecret(file)` reads it, or makes it the first time (mode 0600). A broken file is an error, never replaced: a new secret signs everyone out and makes every personal code stop working.
- **An app's own users table from before** carries over, with its codes and session cookies, when they were made in the format at the top of `src/auth/users.js` and the secret and cookie name stay the same. The tests show it.
- **Behind a proxy**, `trustProxy` says which one to believe (X-Forwarded-For, -Proto and -Host):
  - `false`: none. The default for `clientAddress` and `limitKey`.
  - `true`, `1` or `'all'`: one proxy at any address. The default for `checkRequest` and the cookie's Secure flag, where a lie does no harm.
  - `2`, `3` …: that many proxies in a row (a CDN, then Caddy).
  - A list of addresses, CIDRs, `loopback` and `private`, as an array or a comma-separated string (`'loopback,10.0.0.0/8'`, from the environment): the headers count only from those. `private` is 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, ::1 and fc00::/7, not Tailscale's 100.64.0.0/10 or link-local addresses.

  The caller is the address the nearest untrusted hop wrote, never the first X-Forwarded-For entry, which the caller writes themselves. `requestRefusal()` gives `{ code, message }` where `checkRequest()` gives the message (`cross_site`, `bad_origin`, `unknown_host`, `no_origin`). `requireOrigin: true` also refuses a change without an Origin header.
- **`checkRequest` lets every GET through**, but for a WebSocket. What that leaves to the app:
  - A GET must change nothing: a link on any website can make a signed-in browser send one.
  - A WebSocket doesn't come through the app's request handler. Call `checkRequest(req, { trustProxy })` in the server's
    `upgrade` handler too, before the session counts: any page may open one here, with the browser's cookies.
- **The pieces** work on their own too:
  - `hashPassword` and `checkPassword`: scrypt (N=2^15, r=8, p=3, as OWASP advises), written `scrypt:N:r:p:salt:key`. Older hashes, weaker ones and those in base64 or with `$` still read, and `needsRehash` flags weak ones. `createUsers` makes those again at the next right sign-in; one in an app's config stays until someone makes a new one.
  - `makeCode` and `normalizeCode` for personal codes.
  - `createSessions` for signed cookies with a version and no server state. An app that renews them itself sets the
    longest age itself too: `issue(req, { …, start })` with when the session began, which `read()` gives back as `start`
    (null in a cookie never renewed, which began `days` before it `expires`).
  - `createLimiter` for the wait after wrong tries at something else than signing in.
  - `createCheckQueue` for the cap on password checks.
- **`npx keeperkit password`** prints a password's hash for an app's config. It reads the password at a prompt or one line on stdin, never as an argument. Run it only in the folder of an app that has keeperkit installed: `keeperkit` on npm is another project, and elsewhere `npx` would fetch that one.

### Moving an app to 0.10.0

An app keeps working as it is, but gets the limit by account only by changing its sign-in route.

**1. The sign-in route.** Before, with `createLimiter`:

```js
const ip = limitKey(req, { trustProxy });
const wait = limiter.wait(ip);
if (wait) return send(429, { 'Retry-After': Math.ceil(wait / 1000) });
const who = await users.signInWithPassword(login, password, { key: ip });
if (!who) { limiter.fail(ip); return send(401); }
limiter.ok(ip);
res.setHeader('Set-Cookie', users.cookieFor(req, who));
```

Now, with one `createSignInLimit` made at start-up:

```js
const signIns = createSignInLimit({ secret, trustProxy, cookieName: 'app_known' });

const { who, wait, cookies } = await signIns.run(req, login, (key) => users.signInWithPassword(login, password, { key }));
if (wait) return send(429, { 'Retry-After': Math.ceil(wait / 1000) });
if (!who) return send(401);
res.setHeader('Set-Cookie', [users.cookieFor(req, who), ...cookies]);
```

- `limiter.wait`, `fail` and `ok` go from the route. `busy` (503) is still thrown, and is caught as before.
- A sign-in with a personal or setup code goes through the same `signIns`, with `null` for the login.
- An app with one shared password passes a fixed login (`'admin'`), and a function that gives `true` for a right password.
- After a passkey sign-in, send `signIns.remember(req, who.login)` along with the session's cookie.

**2. The extra cookie** makes the browser known to the account, so strangers' guesses don't hold its owner up.

- `cookies` is an array with one Set-Cookie value, or none (a wrong try, or a user without a login name). Send it as a
  header of its own beside the session's, never joined to it with a comma.
- It is HttpOnly, lasts a year and is signed with `secret`. It holds no login name and signs nobody in. Leave it when
  someone signs out.
- `cookieName` is `known_browser` unless the app names it. `sameSite` (`Lax`) and `secure` work as for the session's
  cookie: a `__Host-` name needs `secure: true`.

**3. Password hashes** take more work: scrypt with p=3, where p was 1.

- **Time:** a check takes three times as long, about 0.5 s on a small home server, was 0.18. With the queue full, a
  sign-in there can take about 5 s, so a time limit on the sign-in request, in the app or its proxy, should be 10 s or more.
- **Memory:** the same as before, 32 MiB a check and 64 MiB for the two that run at once. A container's limit needs no change.
- **Hashes in the users table** keep working, and each is made again at that person's next right sign-in.
- **A hash in the app's config** keeps working too, but stays as weak as it was: make a new one with
  `npx keeperkit password` and put it in the config.
- **The app's tests:** one that expects `scrypt:32768:8:1:` changes to `scrypt:32768:8:3:`, and those that make many
  hashes take longer.

### Passkeys

`createUsers(db, { passkeys: { name: 'Example App' } })` lets users sign in with passkeys, beside their code or password. They're discoverable, so signing in needs no login name: the browser offers the passkeys it has for the site.

```js
const origin = 'https://app.example.com';   // the site's own address, never a header taken as it is

// adding one, signed in: POST /passkeys/options, then POST /passkeys with what the browser made
res.json(users.registrationOptions(me.id, { origin }));            // → navigator.credentials.create({ publicKey })
users.register(me.id, body, { origin, name: 'Laptop' });           // passkey_expired, passkey_failed, passkey_taken

// signing in: POST /login/passkey/options, then POST /login/passkey
res.json(users.signInOptions({ origin }));                         // → navigator.credentials.get({ publicKey })
const who = users.signIn(body, { origin });                        // the user, or null; then cookieFor(req, who)
res.setHeader('Set-Cookie', [users.cookieFor(req, who), ...signIns.remember(req, who.login)]);   // known for a password too
```

- **The checks** are WebAuthn's without attestation: ES256, EdDSA and RS256 keys, the origin and site, user verification, the challenge (it signs in once, within 5 minutes; a restart ends it) and a sign counter that may not go back. `node:crypto` only.
- **A passkey can't be guessed**, so it needs no limit per account, and guesses at someone's password don't hold up their passkey: keep it out of `signIns.run`.
- **A passkey signs in only a user who is still on.** Turning a user off, or `signOutEverywhere`, ends their sessions as before; removing a passkey (`removePasskey`) stops it signing in. Adding or removing one ends no session.
- **A new password leaves the passkeys working**, as someone who forgot theirs would want. After a stolen session or
  password it shouldn't: the thief may have added one. So where a new password is chosen, show the user's passkeys, or
  offer to remove them: `users.setPassword(id, password, { removePasskeys: true })`. API tokens (`createTokens`) stay
  too, and are the app's to revoke. It also helps to ask for the password before a passkey is added.
- **Each user has one random user handle** for all their passkeys, never their id or name, which the authenticator keeps.
- `listPasskeys(userId)` and `renamePasskey()` are for the account page. The table is `passkeys` (`passkeys: { table }`). One an app made before carries over when its columns are the same, with `user_handle` set to the handles its passkeys were made with.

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
sessions.list(`u${me.id}`);                  // where they're signed in, without CSRF tokens; sessions.end(id) ends one
```

- **The cookie** holds a random token; the server keeps its SHA-256 (the session's `id`), the subject, the user's
  session version, a CSRF token, when it was made, last seen and ends, and the browser's User-Agent.
- **With `createUsers`**, a new code or password, turning a user off and `signOutEverywhere` end their kept
  sessions (so `onEnd` runs), and `renewCookie` gives the same session more days, up to `maxDays`. `sessions.renew` on
  its own has no longest age: an app that calls it looks at `createdAt`.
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
  Leave `scope` out for any scope: one that is given but `undefined` (a typo) fits no token.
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

While no admin has a password, every start gives a new code (the last one shown is the one that works, and a session from an earlier one ends); once one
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

With Fastify, pass `request.raw` where a Node request is wanted. `mcp.handle` and `oauth.handle` also need the body
Fastify has read: `mcp.handle(request.raw, reply.raw, { ctx, body: request.body })`, after `reply.hijack()`.

## `keeperkit/mcp` and `keeperkit/oauth`

An app's own tools for Claude, as a custom connector: added once in claude.ai (Settings → Connectors), they work in
the web app, the desktop and mobile apps and Claude Code. The app's own sign-in decides who may connect.

```js
import { createMcp } from 'keeperkit/mcp';
import { createOAuth } from 'keeperkit/oauth';

const mcp = createMcp({
  name: 'example-app', version: pkg.version, instructions: 'Tools for the accounts.',
  tools: [{
    name: 'balance', description: 'The balance of an account.',
    inputSchema: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] },
    run: ({ account }, ctx) => `Balance: ${balanceOf(account, ctx.user)}`,
  }],
});
const oauth = createOAuth(db, {
  issuer: 'https://app.example.com',          // the app's public origin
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
    error result with its message, which the model reads (`onError` sees it too). Arguments come as the caller sent
    them, not checked against `inputSchema`: a tool checks what it relies on. `tools` can be a function of `ctx`
    to show a caller fewer tools; `ctx.protocolVersion` is the version in use.
  - **A batch** (several messages in one POST) has at most 100, and 4 of them run at a time. How many requests a caller
    sends at once is the app's to limit, when a tool is heavy.
- **The OAuth server** is what Claude's connector expects:
  - **Discovery:** a 401 with `WWW-Authenticate: Bearer resource_metadata=…` (`challenge`, `unauthorized`), the
    protected resource metadata at `/.well-known/oauth-protected-resource` (and `…/mcp`), and the authorization server
    metadata at `/.well-known/oauth-authorization-server`.
  - **Clients:** Claude registers itself (`/oauth/register`, at most `registrationsPerHour` per address, 20: behind a proxy, set `trustProxy`, or everyone
    shares one address), or uses
    a client id that is the URL of its metadata document (CIMD). Those are fetched only from `clientMetadataHosts`
    (`['claude.ai']`; `'*'` for any public name, `[]` for none). With `'*'`, a public name can still point at an address
    on the app's own network, which keeperkit doesn't see: give a list of hosts, or run the app where it can't reach
    anything private. Redirects go to https, or to http on localhost on any port (Claude
    Code), with localhost and 127.0.0.1 counted the same.
  - **Sign-in:** `GET /oauth/authorize` checks the client, the redirect, PKCE (S256 only) and the `resource`, then
    calls `onAuthorize` with the request. An unknown client or redirect gets an error page, never a redirect. The app
    answers with `approve(id, { subject, scopes, label })` or `deny(id)`, and sends the browser to the redirect it
    gets. `scopes` narrows what was asked for (a list, or one string); left out, all of it is allowed. A
    client that names no scope asks for all of them; one that names only unknown ones gets `invalid_scope`, without a
    consent page. A request waits 10 minutes (`requestMinutes`) and is answered once. Its `id` holds the request itself, signed, so
    it is long (often 700 characters): a form field, not a column.
  - **Tokens:** `/oauth/token` takes form or JSON bodies, with public clients (PKCE alone) and secrets by Basic or
    in the body. Access tokens last an hour (`accessMinutes`). Refresh tokens last 30 days from each use
    (`refreshDays`) and rotate. A used refresh token sent again within a minute gets a new pair (a retry); later, it
    ends the whole grant. So does a code used twice. A thief as quick as that minute isn't noticed:
    `refreshLeewaySeconds: 0` allows no retry at all, but then a client whose answer got lost must sign in again.
    A grant in use has no end, unless the app sets one with `grantDays`. `/oauth/revoke` ends a grant by its refresh token.
  - **Grants:** each Allow is a grant, with the client's name, its redirect host, the subject and `label`.
    `grants({ subject })` lists them for a "connected apps" page; `revokeGrant(id)` and `revokeAll(subject)` end them
    at once (`revokeAll` also the codes not exchanged yet). A user turned off or a new password should call `revokeAll`.
  - **The tables** are `oauth_clients`, `oauth_grants` and `oauth_tokens` (`table`), created if missing. Tokens are
    random and kept as SHA-256 only.
- **Claude's side:** the connector's URL is the MCP endpoint (`https://app.example.com/mcp`). claude.ai connects
  from Anthropic's servers, so the app must be reachable from the internet, and Claude's callback is
  `https://claude.ai/api/mcp/auth_callback`. A tool call may take up to about 4 minutes there.

## Testing

```sh
npm test
```

The tests need no network, account or key. `test/fake-cli.js` stands in for the CLIs, and a scripted object stands in for the Anthropic client. For the tool loop on Claude Code the fake CLI connects to the loop's server and calls the tools, and runs recorded from the real CLI are replayed (`test/fixtures/claude-code`).

```sh
node test/manual/real-run.js
```

runs the tool loop on the real Claude Code CLI, on your own login (a few cents of a plan's use). Run it after updating the CLI, from a plain terminal.

## License

MIT
