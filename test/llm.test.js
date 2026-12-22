// The LLM part offline: every CLI backend through test/fake-cli.js, the API backend with a stand-in client,
// the fake backend, the schema checks, models and costs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiSchema } from '../src/llm/backends/api.js';
import { createLlm, LlmError, checkAnswer, jsonIn, strictSchema, resolveModel, aliasOf, costOf, addUsage, hasFallback } from '../src/llm/index.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-cli.js');
const SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict'], properties: { verdict: { type: 'string', enum: ['ok', 'no'] }, note: { type: 'string' } } };

// each test gets its own log; the fake CLI reads its settings from the environment
function withFake(kind, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-test-'));
  const log = path.join(dir, 'calls.jsonl');
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_CLI: kind, FAKE_CLI_LOG: log, ...extra });
  // a launcher, as an installed CLI is: a shell script, or a .cmd shim on Windows (which also tests its quoting)
  const cmd = path.join(dir, process.platform === 'win32' ? 'fake.cmd' : 'fake');
  if (process.platform === 'win32') fs.writeFileSync(cmd, `@"${process.execPath}" "${FAKE}" %*\r\n`);
  else fs.writeFileSync(cmd, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
  return {
    dir, cmd,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    restore: () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); },
  };
}
const PIXEL = { mediaType: 'image/png', data: Buffer.from('fake png bytes').toString('base64') };

test('Claude Code answers held to the schema, without tools or a saved session, with the system prompt and cost', async () => {
  const f = withFake('claude');
  try {
    const llm = createLlm({ backend: 'claude-code', command: f.cmd, model: 'sonnet', effort: 'high' });
    const r = await llm.ask({ system: 'You judge.', prompt: 'Is it ok?', schema: SCHEMA });
    assert.deepEqual(r.data, { verdict: 'ok' });
    assert.equal(r.costUsd, 0.0123);
    assert.equal(r.model, 'claude-sonnet-5-5');
    const [c] = f.calls();
    assert.equal(c.stdin, 'Is it ok?');
    for (const [flag, value] of [['--tools', ''], ['--model', 'sonnet'], ['--effort', 'high'], ['--system-prompt', 'You judge.'], ['--output-format', 'json']]) {
      assert.equal(c.args[c.args.indexOf(flag) + 1], value, flag);
    }
    assert.ok(c.args.includes('--no-session-persistence'));
    // a prompt in and an answer out: none of the CLI's own features
    assert.ok(c.args.includes('--strict-mcp-config') && c.args.includes('--disable-slash-commands'));
    assert.equal(c.env.CLAUDE_CODE_DISABLE_ATTACHMENTS, '1');
    assert.equal(c.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, '1');
    assert.deepEqual(JSON.parse(c.args[c.args.indexOf('--json-schema') + 1]), SCHEMA);
  } finally { f.restore(); }
});

test('Claude Code with a config folder uses that login, and keys in the environment are left out', async () => {
  const f = withFake('claude', { ANTHROPIC_API_KEY: 'sk-should-not-pass' });
  try {
    await createLlm({ backend: 'claude-code', command: f.cmd, configDir: path.join(f.dir, 'acct') }).ask({ prompt: 'x', schema: SCHEMA });
    const [c] = f.calls();
    assert.equal(c.env.CLAUDE_CONFIG_DIR, path.join(f.dir, 'acct'));
    assert.equal(c.env.ANTHROPIC_API_KEY, undefined);
  } finally { f.restore(); }
});

test('Claude Code gets images as content blocks of one stream-json message', async () => {
  const f = withFake('claude');
  try {
    const r = await createLlm({ backend: 'claude-code', command: f.cmd }).ask({ prompt: 'What is in it?', schema: SCHEMA, images: [PIXEL] });
    assert.deepEqual(r.data, { verdict: 'ok' });
    const [c] = f.calls();
    assert.equal(c.args[c.args.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(c.args[c.args.indexOf('--output-format') + 1], 'stream-json');
    const msg = JSON.parse(c.stdin.trim());
    assert.equal(msg.type, 'user');
    assert.deepEqual(msg.message.content.map((b) => b.type), ['image', 'text']);
    assert.equal(msg.message.content[0].source.data, PIXEL.data);
  } finally { f.restore(); }
});

test('without a schema the answer is text', async () => {
  const f = withFake('claude');
  try {
    const r = await createLlm({ backend: 'claude-code', command: f.cmd }).ask({ prompt: 'Say something' });
    assert.equal(r.data, null);
    assert.equal(r.text, 'plain text answer');
    assert.ok(!f.calls()[0].args.includes('--json-schema'));
  } finally { f.restore(); }
});

test('a signed-out CLI is not_signed_in, a missing one not_installed, a slow one a timeout', async () => {
  let f = withFake('claude', { FAKE_SIGNED_OUT: '1' });
  try {
    await assert.rejects(createLlm({ backend: 'claude-code', command: f.cmd }).ask({ prompt: 'x', schema: SCHEMA }), (e) => e instanceof LlmError && e.code === 'not_signed_in');
    assert.deepEqual(await createLlm({ backend: 'claude-code', command: f.cmd }).status(), { loggedIn: false, who: '' });
  } finally { f.restore(); }
  await assert.rejects(createLlm({ backend: 'claude-code', command: '/nonexistent/claude' }).ask({ prompt: 'x' }), (e) => e.code === 'not_installed' && /Install Claude Code/.test(e.message));
  f = withFake('claude', { FAKE_SLEEP: '3000' });
  try {
    await assert.rejects(createLlm({ backend: 'claude-code', command: f.cmd, timeoutSeconds: 0.5 }).ask({ prompt: 'x' }), (e) => e.code === 'timeout');
  } finally { f.restore(); }
});

test('status says who Claude Code and Codex are signed in as', async () => {
  let f = withFake('claude');
  try { assert.deepEqual(await createLlm({ backend: 'claude-code', command: f.cmd }).status(), { loggedIn: true, who: 'someone@example.com (Example)' }); } finally { f.restore(); }
  f = withFake('codex');
  try { assert.deepEqual(await createLlm({ backend: 'codex', command: f.cmd }).status(), { loggedIn: true, who: 'ChatGPT' }); } finally { f.restore(); }
  assert.equal(await createLlm({ backend: 'gemini', command: FAKE }).status(), null);
});

test('Codex runs read-only, held to a strict schema, with images as files and its own home folder', async () => {
  const f = withFake('codex', { OPENAI_API_KEY: 'sk-should-not-pass' });
  try {
    const r = await createLlm({ backend: 'codex', command: f.cmd, model: 'gpt-test', configDir: path.join(f.dir, 'codex-home') })
      .ask({ system: 'Rules.', prompt: 'Judge', schema: SCHEMA, images: [PIXEL] });
    assert.deepEqual(r.data, { verdict: 'ok' }, 'the nulls of the strict schema are taken out');
    const [c] = f.calls();
    assert.equal(c.args[c.args.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(c.args.includes('features.shell_tool=false'));
    assert.equal(c.env.OPENAI_API_KEY, undefined, 'a login of its own: no key from the environment');
    assert.deepEqual(c.schema.required, ['verdict', 'note'], 'every property is required');
    assert.deepEqual(c.schema.properties.note.type, ['string', 'null']);
    assert.deepEqual(c.images, [Buffer.from('fake png bytes').length]);
    assert.equal(c.env.CODEX_HOME, path.join(f.dir, 'codex-home'));
    assert.equal(c.stdin, 'Rules.\n\nJudge', 'the system prompt goes in front');
    assert.doesNotMatch(c.stdin, /# Answer format/);
  } finally { f.restore(); }
});

test('Gemini gets the schema in the prompt; an answer that does not fit is asked for once more', async () => {
  const f = withFake('gemini', { FAKE_BAD: '1' });
  try {
    const r = await createLlm({ backend: 'gemini', command: f.cmd }).ask({ prompt: 'Judge', schema: SCHEMA });
    assert.deepEqual(r.data, { verdict: 'ok' });
    assert.equal(r.tries, 2);
    const [first, second] = f.calls();
    assert.match(first.stdin, /# Answer format/);
    assert.match(second.stdin, /didn't fit the schema: answer is missing "verdict"/);
  } finally { f.restore(); }
  const g = withFake('gemini', { FAKE_BAD: '5' });
  try {
    await assert.rejects(createLlm({ backend: 'gemini', command: g.cmd }).ask({ prompt: 'Judge', schema: SCHEMA }), (e) => e.code === 'bad_answer' && e.problems[0] === 'answer is missing "verdict"');
    assert.equal(g.calls().length, 2);
  } finally { g.restore(); }
  await assert.rejects(createLlm({ backend: 'gemini', command: FAKE }).ask({ prompt: 'x', images: [PIXEL] }), /can't be sent images/);
});

test('your own command gets the schema file, the model and the images in the environment (names can be your own)', async () => {
  const f = withFake('command');
  try {
    const r = await createLlm({ backend: 'command', command: process.execPath, args: [FAKE], model: 'm1', schemaEnv: 'MY_SCHEMA' })
      .ask({ prompt: 'Judge', schema: SCHEMA, images: [PIXEL] });
    assert.deepEqual(r.data, { verdict: 'ok' });
    const [c] = f.calls();
    assert.deepEqual(c.schema, SCHEMA, 'the schema file exists while it runs');
    assert.equal(c.env.KEEPERKIT_MODEL, 'm1');
    assert.equal(c.env.KEEPERKIT_SCHEMA, undefined);
    assert.equal(c.images.length, 1);
    assert.ok(!fs.existsSync(path.dirname(c.env.KEEPERKIT_IMAGES)), 'the temp folder is gone afterwards');
  } finally { f.restore(); }
});

// a stand-in for the Anthropic client: records the request, answers what it's given
function fakeClient(answer) {
  const seen = [];
  return {
    seen,
    beta: { messages: { stream: (params, opts) => { seen.push({ params, opts }); return { finalMessage: async () => (typeof answer === 'function' ? answer(params) : answer) }; } } },
  };
}
const message = (text, extra = {}) => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1000, output_tokens: 100 }, ...extra });

test('the Claude API: structured output, adaptive thinking, effort, the fallback and the cost', async () => {
  const client = fakeClient(message('{"verdict":"no"}'));
  const llm = createLlm({ backend: 'api', client, model: 'opus', effort: 'medium' });
  const r = await llm.ask({ system: 'S', prompt: 'P', schema: SCHEMA, images: [{ mediaType: 'image/jpeg', buffer: Buffer.from('jpg') }] });
  assert.deepEqual(r.data, { verdict: 'no' });
  assert.equal(r.costUsd, (1000 * 4 + 100 * 20) / 1e6);
  const { params } = client.seen[0];
  assert.equal(params.model, 'claude-opus-5-5');
  assert.deepEqual(params.thinking, { type: 'adaptive' });
  assert.deepEqual(params.output_config, { effort: 'medium', format: { type: 'json_schema', schema: await apiSchema(SCHEMA) } });
  assert.deepEqual(params.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(params.fallbacks, 'default');
  assert.equal(params.system, 'S');
  assert.deepEqual(params.messages[0].content.map((b) => b.type), ['image', 'text']);
  assert.equal(params.messages[0].content[0].source.data, Buffer.from('jpg').toString('base64'));
  // Haiku has no server-side fallback
  const h = fakeClient(message('{"verdict":"ok"}', { model: 'claude-haiku-5-5' }));
  await createLlm({ backend: 'api', client: h, model: 'haiku' }).ask({ prompt: 'P', schema: SCHEMA });
  assert.equal(h.seen[0].params.betas, undefined);
  assert.equal(h.seen[0].params.fallbacks, undefined);
});

test('the Claude API: a refusal, a cut-off answer and an auth error each get their code', async () => {
  const refuse = fakeClient(message('', { stop_reason: 'refusal', stop_details: { explanation: 'policy' } }));
  await assert.rejects(createLlm({ backend: 'api', client: refuse }).ask({ prompt: 'x' }), (e) => e.code === 'refused' && /policy/.test(e.message));
  const cut = fakeClient(message('{"verd', { stop_reason: 'max_tokens' }));
  await assert.rejects(createLlm({ backend: 'api', client: cut }).ask({ prompt: 'x', schema: SCHEMA }), (e) => e.code === 'cut_off');
  const denied = { beta: { messages: { stream: () => ({ finalMessage: async () => { throw Object.assign(new Error('invalid x-api-key'), { status: 401 }); } }) } } };
  await assert.rejects(createLlm({ backend: 'api', client: denied }).ask({ prompt: 'x' }), (e) => e.code === 'not_signed_in');
});

test('the fake backend answers in turn, and its answers are checked like any other', async () => {
  const llm = createLlm({ backend: 'fake', answer: [{ nope: 1 }, { verdict: 'ok' }] });
  const r = await llm.ask({ prompt: 'x', schema: SCHEMA });
  assert.deepEqual(r.data, { verdict: 'ok' });
  assert.equal(r.tries, 2);
  assert.equal((await createLlm({ backend: 'fake', answer: () => 'hello' }).ask({ prompt: 'x' })).text, 'hello');
  assert.throws(() => createLlm({ backend: 'nope' }), /Unknown LLM backend/);
});

test('models, aliases and costs', () => {
  assert.equal(resolveModel('opus'), 'claude-opus-5-5');
  assert.equal(resolveModel(''), 'claude-opus-5-5');
  assert.equal(resolveModel('claude-some-future-model'), 'claude-some-future-model');
  assert.equal(aliasOf('claude-sonnet-5-5'), 'sonnet');
  assert.equal(hasFallback('claude-haiku-5-5'), false);
  assert.equal(costOf({ input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, server_tool_use: { web_search_requests: 2 } }, 'sonnet'), 2 + 10 + 0.1 + 0.02);
  assert.equal(costOf({ input_tokens: 1e6 }, 'unknown-model'), 4, 'unknown models cost as Opus');
  const sum = addUsage(addUsage({}, { input_tokens: 1, output_tokens: 2 }), { input_tokens: 3, server_tool_use: { web_search_requests: 1 } });
  assert.deepEqual(sum, { input_tokens: 4, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, web_search_requests: 1 });
});

test('answers: JSON found in text, and checked against the schema', () => {
  assert.deepEqual(jsonIn('Here:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(jsonIn('blah {"a":2} blah'), { a: 2 });
  assert.equal(jsonIn('no json'), null);
  assert.deepEqual(checkAnswer(SCHEMA, { verdict: 'ok' }), []);
  assert.deepEqual(checkAnswer(SCHEMA, { verdict: 'maybe', extra: 1 }), ['answer.verdict should be one of ok, no', 'answer has "extra", which isn\'t in the schema']);
  assert.deepEqual(checkAnswer({ type: 'array', items: { type: 'integer' } }, [1, 'x']), ['answer[1] should be integer, not string']);
  assert.deepEqual(strictSchema(SCHEMA).properties.verdict, SCHEMA.properties.verdict, 'required ones stay as they are');
});

const sdk = await import('@anthropic-ai/sdk/lib/transform-json-schema').then(() => true, () => false);
test('the Claude API gets a schema from zod in the form it takes (with the SDK installed)', { skip: !sdk && 'no @anthropic-ai/sdk here' }, async () => {
  // what z.toJSONSchema gives for an integer and a nullable object
  const zodLike = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', required: ['n', 'box'], properties: {
    n: { type: 'integer', minimum: -9007199254740991, maximum: 9007199254740991 },
    box: { anyOf: [{ type: 'object', required: ['x'], properties: { x: { type: 'number' } } }, { type: 'null' }] },
  } };
  const client = fakeClient(message('{"n":3,"box":null}'));
  const r = await createLlm({ backend: 'api', client }).ask({ prompt: 'P', schema: zodLike });
  assert.deepEqual(r.data, { n: 3, box: null });
  const sent = client.seen[0].params.output_config.format.schema;
  assert.equal(sent.$schema, undefined);
  assert.equal(sent.additionalProperties, false);
  assert.equal(sent.properties.n.minimum, undefined, 'a bound the API cannot hold goes into the description');
  assert.match(sent.properties.n.description, /minimum/);
  assert.equal(sent.properties.box.anyOf[0].additionalProperties, false);
});

test('answers: anyOf fits when one of its schemas does', () => {
  const s = { anyOf: [{ type: 'object', required: ['x'], properties: { x: { type: 'number' } } }, { type: 'null' }] };
  assert.deepEqual(checkAnswer(s, null), []);
  assert.deepEqual(checkAnswer(s, { x: 1 }), []);
  assert.deepEqual(checkAnswer(s, { x: 'a' }), ['answer.x should be number, not string']);
});
