// A tool loop on the Claude API: the model calls your tools until it is done, a tool says the task is
// finished, or you stop it. You keep control between turns: shouldStop() sees the cost so far before every
// request (budgets, a pause), onTurn() after every answer (to save the transcript). The conversation is
// cached (one breakpoint on the newest block), old tool results are cleared on the server once the context
// grows (in large steps, since each clearing costs one cache write), a task budget in tokens lets the model
// see its countdown, and models that have it fall back on the server when one declines.
//
//   const r = await runToolLoop({
//     client, model: 'claude-opus-5-5', system, prompt: brief,
//     tools: [{ name, description, input_schema, run: async (input) => 'text' | { text, image, isError } }],
//     serverTools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 15 }],
//     isFinished: (call, result) => call.name === 'finish_task' && !result.isError,
//     shouldStop: ({ costUsd, turn }) => (costUsd > 3 ? 'the task budget is used up' : null),
//     onTurn: ({ messages, usage, costUsd }) => save(messages),
//   })
//   r.outcome: finished | done (answered without a tool call) | stopped (shouldStop, or the signal) | refused |
//   cut_off (max_tokens, or a full context window) | max_turns | error; r.turns: the answers the model gave
//   r.errorCode: with the outcome "error", an LlmError code (errors.js)
//
// With backend: 'fake' a script stands in for the model (backends/fake-loop.js). The options that shape the API's
// requests (client, messages, serverTools, maxTokens, tokenBudget, contextClearing, cache, fallback, request) are
// for the API only, and are refused there.
import { addUsage, billedAttempts, costByModel } from './cost.js';
import { defaultClient, apiError, FALLBACK_BETA } from './backends/api.js';
import { runCliLoop } from './backends/cli-loop.js';
import { runFakeLoop } from './backends/fake-loop.js';
import { LlmError } from './errors.js';
import { DEFAULT_MODEL, hasFallback, resolveModel } from './models.js';
import { asResult, checkTools } from './tool-call.js';

export const CONTEXT_CLEARING = { trigger: 100000, keep: 4, clearAtLeast: 30000 };

/** The request settings of a loop: betas, thinking, effort, task budget, context clearing, fallback. */
export function loopOptions(model, { effort = 'high', tokenBudget = 0, contextClearing = CONTEXT_CLEARING, fallback = true } = {}) {
  const fb = fallback && hasFallback(model);
  const budget = tokenBudget >= 20000;
  const cc = contextClearing ? { ...CONTEXT_CLEARING, ...contextClearing } : null;
  const betas = [...(cc ? ['context-management-2025-06-27'] : []), ...(budget ? ['task-budgets-2026-03-13'] : []), ...(fb ? [FALLBACK_BETA] : [])];
  return {
    ...(betas.length ? { betas } : {}),
    ...(fb ? { fallbacks: 'default' } : {}),
    thinking: { type: 'adaptive' },
    output_config: { effort, ...(budget ? { task_budget: { type: 'tokens', total: tokenBudget } } : {}) },
    ...(cc ? { context_management: { edits: [{ type: 'clear_tool_uses_20250919', trigger: { type: 'input_tokens', value: cc.trigger },
      keep: { type: 'tool_uses', value: cc.keep }, clear_at_least: { type: 'input_tokens', value: cc.clearAtLeast } }] } } : {}),
  };
}

const LOOPS = { 'claude-code': runCliLoop, fake: runFakeLoop };
const API_ONLY = ['client', 'messages', 'serverTools', 'maxTokens', 'tokenBudget', 'contextClearing', 'cache', 'fallback', 'request'];

export async function runToolLoop(options = {}) {
  const backend = options.backend ?? 'api';
  if (backend === 'api') return runApiLoop(options);
  if (!Object.hasOwn(LOOPS, backend)) throw new Error(`runToolLoop has no "${backend}" backend: one of api, ${Object.keys(LOOPS).join(', ')}.`);
  const given = API_ONLY.filter((k) => options[k] !== undefined);
  if (given.length) throw new Error(`runToolLoop: ${given.join(', ')} ${given.length > 1 ? 'are' : 'is'} for the Claude API only, not for the "${backend}" backend.`);
  checkTools(options.tools || []);
  return LOOPS[backend](options);
}

async function runApiLoop({
  client = null, model = DEFAULT_MODEL, system = undefined, prompt = null, messages = null, tools = [], serverTools = [],
  effort = 'high', maxTokens = 32000, maxTurns = 250, tokenBudget = 0, contextClearing = CONTEXT_CLEARING, fallback = true, cache = true,
  isFinished = () => false, shouldStop = () => null, onTurn = () => {}, signal = undefined, request = {},
} = {}) {
  client ||= await defaultClient();
  model = resolveModel(model);
  const msgs = messages || [{ role: 'user', content: prompt }];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const apiTools = [...tools.map(({ run: _run, ...t }) => t), ...serverTools];
  const options = loopOptions(model, { effort, tokenBudget, contextClearing, fallback });
  const usage = {}, byModel = {};
  let outcome = null, error = null, errorCode = null, lastText = '', turn = 0, answers = 0;
  const costUsd = () => costByModel(byModel);

  try {
    for (; turn < maxTurns && !outcome; turn++) {
      if (signal?.aborted) { outcome = 'stopped'; error = 'stopped'; break; }
      const why = await shouldStop({ turn, costUsd: costUsd(), usage, messages: msgs });
      if (why) { outcome = 'stopped'; error = String(why); break; }

      const last = msgs.at(-1);
      if (cache) {
        if (Array.isArray(last.content) && last.content.length) last.content.at(-1).cache_control = { type: 'ephemeral' };
        else if (typeof last.content === 'string') last.content = [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }];
      }
      let response;
      try {
        response = await client.beta.messages.stream({ model, max_tokens: maxTokens, ...(system ? { system } : {}), tools: apiTools, messages: msgs, ...options, ...request }, { signal }).finalMessage();
      } catch (e) {
        if (signal?.aborted) { outcome = 'stopped'; error = 'stopped'; break; }
        throw apiError(e);
      } finally {
        // one breakpoint at a time: the next request puts it on its own newest block
        if (cache) for (const m of msgs) if (Array.isArray(m.content)) for (const b of m.content) delete b.cache_control;
      }
      answers++;
      for (const a of billedAttempts(response, model)) {
        addUsage(usage, a.usage, a.model);
        addUsage(byModel[a.model] ||= {}, a.usage, a.model);
      }
      for (const e of response.context_management?.applied_edits || []) usage.cleared_input_tokens = (usage.cleared_input_tokens || 0) + (e.cleared_input_tokens || 0);
      msgs.push({ role: 'assistant', content: response.content });
      lastText = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() || lastText;
      await onTurn({ turn, response, messages: msgs, usage, costUsd: costUsd() });

      if (response.stop_reason === 'refusal') { outcome = 'refused'; error = `the model declined${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : ''}`; break; }
      if (response.stop_reason === 'pause_turn') continue;
      const calls = response.content.filter((b) => b.type === 'tool_use');
      if (response.stop_reason === 'max_tokens') { outcome = 'cut_off'; error = 'a reply was cut off (max_tokens)'; break; }
      if (response.stop_reason === 'model_context_window_exceeded') { outcome = 'cut_off'; error = 'a reply was cut off (the context window is full)'; break; }
      if (!calls.length) { outcome = 'done'; break; }

      const results = [];
      let finished = false;
      for (const call of calls) {
        const tool = byName.get(call.name);
        let r;
        try {
          r = tool ? asResult(await tool.run(call.input || {}, { call, turn, messages: msgs })) : { text: `There is no tool "${call.name}".`, isError: true };
        } catch (e) {
          r = { text: `The tool failed: ${e?.message || e}`, isError: true };
        }
        const content = [{ type: 'text', text: r.text || (r.isError ? 'Failed.' : 'Done.') }];
        if (r.image) content.push({ type: 'image', source: { type: 'base64', media_type: r.image.mediaType, data: r.image.data } });
        results.push({ type: 'tool_result', tool_use_id: call.id, content, ...(r.isError ? { is_error: true } : {}) });
        if (await isFinished(call, r)) finished = true;
      }
      msgs.push({ role: 'user', content: results });
      if (finished) outcome = 'finished';
    }
    if (!outcome) outcome = 'max_turns';
  } catch (e) {
    outcome = 'error';
    error = e?.message || String(e);   // the API's (apiError), or one of the app's own functions'
    errorCode = e instanceof LlmError ? e.code : 'failed';
  }
  return { outcome, error, errorCode, messages: msgs, usage, byModel, costUsd: costUsd(), lastText, turns: answers };
}
