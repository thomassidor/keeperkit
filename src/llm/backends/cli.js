// Coding-agent CLIs as backends: Claude Code, the Codex CLI, Gemini CLI, or a command of your own. Each runs
// without a saved session and without tools that change anything, gets the prompt on stdin, and answers with
// the JSON object the schema describes (or with text, without a schema). Claude Code and Codex hold the answer
// to the schema themselves; for Gemini and your own command the schema goes into the prompt, and index.js
// checks the answer (and asks once more when it doesn't fit). They run on the CLI's own login (a Claude or
// ChatGPT plan), not an API key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlmError } from '../errors.js';
import { jsonIn, strictSchema, stripNulls } from '../schema.js';
import { killTree, onPath, spawnCommand } from '../spawn.js';

export const home = (d) => path.resolve(String(d).replace(/^~(?=$|[\\/])/, os.homedir()));
const SIGNED_OUT = /not logged in|log ?in|\/login|authenticat|api key|unauthori[sz]ed|sign(ed)? ?in/i;
// What Claude Code says in a structured way about a run that failed: the HTTP status of the API error that ended it
// (the result's api_error_status), the error on the model's last message, and its last rate_limit_event.
const LIMIT_ERRORS = new Set(['rate_limit', 'billing_error']);
const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed']);

/** The error code of a Claude Code run that failed. The wording counts only for a CLI that isn't signed in. */
export function claudeFailure({ status = null, error = null, rateLimit = null, text = '' } = {}) {
  if (rateLimit?.status === 'rejected' || LIMIT_ERRORS.has(error) || status === 429) return 'usage_limit';
  if (AUTH_ERRORS.has(error) || status === 401 || status === 403) return 'not_signed_in';
  return SIGNED_OUT.test(text) ? 'not_signed_in' : 'failed';
}
const extOf = (mediaType) => ({ 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' }[mediaType] || '.jpg');

// Where the CLIs run: an empty folder only this user can write to, one per process. They read settings from the folder
// they run in, and anyone on the machine can put a file in the shared temp folder.
let ownDir = null;
export function workDir() {
  if (ownDir && fs.existsSync(ownDir)) return ownDir;
  if (!ownDir) process.once('exit', () => { try { fs.rmSync(ownDir, { recursive: true, force: true }); } catch { /* left for the system */ } });
  ownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-cwd-'));
  return ownDir;
}

export const CLIS = {
  'claude-code': {
    label: 'Claude Code', short: 'Claude', command: 'claude', holdsSchema: true, images: true,
    models: ['opus', 'sonnet', 'haiku', 'fable'], recommended: 'sonnet',
    install: 'Install Claude Code (claude.com/claude-code), or give the path to claude as the command.',
    // With a config folder the CLI uses the login kept there (one folder per account). Keys and tokens in the
    // environment would win over that login, so they're left out. ignoreApiKeys leaves the API's keys out without a
    // folder, for an app that must run on the plan's login (a login token of the plan's own stays).
    env(s) {
      // the prompt goes to the model as it is
      const env = { ...process.env, CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' };
      if (s.configDir) env.CLAUDE_CONFIG_DIR = home(s.configDir);
      const out = s.configDir ? /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/i : s.ignoreApiKeys ? /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/i : null;
      if (out) for (const k of Object.keys(env)) if (out.test(k)) delete env[k];
      return env;
    },
    // Images go as content blocks of one stream-json message; stream-json input needs stream-json output.
    args: (s, req) => ['-p', ...(s.model ? ['--model', s.model] : []), ...(req.effort || s.effort ? ['--effort', req.effort || s.effort] : []),
      ...(req.images?.length ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']),
      // a prompt in and an answer out: none of the CLI's own features
      '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
      ...(req.system ? ['--system-prompt', req.system] : []),
      ...(req.schema ? ['--json-schema', JSON.stringify(req.schema)] : [])],
    input(req) {
      if (!req.images?.length) return req.prompt;
      const content = [...req.images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } })),
        { type: 'text', text: req.prompt }];
      return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
    },
    read(out, { req }) {
      // json: one object; stream-json: one per line, the last of type "result"
      const lines = req.images?.length ? out.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : null;
      const res = lines ? lines.filter((j) => j.type === 'result').at(-1) : jsonIn(out);
      if (!res) return {};
      if (res.is_error) {
        const why = String(res.result || res.subtype || '').slice(0, 400);
        const rateLimit = lines?.filter((j) => j.type === 'rate_limit_event').at(-1)?.rate_limit_info;
        throw new LlmError(claudeFailure({ status: res.api_error_status, rateLimit, text: why }), `Claude Code: ${why}`);
      }
      const model = Object.keys(res.modelUsage || {})[0] || null;
      return { data: req.schema ? res.structured_output || jsonIn(res.result) : null, text: String(res.result ?? ''), cost: res.total_cost_usd || 0, usage: res.usage || null, model };
    },
    status: { args: ['auth', 'status'], read: (out) => { const j = jsonIn(out); return j && { loggedIn: !!j.loggedIn, who: j.email ? `${j.email}${j.orgName ? ` (${j.orgName})` : ''}` : '' }; } },
    signIn: (s) => (s.configDir ? `Run  CLAUDE_CONFIG_DIR="${home(s.configDir)}" claude  and type /login.` : 'Run  claude  and type /login.'),
  },
  codex: {
    label: 'OpenAI Codex CLI', short: 'Codex', command: 'codex', holdsSchema: true, images: true, files: true, models: [], recommended: '',
    install: 'Install the Codex CLI (npm install -g @openai/codex), or give the path to codex as the command.',
    env(s) {
      const env = { ...process.env };
      if (s.configDir) {
        env.CODEX_HOME = home(s.configDir);
        for (const k of Object.keys(env)) if (/^(OPENAI_API_KEY|CODEX_API_KEY)$/i.test(k)) delete env[k];
      }
      return env;
    },
    // codex exec: no session kept, a read-only sandbox, the answer held to the schema and written to a file. No shell
    args: (s, req, tmp) => ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-c', 'features.shell_tool=false', '--color', 'never',
      ...(req.schema ? ['--output-schema', tmp.schema] : []), '--output-last-message', tmp.answer,
      ...tmp.images.flatMap((f) => ['--image', f]), ...(s.model ? ['--model', s.model] : []),
      ...(req.effort || s.effort ? ['-c', `model_reasoning_effort=${req.effort || s.effort}`] : []), '-'],
    schemaFile: strictSchema,
    input: (req) => (req.system ? `${req.system}\n\n${req.prompt}` : req.prompt),
    read(out, { tmp, req }) {
      const text = fs.existsSync(tmp.answer) ? fs.readFileSync(tmp.answer, 'utf8') : '';
      const data = req.schema ? jsonIn(text) : null;
      return { data: data && stripNulls(data, req.schema), text };
    },
    // `codex login status` exits 0 when signed in, and says how on stderr
    status: { args: ['login', 'status'], read: (out, code, err) => ({ loggedIn: code === 0, who: code === 0 ? (err || out).trim().split('\n')[0].replace(/^Logged in using /i, '') : '' }) },
    signIn: (s) => (s.configDir ? `Run  CODEX_HOME="${home(s.configDir)}" codex login` : 'Run  codex login  in a terminal.'),
  },
  gemini: {
    label: 'Gemini CLI', short: 'Gemini', command: 'gemini', holdsSchema: false, images: false,
    models: ['auto', 'gemini-2.5-pro', 'gemini-2.5-flash'], recommended: 'auto',
    install: 'Install Gemini CLI (npm install -g @google/gemini-cli), or give the path to gemini as the command.',
    env: () => ({ ...process.env }),
    // headless, in plan mode (it can't change anything); the prompt comes on stdin and --prompt is added to it
    args: (s, req) => ['--output-format', 'json', '--approval-mode', 'plan', ...(s.model && s.model !== 'auto' ? ['--model', s.model] : []),
      '--prompt', req.schema ? 'Answer as the instructions above say: with the JSON object only.' : 'Answer as the instructions above say.'],
    input: (req) => (req.system ? `${req.system}\n\n${req.prompt}` : req.prompt),
    read(out, { req }) {
      const res = jsonIn(out);
      if (!res) return {};
      if (res.error) {
        const why = String(res.error.message || JSON.stringify(res.error)).slice(0, 400);
        throw new LlmError(SIGNED_OUT.test(why) ? 'not_signed_in' : 'failed', `Gemini: ${why}`);
      }
      return { data: req.schema ? jsonIn(res.response) : null, text: String(res.response ?? '') };
    },
    status: null,
    signIn: () => 'Run  gemini  in a terminal and sign in.',
  },
  // Your own command: the prompt on stdin, the answer (JSON with a schema) on stdout. It also gets the schema's
  // path in KEEPERKIT_SCHEMA, the model in KEEPERKIT_MODEL and the images' paths, one per line, in KEEPERKIT_IMAGES
  // (or the names given as schemaEnv, modelEnv, imagesEnv).
  command: {
    label: 'Your own command', short: 'Agent', command: '', holdsSchema: false, images: true, files: true, models: [], recommended: '',
    install: 'Give the command to run.',
    env: (s, tmp) => ({ ...process.env, [s.schemaEnv || 'KEEPERKIT_SCHEMA']: tmp.schema, [s.modelEnv || 'KEEPERKIT_MODEL']: s.model || '',
      [s.imagesEnv || 'KEEPERKIT_IMAGES']: tmp.images.join('\n') }),
    args: (s) => s.args || [],
    input: (req) => (req.system ? `${req.system}\n\n${req.prompt}` : req.prompt),
    read: (out, { req }) => ({ data: req.schema ? jsonIn(out) : null, text: out.trim() }),
    status: null,
    signIn: () => '',
  },
};

/** One call through a CLI. Resolves { data, text, cost, usage, model }; rejects with an LlmError. */
export function runCli(s, req) {
  const a = CLIS[s.backend];
  const command = s.command || a.command;
  if (!command) return Promise.reject(new LlmError('not_installed', 'No command is set for your own agent.'));
  if (req.signal?.aborted) return Promise.reject(new LlmError('failed', 'Stopped.'));
  if (req.images?.length && !a.images) return Promise.reject(new LlmError('failed', `${a.label} can't be sent images here.`));
  let tmp = { images: [] };
  if (a.files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${s.name || 'keeperkit'}-llm-`));
    tmp = { dir, schema: path.join(dir, 'schema.json'), answer: path.join(dir, 'answer.json'), images: [] };
    if (req.schema) fs.writeFileSync(tmp.schema, JSON.stringify(a.schemaFile ? a.schemaFile(req.schema) : req.schema, null, 1));
    tmp.images = (req.images || []).map((im, i) => { const f = path.join(dir, `image-${i + 1}${extOf(im.mediaType)}`); fs.writeFileSync(f, Buffer.from(im.data, 'base64')); return f; });
  }
  const full = a.holdsSchema || !req.schema ? req
    : { ...req, prompt: `${req.prompt}\n\n# Answer format\nAnswer with one JSON object and nothing else (no prose, no code fence), matching this JSON schema:\n${JSON.stringify(req.schema)}` };
  return new Promise((resolve, reject) => {
    let child, timer, abort, settled = false;
    // on Windows a folder can't go while the command still runs in it: tried again once it has closed
    const cleanUp = () => { if (tmp.dir) try { fs.rmSync(tmp.dir, { recursive: true, force: true }); } catch { /* at close */ } };
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abort) req.signal?.removeEventListener('abort', abort);
      cleanUp();
      fn(v);
    };
    try { child = spawnCommand(command, a.args(s, full, tmp), { cwd: workDir(), env: a.env(s, tmp) }); } catch (e) { return done(reject, new LlmError('failed', e.message)); }
    let out = '', err = '', hardKill;
    // answers at once: a program the command started can keep its output open long after the command is gone
    const stop = (error) => {
      killTree(child);
      hardKill = setTimeout(() => killTree(child, 'SIGKILL'), 5000);
      hardKill.unref();
      child.stdout.destroy();
      child.stderr.destroy();
      done(reject, error);
    };
    timer = setTimeout(() => stop(new LlmError('timeout', `${a.short} took longer than ${s.timeoutSeconds || 600} s.`)), (s.timeoutSeconds || 600) * 1000);
    abort = () => stop(new LlmError('failed', 'Stopped.'));
    req.signal?.addEventListener('abort', abort, { once: true });
    // as text: a letter split over two chunks stays whole
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.stdin.on('error', () => {});
    child.on('error', (e) => {
      done(reject, e.code === 'ENOENT' ? new LlmError('not_installed', `Couldn't find ${a.label} ("${command}"). ${a.install}`) : new LlmError('failed', e.message));
    });
    child.on('close', (code) => {
      clearTimeout(hardKill);
      if (settled) return cleanUp();
      let r;
      try { r = a.read(out, { tmp, req: full, code, err }); } catch (e) { return done(reject, e instanceof LlmError ? e : new LlmError('failed', e.message)); }
      if (req.schema ? r.data : code === 0 && r.text != null) return done(resolve, { data: r.data ?? null, text: r.text ?? '', cost: r.cost || 0, usage: r.usage || null, model: r.model || s.model || null });
      const tail = (err || out).trim().slice(-400);
      if (code) return done(reject, new LlmError(SIGNED_OUT.test(tail) ? 'not_signed_in' : 'failed', `${a.label} exited with ${code}: ${tail}`));
      if (!req.schema) return done(reject, new LlmError('bad_answer', `${a.short}'s answer couldn't be read.`));
      // no JSON object in it: index.js asks once more
      done(resolve, { data: null, text: r.text ?? '', cost: r.cost || 0, usage: r.usage || null, model: r.model || s.model || null });
    });
    child.stdin.end(a.input(full));
  });
}

/** Who the CLI is signed in as: { loggedIn, who }, or null when it can't say. */
export function cliStatus(s) {
  const a = CLIS[s.backend];
  const command = s.command || a.command;
  if (!a.status || !command) return Promise.resolve(null);
  return new Promise((resolve) => {
    let out = '', err = '', child;
    try { child = spawnCommand(command, a.status.args, { cwd: workDir(), env: a.env(s, { images: [] }) }); } catch { return resolve(null); }
    const timer = setTimeout(() => { child.kill(); child.stdout.destroy(); child.stderr.destroy(); resolve(null); }, 15000);
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => { clearTimeout(timer); try { resolve(a.status.read(out, code, err)); } catch { resolve(null); } });
  });
}

export { onPath };
