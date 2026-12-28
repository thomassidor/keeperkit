// The tool loop on a script (backend "fake"): the tools really run, with the rules of the loop on the Claude Code CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop } from '../src/llm/index.js';

const tool = (name, run = () => 'ok', input_schema = { type: 'object' }) => ({ name, description: 'd', input_schema, run });
const call = (name, input = {}) => ({ name, input });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fake = (options) => runToolLoop({ backend: 'fake', prompt: 'Brief', ...options });

test('the script calls tools until one finishes the task; results, images and errors go back', async () => {
  const ran = [], turns = [];
  const r = await fake({
    script: [
      { text: 'Looking.', calls: [call('look', { q: 'a' }), call('nope'), call('boom')], usage: { input_tokens: 100, output_tokens: 10 } },
      { calls: [call('finish', { summary: 'done' })], usage: { input_tokens: 100, output_tokens: 10 } },
      { text: 'never asked' },
    ],
    tools: [
      tool('look', async (input, ctx) => { ran.push([input, ctx.call.name, ctx.turn, ctx.signal instanceof AbortSignal]); return { text: 'found', image: { mediaType: 'image/png', data: 'AAA' } }; }),
      tool('boom', () => { throw new Error('broken'); }),
      tool('finish'),
    ],
    isFinished: (c, res) => c.name === 'finish' && !res.isError,
    onTurn: ({ turn, response, usage }) => turns.push([turn, response.stop_reason, usage.input_tokens]),
  });
  assert.equal(r.outcome, 'finished');
  assert.equal(r.error, null);
  assert.equal(r.errorCode, null);
  assert.equal(r.turns, 2);
  assert.deepEqual(ran, [[{ q: 'a' }, 'look', 0, true]]);
  assert.equal(r.lastText, 'Looking.');
  assert.deepEqual(turns, [[0, 'tool_use', 100], [1, 'tool_use', 200]]);
  const results = r.messages[2].content;
  assert.deepEqual(results.map((x) => x.tool_use_id), r.messages[1].content.filter((b) => b.type === 'tool_use').map((b) => b.id), 'all results in one message');
  assert.deepEqual(results[0].content.map((b) => b.type), ['text', 'image']);
  assert.match(results[1].content[0].text, /There is no tool "nope"/);
  assert.equal(results[1].is_error, true);
  assert.match(results[2].content[0].text, /The tool failed: broken/);
  assert.equal(r.usage.input_tokens, 200);
  assert.ok(r.costUsd > 0);
  assert.equal(r.rateLimit, null);
});

test('input that doesn\'t fit the tool\'s schema goes back as an error, and the tool doesn\'t run', async () => {
  let ran = 0, seen;
  const schema = { type: 'object', additionalProperties: false, required: ['track', 'gainDb'], properties: { track: { type: 'string' }, gainDb: { type: 'number', minimum: -6, maximum: 6 } } };
  const r = await fake({
    script: ({ turn, results }) => {
      if (turn === 0) return { calls: [call('adjust', { track: 't1', gainDb: 12 }), call('adjust', { track: 7 }), call('adjust', { track: 't1', gainDb: -2, extra: 1 })] };
      if (turn === 1) { seen = results; return { calls: [call('adjust', { track: 't1', gainDb: -2 })] }; }
      return null;
    },
    tools: [tool('adjust', () => { ran++; return 'changed'; }, schema)],
  });
  assert.equal(r.outcome, 'done');
  assert.equal(ran, 1, 'only the call that fits');
  assert.deepEqual(seen.map((x) => x.isError), [true, true, true]);
  assert.match(seen[0].text, /the input\.gainDb should be at most 6/);
  assert.match(seen[1].text, /the input\.track should be string, not integer/);
  assert.match(seen[1].text, /missing "gainDb"/);
  assert.match(seen[2].text, /has "extra", which isn't in the schema/);
});

test('shouldStop runs before each tool call: the tool doesn\'t run, and the run ends with its reason', async () => {
  const ran = [], asked = [];
  const r = await fake({
    script: [{ calls: [call('edit', { n: 1 }), call('edit', { n: 2 }), call('edit', { n: 3 })] }, { calls: [call('edit', { n: 4 })] }],
    tools: [tool('edit', (input) => { ran.push(input.n); return 'ok'; })],
    shouldStop: ({ turn, usage, costUsd, messages }) => { asked.push([turn, typeof costUsd, Boolean(usage), messages.length]); return ran.length >= 2 ? 'the edit limit is reached' : null; },
  });
  assert.equal(r.outcome, 'stopped');
  assert.equal(r.error, 'the edit limit is reached');
  assert.equal(r.errorCode, null);
  assert.deepEqual(ran, [1, 2]);
  assert.deepEqual(asked, [[0, 'number', true, 2], [0, 'number', true, 2], [0, 'number', true, 2]], 'not asked again once it said stop');
  const results = r.messages[2].content;
  assert.match(results[2].content[0].text, /The run has ended/);
  assert.equal(r.turns, 1);
});

test('calls made at the same time run one at a time, in order; concurrency lets them run together', async () => {
  const events = [];
  const slow = tool('slow', async ({ n }) => { events.push(`start ${n}`); await sleep(n === 1 ? 60 : 10); events.push(`end ${n}`); return 'ok'; });
  const script = [{ calls: [call('slow', { n: 1 }), call('slow', { n: 2 }), call('slow', { n: 3 })] }];
  await fake({ script, tools: [slow] });
  assert.deepEqual(events, ['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
  events.length = 0;
  await fake({ script, tools: [slow], concurrency: 2 });
  assert.deepEqual(events, ['start 1', 'start 2', 'end 2', 'start 3', 'end 3', 'end 1']);
});

test('once a tool has finished the task, calls after it are refused', async () => {
  const ran = [];
  const r = await fake({
    script: [{ calls: [call('finish'), call('edit')] }],
    tools: [tool('finish', () => { ran.push('finish'); return 'ok'; }), tool('edit', () => { ran.push('edit'); return 'ok'; })],
    isFinished: (c) => c.name === 'finish',
  });
  assert.equal(r.outcome, 'finished');
  assert.deepEqual(ran, ['finish']);
});

test('every other outcome: done, refused, cut_off, max_turns, and an error with its code', async () => {
  const tools = [tool('t')];
  assert.equal((await fake({ script: [{ text: 'All good.' }], tools })).outcome, 'done');
  const out = await fake({ script: [{ calls: [call('t')] }], tools });
  assert.equal(out.outcome, 'done', 'a script that has run out is the model answering without a call');
  assert.equal(out.turns, 1);
  const refused = await fake({ script: [{ stop: 'refusal' }], tools });
  assert.deepEqual([refused.outcome, refused.error], ['refused', 'the model declined']);
  assert.equal((await fake({ script: [{ calls: [call('t')], stop: 'max_tokens' }], tools })).outcome, 'cut_off');
  assert.equal((await fake({ script: [{ stop: 'model_context_window_exceeded' }], tools })).outcome, 'cut_off');
  const capped = await fake({ script: () => ({ calls: [call('t')] }), tools, maxTurns: 3 });
  assert.deepEqual([capped.outcome, capped.turns], ['max_turns', 3]);
  const limit = await fake({ script: [{ calls: [call('t')], rateLimit: { status: 'allowed_warning' } }, { error: 'usage_limit', message: 'The plan\'s limit is reached.' }], tools });
  assert.deepEqual([limit.outcome, limit.errorCode, limit.error, limit.turns], ['error', 'usage_limit', 'The plan\'s limit is reached.', 1]);
  assert.deepEqual(limit.rateLimit, { status: 'allowed_warning' });
  const failed = await fake({ script: [{ error: true }], tools });
  assert.deepEqual([failed.outcome, failed.errorCode], ['error', 'failed']);
});

test('one of the app\'s own functions throwing ends the run as an error', async () => {
  const tools = [tool('t')], script = [{ calls: [call('t')] }, { calls: [call('t')] }];
  const a = await fake({ script, tools, onTurn: () => { throw new Error('disk full'); } });
  assert.deepEqual([a.outcome, a.error, a.errorCode], ['error', 'disk full', 'failed']);
  const b = await fake({ script, tools, shouldStop: () => { throw new Error('no budget'); } });
  assert.deepEqual([b.outcome, b.error, b.errorCode], ['error', 'no budget', 'failed']);
  const c = await fake({ script, tools, isFinished: () => { throw new Error('bad check'); } });
  assert.deepEqual([c.outcome, c.error, c.errorCode], ['error', 'bad check', 'failed']);
});

test('the signal stops the run during a tool call: the tool sees it, and is waited for', async () => {
  const stop = new AbortController();
  let sawSignal = false, settled = false;
  const r = await fake({
    script: [{ calls: [call('edit'), call('edit')] }, { calls: [call('edit')] }],
    tools: [tool('edit', async (_input, ctx) => {
      setTimeout(() => stop.abort(), 10);
      await new Promise((res) => ctx.signal.addEventListener('abort', res, { once: true }));
      sawSignal = true;
      await sleep(40);   // putting things back
      settled = true;
      return 'reverted';
    })],
    signal: stop.signal,
  });
  assert.deepEqual([r.outcome, r.error], ['stopped', 'stopped']);
  assert.equal(sawSignal, true);
  assert.equal(settled, true, 'the loop answers only once the tool is done');
  assert.equal(r.turns, 1);
  const before = await fake({ script: [{ calls: [call('edit')] }], tools: [tool('edit', () => { throw new Error('never'); })], signal: stop.signal });
  assert.deepEqual([before.outcome, before.turns], ['stopped', 0], 'a signal that fired already: nothing runs');
});

test('options for the API only are refused, and so are bad tools and unknown backends', async () => {
  for (const [key, value] of [['client', {}], ['messages', []], ['serverTools', []], ['maxTokens', 100], ['tokenBudget', 50000], ['contextClearing', false], ['cache', false], ['fallback', false], ['request', {}]]) {
    await assert.rejects(fake({ script: [], [key]: value }), new RegExp(`${key} is for the Claude API only, not for the "fake" backend`));
  }
  await assert.rejects(fake({ script: [], client: {}, cache: true }), /client, cache are for the Claude API only/);
  await assert.rejects(runToolLoop({ backend: 'codex', prompt: 'x' }), /no "codex" backend: one of api, /);
  await assert.rejects(fake({ tools: [{ name: 'a' }] }), /each tool needs a name and a run/);
  await assert.rejects(fake({ tools: [tool('a b')] }), /"a b" should be 1 to 64 letters/);
  await assert.rejects(fake({ tools: [tool('a'), tool('a')] }), /two tools named "a"/);
});

test('on the API, the result says what kind of error ended the run, and backend "api" is the default', async () => {
  const failing = { beta: { messages: { stream: () => ({ finalMessage: async () => { throw Object.assign(new Error('bad key'), { status: 401 }); } }) } } };
  const r = await runToolLoop({ backend: 'api', client: failing, prompt: 'B' });
  assert.deepEqual([r.outcome, r.errorCode], ['error', 'not_signed_in']);
  const ok = { beta: { messages: { stream: () => ({ finalMessage: async () => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hi' }], usage: {} }) }) } } };
  const done = await runToolLoop({ client: ok, prompt: 'B', onTurn: () => {} });
  assert.deepEqual([done.outcome, done.errorCode], ['done', null]);
  const own = await runToolLoop({ client: ok, prompt: 'B', onTurn: () => { throw new Error('mine'); } });
  assert.deepEqual([own.outcome, own.errorCode], ['error', 'failed']);
});
