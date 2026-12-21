# Changelog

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
