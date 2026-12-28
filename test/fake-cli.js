#!/usr/bin/env node
// A stand-in for the claude, codex and gemini CLIs and for "your own command" (FAKE_CLI says which). It
// writes each call (args, some env, stdin) as a line to FAKE_CLI_LOG and answers FAKE_ANSWER (JSON) the way
// that CLI does. FAKE_SIGNED_OUT=1 answers as a signed-out CLI; FAKE_BAD=n gives n answers that miss "verdict";
// FAKE_SLEEP=ms waits first; FAKE_LIMIT=1 answers as a CLI whose plan limit is reached. It never calls anything.
import fs from 'node:fs';

const kind = process.env.FAKE_CLI || 'claude';
const args = process.argv.slice(2);
const log = process.env.FAKE_CLI_LOG;
let stdin = '';
if (!(kind === 'claude' && args[0] === 'auth') && !(kind === 'codex' && args[0] === 'login')) for await (const c of process.stdin) stdin += c;
const envKeys = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME', 'OPENAI_API_KEY', 'CLAUDE_CODE_DISABLE_ATTACHMENTS', 'CLAUDE_CODE_DISABLE_FILE_MENTIONS',
  'ENABLE_TOOL_SEARCH', 'MCP_TOOL_TIMEOUT', 'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT', 'CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS', 'KEEPERKIT_SCHEMA', 'KEEPERKIT_MODEL', 'KEEPERKIT_IMAGES', 'MY_SCHEMA'];
const schemaPath = process.env.KEEPERKIT_SCHEMA || process.env.MY_SCHEMA || (args.includes('--output-schema') ? args[args.indexOf('--output-schema') + 1] : null);
const images = args.flatMap((a, i) => (a === '--image' ? [args[i + 1]] : [])).concat((process.env.KEEPERKIT_IMAGES || '').split('\n').filter(Boolean));
let n = 0;
if (log) {
  n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  fs.appendFileSync(log, JSON.stringify({ args, stdin, env: Object.fromEntries(envKeys.map((k) => [k, process.env[k]])),
    schema: schemaPath && fs.existsSync(schemaPath) ? JSON.parse(fs.readFileSync(schemaPath, 'utf8')) : null,
    images: images.map((f) => (fs.existsSync(f) ? fs.statSync(f).size : -1)) }) + '\n');
}
if (process.env.FAKE_SLEEP) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_SLEEP)));
const out = (s) => process.stdout.write(typeof s === 'string' ? s : JSON.stringify(s));
const answer = n < Number(process.env.FAKE_BAD || 0) ? { other: 1 } : JSON.parse(process.env.FAKE_ANSWER || '{"verdict":"ok"}');
const signedOut = process.env.FAKE_SIGNED_OUT === '1';

if (kind === 'claude') {
  // with tools: the loop (fake-claude-loop.js)
  if (args.includes('--mcp-config')) {
    const { runLoop } = await import('./fake-claude-loop.js');
    await runLoop({ args, note: (o) => log && fs.appendFileSync(log, JSON.stringify({ loop: o }) + '\n') });
  }
  if (args[0] === 'auth') { out({ loggedIn: !signedOut, email: signedOut ? undefined : 'someone@example.com', orgName: 'Example' }); process.exit(0); }
  // a limit: the status says so, or with stream-json a rate_limit_event; the wording is made up and not relied on
  const limit = process.env.FAKE_LIMIT === '1';
  const res = signedOut ? { type: 'result', is_error: true, result: 'Not logged in · Please run /login' }
    : limit ? { type: 'result', subtype: 'success', is_error: true, api_error_status: args.includes('stream-json') ? null : 429, result: 'No more use for now.' }
    : { type: 'result', subtype: 'success', is_error: false, result: args.includes('--json-schema') ? '' : 'plain text answer',
      structured_output: args.includes('--json-schema') ? answer : undefined, total_cost_usd: 0.0123, modelUsage: { 'claude-sonnet-5-5': {} }, usage: { input_tokens: 10, output_tokens: 5 } };
  if (args.includes('stream-json')) {
    out(JSON.stringify({ type: 'system', subtype: 'init' }) + '\n'
      + (limit ? JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1798486200 } }) + '\n' : '') + JSON.stringify(res) + '\n');
  } else out(res);
  process.exit(signedOut || limit ? 1 : 0);
}
if (kind === 'codex') {
  if (args[0] === 'login') { process.stderr.write(signedOut ? 'Not logged in\n' : 'Logged in using ChatGPT\n'); process.exit(signedOut ? 1 : 0); }
  if (signedOut) { process.stderr.write('Error: not logged in. Run codex login.\n'); process.exit(1); }
  fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({ ...answer, note: null }));
  process.exit(0);
}
if (kind === 'gemini') { out(signedOut ? { error: { message: 'Please sign in (authentication required)' } } : { response: '```json\n' + JSON.stringify(answer) + '\n```' }); process.exit(0); }
out(answer);
