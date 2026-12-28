// The tool loop on the Claude Code CLI, against test/fake-cli.js: a real process that connects to the loop's MCP server
// and prints the CLI's events. Scripted for each case, and replaying runs recorded from Claude Code 2.1.358.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runToolLoop } from '../src/llm/index.js';
import { alive, until, withFake } from './helpers.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-code');
const tool = (name, run = () => 'ok', input_schema = { type: 'object' }) => ({ name, description: `Does ${name}.`, input_schema, run });
const call = (name, input = {}) => ({ name, input });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One run against the fake CLI. Afterwards nothing of it may be left: no process, no open port, no file.
async function run(spec, options = {}, env = {}) {
  const f = withFake('claude', { ...(spec ? { FAKE_LOOP: JSON.stringify(spec) } : {}), ...env });
  try {
    const r = await runToolLoop({ backend: 'claude-code', command: f.cmd, prompt: 'Brief', tools: [], ...options });
    const lines = f.calls();
    const notes = lines.filter((l) => l.loop).map((l) => l.loop);
    const started = notes.find((n) => n.pid);
    if (started) {
      assert.equal(await until(() => !alive(started.pid)), true, 'the CLI is gone');
      await assert.rejects(fetch(started.url, { method: 'POST', body: '{}' }), 'the port is closed');
      assert.equal(fs.existsSync(path.dirname(started.configFile)), false, 'the folder with the token is deleted');
    }
    return { r, notes, started, cli: lines.find((l) => l.args), results: notes.filter((n) => n.call) };
  } finally { f.restore(); }
}

test('the CLI calls the app\'s tools until one finishes the task, and nothing is left behind', async () => {
  const ran = [], turns = [], finished = [];
  const schema = { type: 'object', additionalProperties: false, required: ['q'], properties: { q: { type: 'string' } } };
  const { r, started, cli, results } = await run({ steps: [
    { text: 'Looking.', calls: [call('look', { q: 'a' }), call('look', { q: 7 }), call('boom'), call('nope')] },
    { calls: [call('finish', { summary: 'done' })], usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 40 } },
    { text: 'never said' },
  ], end: 'hang' }, {
    system: 'You are "the" mixer & more.', model: 'opus', effort: 'low', maxTurns: 7, name: 'app',
    tools: [
      tool('look', async (input, ctx) => { ran.push([input, ctx.call, ctx.turn, ctx.signal instanceof AbortSignal]); return { text: 'found', image: { mediaType: 'image/png', data: 'AAA' } }; }, schema),
      tool('boom', () => { throw new Error('broken'); }),
      tool('finish'),
    ],
    isFinished: (c, res) => { finished.push([c.name, Boolean(res.isError)]); return c.name === 'finish' && !res.isError; },
    onTurn: ({ turn, response, usage, rateLimit }) => turns.push([turn, response.stop_reason, response.content.map((b) => b.type).join(), usage.input_tokens, rateLimit?.status]),
  });
  assert.equal(r.outcome, 'finished');
  assert.deepEqual([r.error, r.errorCode], [null, null]);
  assert.equal(r.turns, 2);
  assert.equal(r.lastText, 'Looking.');
  assert.equal(r.cliVersion, '2.1.358');
  assert.equal(r.rateLimit.status, 'allowed');
  // the tools: the model's own id for the call, the turn, a signal
  assert.deepEqual(ran, [[{ q: 'a' }, { type: 'tool_use', id: 'toolu_1_1', name: 'look', input: { q: 'a' } }, 0, true]]);
  assert.deepEqual(finished, [['look', false], ['boom', true], ['finish', false]], 'not asked about calls that never ran');
  assert.deepEqual(turns, [[0, 'tool_use', 'text,tool_use,tool_use,tool_use,tool_use', 100, undefined], [1, 'tool_use', 'tool_use', 150, 'allowed']]);
  // usage: summed from the answers, as the CLI was ended before its own total
  assert.deepEqual([r.usage.input_tokens, r.usage.output_tokens, r.usage.cache_read_input_tokens], [150, 15, 40]);
  assert.deepEqual(Object.keys(r.byModel), ['claude-opus-5-5']);
  assert.ok(r.costUsd > 0);
  // what went back to the model
  const [found, bad, boom, nope, done] = results;
  assert.equal(done, undefined, 'the finishing call\'s result is not sent: the model would only start another answer');
  assert.deepEqual(found.result.content, [{ type: 'text', text: 'found' }, { type: 'image', data: 'AAA', mimeType: 'image/png' }]);
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /the input\.q should be string, not integer/);
  assert.match(boom.result.content[0].text, /The tool failed: broken/);
  assert.match(nope.error.message, /Unknown tool: nope/);
  // the transcript, as the CLI reported it
  assert.deepEqual(r.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(r.messages[1].content[1].name, 'mcp__app__look');
  // how the CLI was started: only the app's tools, no session, the prompt on stdin, nothing secret in the arguments
  const flag = (n) => cli.args[cli.args.indexOf(n) + 1];
  for (const n of ['-p', '--verbose', '--include-partial-messages', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(cli.args.includes(n), n);
  assert.deepEqual([flag('--output-format'), flag('--tools'), flag('--allowedTools'), flag('--max-turns'), flag('--model'), flag('--effort')], ['stream-json', '', 'mcp__app__*', '7', 'opus', 'low']);
  assert.equal(cli.stdin, 'Brief');
  assert.equal(started.system, 'You are "the" mixer & more.');
  assert.equal(cli.args.join(' ').includes('mixer'), false, 'the system prompt is in a file');
  assert.equal(cli.args.includes('--system-prompt'), false);
  assert.equal(started.token, true, 'a long random token');
  assert.equal(JSON.stringify(cli).includes('Bearer'), false, 'and it is in no argument or variable');
  assert.equal(path.dirname(flag('--mcp-config')), path.dirname(flag('--system-prompt-file')));
  assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  if (process.platform !== 'win32') assert.equal(started.mode, '600');
  assert.deepEqual(started.cwdFiles, [], 'the CLI runs in an empty folder');
  assert.deepEqual([cli.env.ENABLE_TOOL_SEARCH, cli.env.MCP_TOOL_TIMEOUT, cli.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT, cli.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS], ['false', '300000', '300000', '360000']);
});

test('a run the CLI ends itself: done, with the CLI\'s own totals and cost', async () => {
  const { r, cli } = await run({ steps: [{ calls: [call('t')] }, { text: 'All set.', usage: { output_tokens: 30 } }] }, { tools: [tool('t')], toolTimeoutSeconds: 90, configDir: '~/acct', ignoreApiKeys: true },
    { ANTHROPIC_API_KEY: 'sk-key' });
  assert.deepEqual([r.outcome, r.error, r.errorCode, r.turns, r.lastText], ['done', null, null, 2, 'All set.']);
  assert.equal(r.costUsd, 0.0123, 'the CLI\'s own estimate');
  assert.deepEqual([r.usage.input_tokens, r.usage.output_tokens], [200, 40]);
  assert.equal(r.byModel['claude-sonnet-5-5'].output_tokens, 40);
  assert.deepEqual([cli.env.MCP_TOOL_TIMEOUT, cli.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS], ['90000', '150000']);
  assert.equal(cli.env.ANTHROPIC_API_KEY, undefined, 'the login options of createLlm');
  assert.match(cli.env.CLAUDE_CONFIG_DIR, /acct$/);
  assert.equal(cli.args.includes('--system-prompt-file'), false, 'no system prompt, no file');
  assert.equal(cli.args.includes('--model'), false);
});

test('every other way a run ends, each with its outcome and error code', async () => {
  const tools = [tool('t')], steps = [{ calls: [call('t')] }];
  const of = async (spec, options) => { const { r } = await run(spec, { tools, ...options }); return [r.outcome, r.errorCode]; };
  assert.deepEqual(await of({ steps, end: 'max_turns' }), ['max_turns', null]);
  assert.deepEqual(await of({ steps: [{ text: 'No.', stop: 'refusal' }] }), ['refused', null]);
  assert.deepEqual(await of({ steps: [{ calls: [call('t')], stop: 'max_tokens' }] }), ['cut_off', null]);
  assert.deepEqual(await of({ steps: [{ stop: 'model_context_window_exceeded' }] }), ['cut_off', null]);
  assert.deepEqual(await of({ steps, end: 'error' }), ['error', 'failed']);
  assert.deepEqual(await of({ steps, end: 'signed_out' }), ['error', 'not_signed_in']);
  const limit = await run({ steps, end: 'limit' }, { tools });
  assert.deepEqual([limit.r.outcome, limit.r.errorCode, limit.r.turns], ['error', 'usage_limit', 1]);
  assert.equal(limit.r.rateLimit.status, 'rejected');
  assert.equal(limit.r.rateLimit.resetsAt, 1798486200, 'when it resets, for the app to say');
  assert.equal(limit.r.lastText, '', 'the CLI\'s own error message is not the model\'s text');
  const crash = await run({ steps, end: 'crash' }, { tools });
  assert.deepEqual([crash.r.outcome, crash.r.errorCode], ['error', 'failed']);
  assert.match(crash.r.error, /ended \(3\) without a result: Fatal: something broke inside\./);
  assert.equal(crash.r.turns, 1, 'what happened before it still counts');
  const old = await run({ unknownOption: '--include-partial-messages' }, { tools });
  assert.deepEqual([old.r.outcome, old.r.errorCode], ['error', 'failed']);
  assert.match(old.r.error, /unknown option '--include-partial-messages'.*may be too old: the loop was tested with 2\.1\.358/s);
  const missing = await runToolLoop({ backend: 'claude-code', command: '/nonexistent/claude', prompt: 'x', tools });
  assert.deepEqual([missing.outcome, missing.errorCode], ['error', 'not_installed']);
  assert.match(missing.error, /Install Claude Code/);
});

test('only the app\'s tools: another tool in the CLI\'s list, or a server that isn\'t connected, stops the run', async () => {
  let ran = 0;
  const tools = [tool('t', () => { ran++; return 'ok'; })], steps = [{ calls: [call('t')], deltaAfterMs: 150 }, { calls: [call('t')] }];
  const extra = await run({ steps, extraTools: ['Bash', 'ListMcpResourcesTool'] }, { tools });
  assert.deepEqual([extra.r.outcome, extra.r.errorCode], ['error', 'failed']);
  assert.match(extra.r.error, /offers tools that aren't the app's \(Bash, ListMcpResourcesTool\)/);
  assert.equal(ran, 0, 'no tool ran');
  const refused = await run({ steps: [{ text: 'I have no tools.' }], wrongToken: true }, { tools });
  assert.deepEqual([refused.r.outcome, refused.r.errorCode], ['error', 'failed']);
  assert.match(refused.r.error, /didn't connect to the app's tools: the "keeperkit" server is "failed"/);
  assert.equal(refused.notes.find((n) => n.connect).connect, 401, 'a wrong token gets a 401');
  const pending = await run({ steps: [], status: 'pending' }, { tools });
  assert.match(pending.r.error, /server is "pending"/);
  const fewer = await run({ steps: [] }, { tools: [...tools, tool('more')], name: 'x' }, { FAKE_REPLAY: path.join(FIXTURES, '2.1.358-server-refused.jsonl') });
  assert.match(fewer.r.error, /the "x" server is not listed/);
});

test('shouldStop runs before each tool call: the tool doesn\'t run, and the CLI is ended', async () => {
  const ran = [], asked = [];
  const { r, results } = await run({ steps: [{ calls: [call('edit', { n: 1 }), call('edit', { n: 2 }), call('edit', { n: 3 })] }, { calls: [call('edit', { n: 4 })] }], end: 'hang' }, {
    tools: [tool('edit', (input) => { ran.push(input.n); return 'ok'; })],
    shouldStop: ({ turn, usage, costUsd, messages }) => { asked.push([turn, usage.input_tokens, costUsd > 0, messages.length > 1]); return ran.length >= 2 ? 'the edit limit is reached' : null; },
  });
  assert.deepEqual([r.outcome, r.error, r.errorCode], ['stopped', 'the edit limit is reached', null]);
  assert.deepEqual(ran, [1, 2]);
  assert.deepEqual(asked, [[0, 100, true, true], [0, 100, true, true], [0, 100, true, true]], 'with the answer that made the call counted');
  assert.deepEqual(results.map((x) => x.result.content[0].text), ['ok', 'ok'], 'the third call\'s refusal is not sent: the CLI is ended instead');
});

test('calls made at the same time run one at a time, in order; concurrency lets them run together', async () => {
  const events = [];
  const slow = tool('slow', async ({ n }) => { events.push(`start ${n}`); await sleep(n === 1 ? 250 : 20); events.push(`end ${n}`); return 'ok'; });
  const spec = { steps: [{ calls: [call('slow', { n: 1 }), call('slow', { n: 2 })], parallel: true }] };
  await run(spec, { tools: [slow] });
  assert.equal(events.length, 4);
  assert.equal(events.indexOf(`end ${events[0].slice(6)}`), 1, 'the first to start has ended before the other starts');
  events.length = 0;
  await run(spec, { tools: [slow], concurrency: 2 });
  assert.deepEqual(events.slice(0, 2).sort(), ['start 1', 'start 2']);
});

test('a call that comes while the finishing tool runs, or after the run, changes nothing', async () => {
  const ran = [];
  const { r, results, started } = await run({ steps: [{ calls: [call('finish'), call('edit')], parallel: true }], end: 'hang' }, {
    tools: [tool('finish', async () => { ran.push('finish'); await sleep(150); return 'ok'; }), tool('edit', () => { ran.push('edit'); return 'ok'; })],
    isFinished: (c) => c.name === 'finish',
  });
  assert.equal(r.outcome, 'finished');
  assert.deepEqual(ran, ['finish']);
  const edit = results.find((x) => x.call.endsWith('edit'));
  if (edit?.result) assert.match(edit.result.content[0].text, /The run has ended: this call was not carried out/);
  await assert.rejects(fetch(started.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), 'the server is gone');
});

test('the signal stops the run during a tool call: the CLI is ended, and the tool is waited for', async () => {
  const stop = new AbortController();
  let sawSignal = false, settled = false;
  const { r } = await run({ steps: [{ calls: [call('edit')] }, { calls: [call('edit')] }], end: 'hang' }, {
    tools: [tool('edit', async (_input, ctx) => {
      setTimeout(() => stop.abort(), 20);
      await new Promise((res) => ctx.signal.addEventListener('abort', res, { once: true }));
      sawSignal = true;
      await sleep(150);   // putting things back
      settled = true;
      return 'reverted';
    })],
    signal: stop.signal,
  });
  assert.deepEqual([r.outcome, r.error, r.errorCode], ['stopped', 'stopped', null]);
  assert.equal(sawSignal, true);
  assert.equal(settled, true, 'the loop answers only once the tool is done');
  const before = await run({ steps: [{ calls: [call('edit')] }] }, { tools: [tool('edit')], signal: stop.signal });
  assert.deepEqual([before.r.outcome, before.r.turns, before.started], ['stopped', 0, undefined], 'a signal that fired already: the CLI is never started');
});

test('a run that takes too long is ended; a call the CLI gives up on tells the tool so', async () => {
  const started = Date.now();
  const slow = await run({ steps: [{ calls: [call('t')] }], end: 'hang' }, { tools: [tool('t')], timeoutSeconds: 1 });
  assert.deepEqual([slow.r.outcome, slow.r.errorCode, slow.r.turns], ['error', 'timeout', 1]);
  assert.match(slow.r.error, /took longer than 1 s/);
  assert.ok(Date.now() - started < 8000);
  const lingers = await run({ steps: [{ text: 'Done.' }], end: 'result_hang' }, { tools: [tool('t')] });
  assert.deepEqual([lingers.r.outcome, lingers.r.lastText], ['done', 'Done.'], 'a CLI that stays after its result is ended, and the result counts');
  let heard = false;
  const gone = await run({ steps: [{ calls: [call('render')], abandonAfterMs: 100 }, { text: 'It timed out.' }] }, {
    tools: [tool('render', async (_input, ctx) => { await new Promise((res) => ctx.signal.addEventListener('abort', res, { once: true })); heard = true; return 'stopped rendering'; })],
  });
  assert.equal(heard, true);
  assert.equal(gone.r.outcome, 'done');
  assert.equal(gone.results[0].abandoned, 'TimeoutError');
});

test('onTurn has seen an answer before its tools run, also when the answer\'s end comes late', async () => {
  const order = [];
  const { r } = await run({ steps: [{ calls: [call('t')], deltaAfterMs: 150 }, { calls: [call('t')], deltaAfterMs: 150 }] }, {
    tools: [tool('t', (_input, ctx) => { order.push(`tool in turn ${ctx.turn}`); return 'ok'; })],
    onTurn: ({ turn }) => order.push(`turn ${turn}`),
  });
  assert.equal(r.outcome, 'done');
  assert.deepEqual(order, ['turn 0', 'tool in turn 0', 'turn 1', 'tool in turn 1']);
  const thrown = await run({ steps: [{ calls: [call('t')] }], end: 'hang' }, { tools: [tool('t')], onTurn: () => { throw new Error('disk full'); } });
  assert.deepEqual([thrown.r.outcome, thrown.r.error, thrown.r.errorCode], ['error', 'disk full', 'failed']);
});

test('what the API alone can do is refused by name, and so is a prompt that isn\'t text', async () => {
  const on = (options) => runToolLoop({ backend: 'claude-code', command: '/nonexistent/claude', prompt: 'x', ...options });
  for (const key of ['client', 'messages', 'serverTools', 'maxTokens', 'tokenBudget', 'contextClearing', 'cache', 'fallback', 'request']) {
    await assert.rejects(on({ [key]: key === 'messages' || key === 'serverTools' ? [] : {} }), new RegExp(`${key} is for the Claude API only, not for the "claude-code" backend`));
  }
  await assert.rejects(on({ prompt: [{ type: 'text', text: 'x' }] }), /the prompt is text/);
  await assert.rejects(on({ prompt: '' }), /the prompt is text/);
  await assert.rejects(on({ system: [{ type: 'text', text: 'x' }] }), /the system prompt is text/);
  await assert.rejects(on({ name: 'my app' }), /the name "my app"/);
  await assert.rejects(on({ tools: [tool('a'), tool('a')] }), /two tools named "a"/);
});

// --- runs recorded from the real CLI (2.1.358, on a Claude plan), with ids renumbered and account details removed ---
const mixTools = (ran) => [
  tool('measure', ({ track }) => { ran.push(`measure ${track}`); return `Track ${track}: integrated -18.4 LUFS.`; }, { type: 'object', additionalProperties: false, required: ['track'], properties: { track: { type: 'string' } } }),
  tool('adjust', ({ track, gainDb }) => { ran.push(`adjust ${track} ${gainDb}`); return 'changed'; }, { type: 'object', required: ['track', 'gainDb'], properties: { track: { type: 'string' }, gainDb: { type: 'number', minimum: -6, maximum: 6 } } }),
  tool('finish_stage', () => { ran.push('finish_stage'); return 'Stage finished.'; }, { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } }),
];

test('a recorded run, to its end: three calls made at once, the CLI\'s totals, its limits', async () => {
  const ran = [], ids = [];
  const { r } = await run(null, { tools: mixTools(ran), name: 'app', isFinished: (c) => { ids.push(c.id); return false; } }, { FAKE_REPLAY: path.join(FIXTURES, '2.1.358-run.jsonl') });
  assert.deepEqual([r.outcome, r.errorCode, r.cliVersion], ['done', null, '2.1.358']);
  assert.deepEqual(ran, ['measure t1', 'measure t2', 'measure t3', 'finish_stage']);
  assert.deepEqual(ids, ['toolu_01', 'toolu_02', 'toolu_03', 'toolu_04'], 'the model\'s ids for the calls');
  assert.equal(r.turns, 3, 'three answers (the CLI counts five turns its own way)');
  assert.deepEqual([r.usage.input_tokens, r.usage.output_tokens, r.usage.cache_creation_input_tokens, r.usage.cache_read_input_tokens], [6, 323, 1183, 3490]);
  assert.equal(r.costUsd, 0.008323);
  assert.deepEqual(Object.keys(r.byModel), ['claude-sonnet-5-6']);
  assert.deepEqual([r.rateLimit.status, r.rateLimit.rateLimitType], ['allowed', 'five_hour']);
  assert.match(r.lastText, /t1, t2 and t3/);
});

test('a recorded run, ended at the finishing tool: usage summed from the answers', async () => {
  const ran = [], turns = [];
  const { r } = await run(null, { tools: mixTools(ran), name: 'app', isFinished: (c, res) => c.name === 'finish_stage' && !res.isError, onTurn: ({ turn, response }) => turns.push([turn, response.stop_reason]) },
    { FAKE_REPLAY: path.join(FIXTURES, '2.1.358-ended-at-finish.jsonl') });
  assert.deepEqual([r.outcome, r.errorCode], ['finished', null]);
  assert.deepEqual(ran, ['measure t1', 'adjust t1 -2', 'measure t1', 'finish_stage']);
  assert.deepEqual(turns, [[0, 'tool_use'], [1, 'tool_use'], [2, 'tool_use'], [3, 'tool_use']]);
  assert.deepEqual([r.usage.input_tokens, r.usage.output_tokens, r.usage.cache_creation_input_tokens, r.usage.cache_read_input_tokens], [8, 386, 697, 5129]);
  assert.ok(r.costUsd > 0, 'priced here, as the CLI gave no total');
});

test('a recorded run with a wrong token: the server is "failed", and the run is an error', async () => {
  const { r } = await run(null, { tools: mixTools([]), name: 'app' }, { FAKE_REPLAY: path.join(FIXTURES, '2.1.358-server-refused.jsonl') });
  assert.deepEqual([r.outcome, r.errorCode], ['error', 'failed']);
  assert.match(r.error, /the "app" server is "failed"/);
});
