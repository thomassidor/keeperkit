// A real run of the tool loop on the Claude Code CLI, on your own login. Not part of `npm test`: it needs the CLI,
// signed in, and uses a little of your plan (a few cents at list price).
//
//   node test/manual/real-run.js            three short runs: finished, stopped, done
//   node test/manual/real-run.js --slow     also a tool that takes 70 s (past the CLI's default limit of a minute)
//   node test/manual/real-run.js --model opus --command /path/to/claude
//
// Run it from a plain terminal: inside a Claude Code session the CLI inherits that session's settings.
import { runToolLoop } from '../../src/llm/index.js';

const args = process.argv.slice(2);
const arg = (n, fallback) => (args.includes(n) ? args[args.indexOf(n) + 1] : fallback);
const base = { backend: 'claude-code', model: arg('--model', 'sonnet'), effort: 'low', command: arg('--command'), name: 'mixer', timeoutSeconds: 300 };
const system = 'You are a mixing assistant in a test. Use only the tools you are given, and say very little.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

function mixer({ slowMs = 0 } = {}) {
  const levels = { t1: -18.4, t2: -12.1 }, log = [];
  const track = { type: 'string', enum: ['t1', 't2'] };
  return {
    log, levels,
    tools: [
      { name: 'measure', description: 'Measures the loudness of a track, in LUFS.', input_schema: { type: 'object', additionalProperties: false, required: ['track'], properties: { track } },
        run: ({ track: t }) => { log.push(`measure ${t}`); return `Track ${t}: integrated ${levels[t].toFixed(1)} LUFS.`; } },
      { name: 'adjust', description: 'Changes the gain of a track by gainDb decibels (-6 to 6).', input_schema: { type: 'object', additionalProperties: false, required: ['track', 'gainDb'], properties: { track, gainDb: { type: 'number', minimum: -6, maximum: 6 } } },
        run: async ({ track: t, gainDb }) => { if (slowMs) await sleep(slowMs); levels[t] += gainDb; log.push(`adjust ${t} ${gainDb}`); return `Track ${t} is now at ${levels[t].toFixed(1)} LUFS.`; } },
      { name: 'finish_stage', description: 'Ends the stage. Call it once, when the work is done.', input_schema: { type: 'object', additionalProperties: false, required: ['summary'], properties: { summary: { type: 'string' } } },
        run: ({ summary }) => { log.push('finish_stage'); return `Stage finished: ${summary}`; } },
    ],
  };
}

async function check(title, options, expect) {
  const started = Date.now();
  let turns = 0;
  const r = await runToolLoop({ ...base, system, ...options, onTurn: () => { turns++; } });
  const problems = expect(r).filter(Boolean);
  if (turns !== r.turns) problems.push(`onTurn was called ${turns} times for ${r.turns} turns`);
  if (problems.length) failed++;
  console.log(`\n${problems.length ? 'FAILED' : 'ok'}: ${title}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  console.log(`  outcome ${r.outcome}${r.error ? ` (${r.error})` : ''}${r.errorCode ? ` [${r.errorCode}]` : ''}, ${r.turns} turns, CLI ${r.cliVersion}, models ${Object.keys(r.byModel).join(', ') || 'none'}`);
  console.log(`  usage ${JSON.stringify(r.usage)}, cost at list price $${r.costUsd.toFixed(4)}, limit ${r.rateLimit ? `${r.rateLimit.status} (${r.rateLimit.rateLimitType})` : 'not reported'}`);
  for (const p of problems) console.log(`  - ${p}`);
  return r;
}

{
  const m = mixer();
  await check('a tool finishes the run', {
    prompt: 'Measure t1. Lower it by 2 dB. Measure it again. Then call finish_stage with a one-line summary.',
    tools: m.tools, isFinished: (c, res) => c.name === 'finish_stage' && !res.isError,
  }, (r) => [
    r.outcome !== 'finished' && `outcome is ${r.outcome}, not finished`,
    m.log.join(', ') !== 'measure t1, adjust t1 -2, measure t1, finish_stage' && `the tools ran as: ${m.log.join(', ')}`,
    !(r.usage.output_tokens > 0) && 'no usage',
    !r.rateLimit && 'no limits reported',
  ]);
}
{
  const m = mixer();
  await check('shouldStop ends it before the third change', {
    prompt: 'Lower t1 by 1 dB five times, one call at a time. Then call finish_stage.',
    tools: m.tools, shouldStop: () => (m.log.filter((l) => l.startsWith('adjust')).length >= 2 ? 'two changes are enough' : null),
  }, (r) => [
    r.outcome !== 'stopped' && `outcome is ${r.outcome}, not stopped`,
    r.error !== 'two changes are enough' && `the reason is ${r.error}`,
    m.log.filter((l) => l.startsWith('adjust')).length !== 2 && `the tools ran as: ${m.log.join(', ')}`,
  ]);
}
{
  const m = mixer();
  await check('the model ends it itself', {
    prompt: 'Measure t2 and tell me the number. Do not call finish_stage.',
    tools: m.tools,
  }, (r) => [
    r.outcome !== 'done' && `outcome is ${r.outcome}, not done`,
    !/12\.1/.test(r.lastText) && `the last text is: ${r.lastText}`,
    !(r.costUsd > 0) && 'no cost',
  ]);
}
if (args.includes('--slow')) {
  const m = mixer({ slowMs: 70_000 });
  await check('a tool that takes 70 s', {
    prompt: 'Lower t1 by 2 dB (this takes a while: wait for it). Then call finish_stage with a one-line summary.',
    tools: m.tools, isFinished: (c, res) => c.name === 'finish_stage' && !res.isError,
  }, (r) => [
    r.outcome !== 'finished' && `outcome is ${r.outcome}, not finished`,
    m.log.join(', ') !== 'adjust t1 -2, finish_stage' && `the tools ran as: ${m.log.join(', ')}`,
  ]);
}

console.log(failed ? `\n${failed} failed.` : '\nAll passed.');
process.exit(failed ? 1 : 0);
