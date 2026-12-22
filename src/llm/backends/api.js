// The Claude API as a backend, through @anthropic-ai/sdk (an optional peer dependency: the app installs it).
// One streamed request per call, with adaptive thinking, the effort asked for, the answer held to the schema
// (structured output) and, on models that have it, the server-side fallback when a model declines.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { billedAttempts, costOf } from '../cost.js';
import { LlmError } from '../errors.js';
import { DEFAULT_MODEL, hasFallback, resolveModel } from '../models.js';

export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** A client from the SDK, with the credentials it finds itself (ANTHROPIC_API_KEY, `ant auth login`, …). */
export async function defaultClient() {
  let Anthropic;
  try { ({ default: Anthropic } = await import('@anthropic-ai/sdk')); } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND') throw new LlmError('not_installed', 'The Claude API backend needs the Anthropic SDK: npm install @anthropic-ai/sdk');
    throw e;
  }
  try { return new Anthropic(); } catch (e) { throw new LlmError('not_signed_in', `No Claude API credentials: ${e.message}`); }
}

/** An SDK error as an LlmError. */
export function apiError(e) {
  if (e instanceof LlmError) return e;
  if (e?.status === 401 || e?.status === 403 || /authentication method|api key/i.test(e?.message || '')) return new LlmError('not_signed_in', `Claude API: ${e.message}`, { status: e.status });
  if (e?.name === 'AbortError' || /aborted/i.test(e?.message || '')) return new LlmError('failed', 'Stopped.');
  return new LlmError('failed', `Claude API: ${e?.message || e}`, { status: e?.status });
}

let transform;
/**
 * A schema in the form structured output takes, made by the SDK's own transformJSONSchema: what the API can't hold
 * to (a number's minimum, a string's maxLength, …) goes into the description, and every object is closed. A schema
 * from zod (z.toJSONSchema) needs it. Without that part of the SDK, the schema goes as it is.
 */
export async function apiSchema(schema) {
  if (transform === undefined) {
    try { ({ transformJSONSchema: transform } = await import('@anthropic-ai/sdk/lib/transform-json-schema')); } catch { transform = null; }
  }
  return transform ? transform(schema) : schema;
}

/** One call. Resolves { data, text, cost, usage, model }. */
export async function runApi(s, req) {
  const client = s.client || (s.client = await defaultClient());
  const model = resolveModel(req.model || s.model || DEFAULT_MODEL);
  const effort = req.effort || s.effort;
  const content = [...(req.images || []).map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } })),
    { type: 'text', text: req.prompt }];
  const fallback = s.fallback !== false && hasFallback(model);
  const params = {
    model, max_tokens: req.maxTokens || s.maxTokens || 32000,
    ...(req.system ? { system: req.system } : {}),
    messages: [{ role: 'user', content }],
    thinking: { type: 'adaptive' },
    output_config: { ...(effort ? { effort } : {}), ...(req.schema ? { format: { type: 'json_schema', schema: await apiSchema(req.schema) } } : {}) },
    ...(fallback ? { betas: [FALLBACK_BETA], fallbacks: 'default' } : {}),
  };
  let response;
  try { response = await client.beta.messages.stream(params, { signal: req.signal }).finalMessage(); } catch (e) { throw apiError(e); }
  const used = response.model || model;
  const cost = billedAttempts(response, model).reduce((sum, a) => sum + costOf(a.usage, a.model), 0);
  const extra = { usage: response.usage, model: used, costUsd: cost };
  if (response.stop_reason === 'refusal') throw new LlmError('refused', `The model declined${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : '.'}`, extra);
  if (response.stop_reason === 'max_tokens') throw new LlmError('cut_off', 'The answer was cut off (max_tokens).', extra);
  if (response.stop_reason === 'model_context_window_exceeded') throw new LlmError('cut_off', 'The answer was cut off: the context window is full.', extra);
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let data = null;
  if (req.schema) {
    try { data = JSON.parse(text); } catch { /* null: index.js asks once more */ }
  }
  return { data, text, cost, usage: response.usage, model: used };
}

/** Whether the SDK will find credentials: a key or token in the environment, or a profile from `ant auth login`. */
export function apiStatus() {
  const dir = process.env.ANTHROPIC_CONFIG_DIR
    || (process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Anthropic') : path.join(os.homedir(), '.config', 'anthropic'));
  const has = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE
    || fs.existsSync(dir));
  return Promise.resolve({ loggedIn: has, who: has ? '' : null });
}
