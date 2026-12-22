// One way to ask a model for an answer, on any of these backends:
//   api          the Claude API (@anthropic-ai/sdk, an API key or `ant auth login`)
//   claude-code  the Claude Code CLI, on its own login (a Claude plan)
//   codex        the OpenAI Codex CLI          gemini   Gemini CLI
//   command      a command of your own: prompt on stdin, answer on stdout
//   fake         canned answers, for tests and demos
//
//   const llm = createLlm({ backend: 'api', model: 'claude-opus-5-5', effort: 'high' })
//   const { data, costUsd } = await llm.ask({ system, prompt, schema, images: [{ mediaType, data }] })
//
// With a schema the answer is a JSON object that fits it: the backend holds it to the schema where it can,
// and it is checked here either way; one that doesn't fit is asked for once more, with what was wrong.
// Failures are an LlmError with a code (errors.js).
import { apiStatus, runApi } from './backends/api.js';
import { CLIS, cliStatus, onPath, runCli } from './backends/cli.js';
import { LlmError } from './errors.js';
import { resolveModel } from './models.js';
import { checkAnswer } from './schema.js';

export { LlmError } from './errors.js';
export { DEFAULT_MODEL, EFFORTS, MODELS, aliasOf, hasFallback, modelInfo, resolveModel } from './models.js';
export { addUsage, costByModel, costOf } from './cost.js';
export { checkAnswer, jsonIn, strictSchema, stripNulls } from './schema.js';
export { runToolLoop, loopOptions, CONTEXT_CLEARING } from './loop.js';
export { defaultClient } from './backends/api.js';
export { CLIS, onPath };

export const BACKENDS = {
  api: { label: 'Claude API', short: 'Claude', holdsSchema: true, images: true },
  ...Object.fromEntries(Object.entries(CLIS).map(([k, a]) => [k, { label: a.label, short: a.short, holdsSchema: a.holdsSchema, images: a.images, models: a.models, recommended: a.recommended }])),
  fake: { label: 'Canned answers', short: 'Fake', holdsSchema: false, images: true },
};

const toImage = (im) => {
  if (!im?.mediaType) throw new LlmError('failed', 'An image needs its mediaType (image/jpeg, image/png, …).');
  const data = im.data ?? (im.buffer ? Buffer.from(im.buffer).toString('base64') : null);
  if (!data) throw new LlmError('failed', 'An image needs data (base64) or a buffer.');
  return { mediaType: im.mediaType, data };
};

/** The fake backend: `answer` is a function (req, n) → data | { data, text, usage, model }, or a list used in turn. */
function runFake(s, req, n) {
  const a = typeof s.answer === 'function' ? s.answer(req, n) : Array.isArray(s.answer) ? s.answer[Math.min(n, s.answer.length - 1)] : s.answer;
  return Promise.resolve(a).then((v) => {
    if (v instanceof Error) throw v;
    const r = v && typeof v === 'object' && ('data' in v || 'text' in v) ? v : { data: req.schema ? v : null, text: req.schema ? JSON.stringify(v) : String(v ?? '') };
    return { data: r.data ?? null, text: r.text ?? '', cost: r.cost || 0, usage: r.usage || null, model: r.model || s.model || 'fake' };
  });
}

/**
 * options: backend (default 'api'), model, effort, and per backend:
 *   api:     client (an Anthropic client; made from the environment when left out), maxTokens, fallback (default on)
 *   CLIs:    command (default claude / codex / gemini), configDir (a login of its own), timeoutSeconds (600),
 *            name (for temp folders); command also args, schemaEnv, modelEnv, imagesEnv
 *   fake:    answer
 */
export function createLlm(options = {}) {
  const s = { backend: 'api', ...options };
  const b = BACKENDS[s.backend];
  if (!b) throw new Error(`Unknown LLM backend "${s.backend}": one of ${Object.keys(BACKENDS).join(', ')}.`);
  if (s.backend === 'api' && s.model) s.model = resolveModel(s.model);
  const run = s.backend === 'api' ? runApi : s.backend === 'fake' ? runFake : runCli;
  let calls = 0;

  /**
   * Ask once (and once more when the answer doesn't fit the schema). Resolves
   * { data, text, model, usage, costUsd, tries }. req: prompt, and optionally system, schema, images
   * ([{ mediaType, data | buffer }]), model, effort, maxTokens (api), retries (default 1), signal.
   */
  async function ask(req) {
    if (!req?.prompt) throw new LlmError('failed', 'ask() needs a prompt.');
    const base = { ...req, images: (req.images || []).map(toImage) };
    if (base.model && s.backend !== 'api') base.model = undefined;   // CLIs take their model from the options
    const retries = req.retries ?? 1;
    let cost = 0, prompt = req.prompt, problems = [];
    for (let tries = 1; ; tries++) {
      let r;
      try { r = await run(s, { ...base, prompt }, calls++); } catch (e) {
        if (cost && e instanceof LlmError) e.costUsd = cost + (e.costUsd || 0);   // the tries before it cost too
        throw e;
      }
      cost += r.cost || 0;
      problems = req.schema ? (r.data ? checkAnswer(req.schema, r.data) : ['there was no JSON object']) : [];
      if (!problems.length) return { data: r.data, text: r.text, model: r.model, usage: r.usage, costUsd: cost, tries };
      if (tries > retries) break;
      prompt = `${req.prompt}\n\nYour last answer didn't fit the schema: ${problems.join('; ')}. Answer again with the whole corrected JSON object.`;
    }
    throw new LlmError('bad_answer', `${b.short}'s answer didn't fit the schema: ${problems.slice(0, 3).join('; ')}.`, { costUsd: cost, problems });
  }

  /** Who the backend is signed in as: { loggedIn, who }, or null when it can't tell. */
  function status() {
    if (s.backend === 'api') return apiStatus();
    if (s.backend === 'fake') return Promise.resolve({ loggedIn: true, who: 'fake' });
    return cliStatus(s);
  }

  /** How to sign the backend in, in one line (empty when there is nothing to say). */
  function signInHint() {
    if (s.backend === 'api') return 'Run  ant auth login  (or set ANTHROPIC_API_KEY).';
    return CLIS[s.backend]?.signIn(s) || '';
  }

  return { backend: s.backend, label: b.label, short: b.short, model: s.model || null, ask, status, signInHint };
}
