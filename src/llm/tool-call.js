// The tool calls of a loop that doesn't run on the API: the Claude Code CLI, where the model's calls come in over
// MCP, and the scripted fake. Both take the same steps here, so a test on the fake shows what the real one does:
//   - calls take turns, in the order they came (one at a time, unless `concurrency` says more);
//   - before each, shouldStop() can end the run: the tool then doesn't run;
//   - the input is checked against the tool's input_schema, and what doesn't fit goes back as an error;
//   - a tool that throws answers with an error; after each call, isFinished() can end the run;
//   - once the run has ended, every call is refused, so nothing changes after it.
import { checkAnswer } from './schema.js';

export const asResult = (r) => (typeof r === 'string' ? { text: r } : { text: String(r?.text ?? ''), image: r?.image || null, isError: Boolean(r?.isError) });

/** A tool's result as the content of a tool_result block. */
export function resultBlock(call, r) {
  const content = [{ type: 'text', text: r.text || (r.isError ? 'Failed.' : 'Done.') }];
  if (r.image) content.push({ type: 'image', source: { type: 'base64', media_type: r.image.mediaType, data: r.image.data } });
  return { type: 'tool_result', tool_use_id: call.id, content, ...(r.isError ? { is_error: true } : {}) };
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Throws for tools a loop can't offer: no name or run(), a name the API wouldn't take, or the same name twice. */
export function checkTools(tools) {
  const seen = new Set();
  for (const t of tools) {
    if (!t?.name || typeof t.run !== 'function') throw new Error('runToolLoop: each tool needs a name and a run(input) function.');
    if (!NAME.test(t.name)) throw new Error(`runToolLoop: the tool name "${t.name}" should be 1 to 64 letters, digits, _ or -.`);
    if (seen.has(t.name)) throw new Error(`runToolLoop: there are two tools named "${t.name}".`);
    seen.add(t.name);
  }
}

/**
 * state() gives { turn, costUsd, usage, messages } as they are now, for shouldStop() and the tools. onEnd({ outcome,
 * error }) is called once, when a call ends the run: 'finished', 'stopped' (with shouldStop's reason) or 'error' (one of
 * the app's own functions threw).
 */
export function createToolCalls({ tools = [], isFinished = () => false, shouldStop = () => null, concurrency = 1, state, onEnd = () => {} }) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const atOnce = Math.max(1, Math.floor(Number(concurrency)) || 1);
  const waiting = [], running = new Set(), over = new AbortController();
  let active = 0, ended = null;
  const refused = () => ({ text: 'The run has ended: this call was not carried out.', isError: true, refused: true });

  /** Ends the run: the first reason counts. Calls waiting or still to come are refused, and running tools see their signal. */
  function end(outcome, error = null) {
    if (ended) return;
    ended = { outcome, error };
    over.abort();
    onEnd(ended);
  }
  const take = () => (active < atOnce ? (active++, Promise.resolve()) : new Promise((r) => waiting.push(r)));
  const give = () => { const next = waiting.shift(); if (next) next(); else active--; };

  async function one(call, gone) {
    if (ended) return refused();
    await take();
    try {
      if (ended) return refused();
      let why;
      try { why = await shouldStop(state()); } catch (e) { end('error', e?.message || String(e)); return refused(); }
      if (ended) return refused();
      if (why) { end('stopped', String(why)); return refused(); }
      const tool = byName.get(call.name);
      if (!tool) return { text: `There is no tool "${call.name}".`, isError: true };
      const problems = checkAnswer(tool.input_schema, call.input, 'the input');
      if (problems.length) return { text: `The input doesn't fit the tool's schema: ${problems.join('; ')}. Nothing was done.`, isError: true };
      const { turn, messages } = state();
      let r;
      try {
        r = asResult(await tool.run(call.input, { call, turn, messages, signal: gone ? AbortSignal.any([over.signal, gone]) : over.signal }));
      } catch (e) {
        r = { text: `The tool failed: ${e?.message || e}`, isError: true };
      }
      try { if (await isFinished(call, r)) end('finished'); } catch (e) { end('error', e?.message || String(e)); }
      return r;
    } finally {
      give();
    }
  }

  return {
    /**
     * One call: { id, name, input }. `gone` is a signal that fires when the caller has given up on it. Resolves the
     * tool's result ({ text, image, isError }), an error result, or a refusal ({ refused: true }). Never rejects.
     */
    call(c, gone) {
      const p = one({ type: 'tool_use', id: c.id, name: c.name, input: c.input || {} }, gone);
      running.add(p);
      p.finally(() => running.delete(p));
      return p;
    },
    end,
    get ended() { return ended; },
    /** Resolves when no call is under way: the app's own work is never left half done. */
    async idle() { while (running.size) await Promise.allSettled([...running]); },
  };
}
