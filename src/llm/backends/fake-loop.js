// The tool loop without a model, for tests and demos: a script says what the model answers, turn by turn, and the
// tools really run, with the same callbacks and outcomes as the loop on the Claude Code CLI (tool-call.js).
//
//   script: [
//     { text: 'Measuring.', calls: [{ name: 'measure', input: { track: 't1' } }] },
//     { calls: [{ name: 'finish_stage', input: { summary: 'Done.' } }] },
//   ]
//
// A step is one answer: text, calls, usage ({ input_tokens, output_tokens }), stop ('refusal', 'max_tokens' or
// 'model_context_window_exceeded') and rateLimit (as the CLI reports it). { error: 'usage_limit', message } ends the run
// as the CLI failing would. The script can also be a function ({ turn, results, messages }) => step, to answer to
// what the tools returned; null, or a script that has run out, is the model answering without a tool call.
import { addUsage, costByModel } from '../cost.js';
import { createToolCalls, resultBlock } from '../tool-call.js';

const CUT_OFF = { max_tokens: 'a reply was cut off (max_tokens)', model_context_window_exceeded: 'a reply was cut off (the context window is full)' };

export async function runFakeLoop({
  script = [], model = 'fake', prompt = '', tools = [], maxTurns = 250, concurrency = 1,
  isFinished = () => false, shouldStop = () => null, onTurn = () => {}, signal = undefined,
} = {}) {
  const msgs = [{ role: 'user', content: prompt }];
  const usage = {}, byModel = {};
  let outcome = null, error = null, errorCode = null, lastText = '', rateLimit = null, turn = 0, answers = 0, results = [], made = 0;
  const costUsd = () => costByModel(byModel);
  const calls = createToolCalls({ tools, isFinished, shouldStop, concurrency, state: () => ({ turn, costUsd: costUsd(), usage, messages: msgs }) });
  const stop = () => calls.end('stopped', 'stopped');
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });

  try {
    for (; turn < maxTurns && !outcome && !calls.ended; turn++) {
      const step = typeof script === 'function' ? await script({ turn, results, messages: msgs }) : script[turn];
      if (calls.ended) break;
      if (!step) { outcome = 'done'; break; }
      if (step.error) {
        outcome = 'error';
        errorCode = step.error === true ? 'failed' : String(step.error);
        error = step.message || `The script ended the run with ${errorCode}.`;
        break;
      }
      addUsage(usage, step.usage, model);
      addUsage(byModel[model] ||= {}, step.usage, model);
      if (step.rateLimit) rateLimit = step.rateLimit;
      const uses = (step.calls || []).map((c) => ({ type: 'tool_use', id: c.id || `fake_${++made}`, name: c.name, input: c.input || {} }));
      const content = [...(step.text ? [{ type: 'text', text: step.text }] : []), ...uses];
      const stopReason = step.stop || (uses.length ? 'tool_use' : 'end_turn');
      msgs.push({ role: 'assistant', content });
      answers++;
      lastText = step.text || lastText;
      await onTurn({ turn, response: { model, content, stop_reason: stopReason, usage: step.usage || {} }, messages: msgs, usage, costUsd: costUsd(), rateLimit });
      if (stopReason === 'refusal') { outcome = 'refused'; error = 'the model declined'; break; }
      if (CUT_OFF[stopReason]) { outcome = 'cut_off'; error = CUT_OFF[stopReason]; break; }
      if (!uses.length) { outcome = 'done'; break; }
      const got = await Promise.all(uses.map((c) => calls.call(c)));
      results = uses.map((c, i) => ({ id: c.id, name: c.name, input: c.input, text: got[i].text, isError: Boolean(got[i].isError) }));
      msgs.push({ role: 'user', content: uses.map((c, i) => resultBlock(c, got[i])) });
    }
  } catch (e) {
    outcome = 'error';
    error = e?.message || String(e);   // one of the app's own functions, or the script
    errorCode = 'failed';
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  await calls.idle();
  // what a call ended the run with comes first: it happened before anything the loop saw after it
  if (calls.ended) ({ outcome, error } = calls.ended);
  if (calls.ended?.outcome === 'error') errorCode = 'failed';
  else if (calls.ended) errorCode = null;
  if (!outcome) outcome = 'max_turns';
  return { outcome, error, errorCode, messages: msgs, usage, byModel, costUsd: costUsd(), lastText, turns: answers, rateLimit };
}
