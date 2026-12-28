// The same script on the fake backend and on the claude-code backend (against test/fake-cli.js): the app sees the same
// run. What a test of an app proves with backend: 'fake' then holds on the CLI too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop } from '../src/llm/index.js';
import { withFake } from './helpers.js';

const call = (name, input = {}) => ({ name, input });
const CASES = {
  'finished by a tool': [{ text: 'Measuring.', calls: [call('measure', { track: 't1' })] }, { calls: [call('adjust', { track: 't1', gainDb: -2 }), call('measure', { track: 't1' })] }, { calls: [call('finish', { summary: 'Done.' })] }, { text: 'never said' }],
  'done without a finishing tool': [{ calls: [call('measure', { track: 't1' })] }, { text: 'That is all.' }],
  'stopped by shouldStop': [{ calls: [call('adjust', { track: 't1', gainDb: 1 }), call('adjust', { track: 't1', gainDb: 1 })] }, { calls: [call('adjust', { track: 't1', gainDb: 1 })] }, { calls: [call('adjust', { track: 't1', gainDb: 1 })] }],
  'a wrong input, then a tool that throws, then done': [{ calls: [call('adjust', { track: 't1', gainDb: 40 }), call('adjust', { track: 7 })] }, { calls: [call('measure', { track: 'gone' })] }, { text: 'I give up.' }],
  'a finishing tool that fails doesn\'t finish': [{ calls: [call('finish', {})] }, { calls: [call('finish', { summary: 'Now.' })] }],
  refused: [{ calls: [call('measure', { track: 't1' })] }, { text: 'I won\'t.', stop: 'refusal' }],
  'cut off': [{ text: 'A long answer that', stop: 'max_tokens' }],
  'out of context': [{ calls: [call('measure', { track: 't1' })] }, { stop: 'model_context_window_exceeded' }],
};

async function on(backend, steps) {
  const log = [];
  let gain = 0;
  const tools = [
    { name: 'measure', input_schema: { type: 'object', additionalProperties: false, required: ['track'], properties: { track: { type: 'string' } } },
      run: ({ track }, ctx) => { if (track === 'gone') throw new Error('no such track'); log.push(`measure ${track} in turn ${ctx.turn}`); return `${-18 + gain} LUFS`; } },
    { name: 'adjust', input_schema: { type: 'object', required: ['track', 'gainDb'], properties: { track: { type: 'string' }, gainDb: { type: 'number', minimum: -6, maximum: 6 } } },
      run: ({ gainDb }, ctx) => { gain += gainDb; log.push(`adjust ${gainDb} in turn ${ctx.turn}`); return 'changed'; } },
    { name: 'finish', input_schema: { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } }, run: () => { log.push('finish'); return 'ok'; } },
  ];
  const options = {
    backend, prompt: 'Mix it.', tools,
    isFinished: (c, r) => { log.push(`result of ${c.name}: ${r.isError ? 'error: ' : ''}${r.text}`); return c.name === 'finish' && !r.isError; },
    shouldStop: ({ turn }) => (gain >= 2 ? `enough, in turn ${turn}` : null),
    onTurn: ({ turn, response }) => { log.push(`answer ${turn}: ${response.stop_reason}, ${response.content.map((b) => b.type).join('+') || 'empty'}`); },
  };
  let r;
  if (backend === 'fake') r = await runToolLoop({ ...options, script: steps });
  else {
    const f = withFake('claude', { FAKE_LOOP: JSON.stringify({ steps, end: 'result' }) });
    try { r = await runToolLoop({ ...options, command: f.cmd }); } finally { f.restore(); }
  }
  return { outcome: r.outcome, error: r.error, errorCode: r.errorCode, turns: r.turns, lastText: r.lastText, log };
}

for (const [name, steps] of Object.entries(CASES)) {
  test(`fake and claude-code agree: ${name}`, async () => {
    const fake = await on('fake', steps);
    assert.deepEqual(await on('claude-code', steps), fake);
    assert.notEqual(fake.outcome, 'error');
  });
}

test('the cases cover every outcome a script can reach without a failure', async () => {
  const seen = new Set();
  for (const steps of Object.values(CASES)) seen.add((await on('fake', steps)).outcome);
  assert.deepEqual([...seen].sort(), ['cut_off', 'done', 'finished', 'refused', 'stopped']);
});
