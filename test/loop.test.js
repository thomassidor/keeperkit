// The tool loop against a scripted stand-in for the Anthropic client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop, loopOptions } from '../src/llm/index.js';

// answers in turn; records a copy of every request (as sent: with its cache breakpoint)
function scripted(...replies) {
  const seen = [];
  return {
    seen,
    beta: { messages: { stream: (params) => {
      seen.push(structuredClone(params));
      const r = replies[Math.min(seen.length - 1, replies.length - 1)];
      return { finalMessage: async () => (typeof r === 'function' ? r(params) : r) };
    } } },
  };
}
const reply = (content, stop = 'tool_use', extra = {}) => ({ model: 'claude-opus-5-5', stop_reason: stop, content, usage: { input_tokens: 100, output_tokens: 10 }, ...extra });
const call = (name, input = {}, id = `t_${name}`) => ({ type: 'tool_use', id, name, input });

test('the model calls tools until one finishes the task; results, images and errors go back to it', async () => {
  const client = scripted(
    reply([{ type: 'text', text: 'Looking.' }, call('look', { q: 'a' }), call('nope'), call('boom')]),
    reply([call('finish', { summary: 'done' })]),
    reply([{ type: 'text', text: 'never asked' }], 'end_turn'),
  );
  const ran = [];
  const r = await runToolLoop({
    client, system: 'S', prompt: 'Brief',
    tools: [
      { name: 'look', description: 'd', input_schema: { type: 'object' }, run: async (input) => { ran.push(input); return { text: 'found', image: { mediaType: 'image/png', data: 'AAA' } }; } },
      { name: 'boom', description: 'd', input_schema: { type: 'object' }, run: () => { throw new Error('broken'); } },
      { name: 'finish', description: 'd', input_schema: { type: 'object' }, run: () => 'ok' },
    ],
    isFinished: (c, res) => c.name === 'finish' && !res.isError,
  });
  assert.equal(r.outcome, 'finished');
  assert.equal(r.turns, 2, 'two requests');
  assert.equal(client.seen.length, 2);
  assert.deepEqual(ran, [{ q: 'a' }]);
  assert.equal(r.lastText, 'Looking.');
  const results = r.messages[2].content;
  assert.deepEqual(results.map((x) => x.tool_use_id), ['t_look', 't_nope', 't_boom'], 'all results in one message');
  assert.deepEqual(results[0].content.map((b) => b.type), ['text', 'image']);
  assert.equal(results[1].is_error, true);
  assert.match(results[2].content[0].text, /The tool failed: broken/);
  assert.equal(client.seen[0].tools.some((t) => 'run' in t), false, 'run() is not sent');
  assert.equal(r.costUsd, 2 * (100 * 4 + 10 * 20) / 1e6);
});

test('one cache breakpoint, on the newest block, and none left behind in the messages', async () => {
  const client = scripted(reply([call('t')]), reply([{ type: 'text', text: 'end' }], 'end_turn'));
  const r = await runToolLoop({ client, prompt: 'Brief', tools: [{ name: 't', description: 'd', input_schema: { type: 'object' }, run: () => 'x' }] });
  assert.equal(r.outcome, 'done');
  const count = (params) => JSON.stringify(params.messages).split('cache_control').length - 1;
  assert.equal(count(client.seen[0]), 1);
  assert.equal(client.seen[1].messages.at(-1).content.at(-1).cache_control.type, 'ephemeral');
  assert.equal(count(client.seen[1]), 1);
  assert.equal(JSON.stringify(r.messages).includes('cache_control'), false);
});

test('shouldStop ends the loop between turns with its reason; a refusal and max_tokens end it too', async () => {
  const forever = scripted(reply([call('t')]));
  const tools = [{ name: 't', description: 'd', input_schema: { type: 'object' }, run: () => 'x' }];
  const r = await runToolLoop({ client: forever, prompt: 'B', tools, shouldStop: ({ costUsd }) => (costUsd >= 0.001 ? 'the budget is used up' : null) });
  assert.equal(r.outcome, 'stopped');
  assert.equal(r.error, 'the budget is used up');
  assert.equal(forever.seen.length, 2);
  const refused = await runToolLoop({ client: scripted(reply([], 'refusal', { stop_details: { explanation: 'no' } })), prompt: 'B' });
  assert.equal(refused.outcome, 'refused');
  const cut = await runToolLoop({ client: scripted(reply([call('t')], 'max_tokens')), prompt: 'B', tools });
  assert.equal(cut.outcome, 'cut_off');
  const capped = await runToolLoop({ client: scripted(reply([call('t')])), prompt: 'B', tools, maxTurns: 3 });
  assert.equal(capped.outcome, 'max_turns');
  const failing = { beta: { messages: { stream: () => ({ finalMessage: async () => { throw new Error('overloaded'); } }) } } };
  const err = await runToolLoop({ client: failing, prompt: 'B' });
  assert.equal(err.outcome, 'error');
  assert.match(err.error, /overloaded/);
});

test('a paused turn is resumed, and onTurn sees every answer', async () => {
  const client = scripted(reply([{ type: 'text', text: 'searching' }], 'pause_turn'), reply([{ type: 'text', text: 'end' }], 'end_turn'));
  const turns = [];
  const r = await runToolLoop({ client, prompt: 'B', onTurn: ({ turn, costUsd }) => turns.push([turn, costUsd > 0]) });
  assert.equal(r.outcome, 'done');
  assert.deepEqual(turns, [[0, true], [1, true]]);
});

test('request options: context clearing, a task budget and the fallback, each only when it applies', () => {
  const o = loopOptions('claude-opus-5-5', { effort: 'high', tokenBudget: 300000 });
  assert.deepEqual(o.betas, ['context-management-2025-06-27', 'task-budgets-2026-03-13', 'server-side-fallback-2026-07-01']);
  assert.deepEqual(o.output_config, { effort: 'high', task_budget: { type: 'tokens', total: 300000 } });
  assert.equal(o.context_management.edits[0].trigger.value, 100000);
  const h = loopOptions('claude-haiku-5-5', { tokenBudget: 1000, contextClearing: false });
  assert.equal(h.betas, undefined);
  assert.equal(h.fallbacks, undefined);
  assert.equal(h.context_management, undefined);
  assert.deepEqual(h.output_config, { effort: 'high' });
});
