// What model use costs: usage as the API returns it (or as addUsage sums it) at list prices.
import { DEFAULT_MODEL, LONG_PROMPT, WEB_SEARCH_USD, pricesOf } from './models.js';

const KEYS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const searchesIn = (u) => u?.web_search_requests ?? u?.server_tool_use?.web_search_requests ?? 0;
const isLong = (u) => (u?.input_tokens || 0) + (u?.cache_creation_input_tokens || 0) + (u?.cache_read_input_tokens || 0) > LONG_PROMPT;
const tokensUsd = (u, [i, o, w, r]) => ((u.input_tokens || 0) * i + (u.output_tokens || 0) * o
  + (u.cache_creation_input_tokens || 0) * w + (u.cache_read_input_tokens || 0) * r) / 1e6;

// a sum: the part that came from long prompts (long_prompt, which addUsage keeps) at its own prices
function costOfSum(u, model) {
  const { prices, long } = pricesOf(model);
  const part = long && u.long_prompt;
  if (!part) return tokensUsd(u, prices) + searchesIn(u) * WEB_SEARCH_USD;
  const rest = Object.fromEntries(KEYS.map((k) => [k, (u[k] || 0) - (part[k] || 0)]));
  return tokensUsd(rest, prices) + tokensUsd(part, long) + searchesIn(u) * WEB_SEARCH_USD;
}

/**
 * USD at list prices for one request's usage, or a sum with a long_prompt part. Unknown models cost as the default
 * model (Opus). For usage summed over requests, costByModel: some models cost more for a long prompt, and a sum
 * would look like one.
 */
export function costOf(usage = {}, model = DEFAULT_MODEL) {
  const { prices, long } = pricesOf(model);
  if (usage.long_prompt) return costOfSum(usage, model);
  return tokensUsd(usage, long && isLong(usage) ? long : prices) + searchesIn(usage) * WEB_SEARCH_USD;
}

/**
 * Add usage `u` to the sum `a` (in place) and return it. Web searches are kept as web_search_requests. What came from
 * long prompts is also kept apart, as long_prompt: always, or with `model` only when that model prices them apart.
 */
export function addUsage(a, u, model = null) {
  for (const k of KEYS) a[k] = (a[k] || 0) + (u?.[k] || 0);
  const s = searchesIn(u);
  if (s || a.web_search_requests) a.web_search_requests = (a.web_search_requests || 0) + s;
  const part = u?.long_prompt || (isLong(u) && (!model || pricesOf(model).long) ? u : null);
  if (part) {
    a.long_prompt ||= {};
    for (const k of KEYS) a.long_prompt[k] = (a.long_prompt[k] || 0) + (part[k] || 0);
  }
  return a;
}

/** The cost of usage kept per model, each summed with addUsage: { model: usage }. */
export const costByModel = (byModel) => Object.entries(byModel).reduce((s, [m, u]) => s + costOfSum(u, m), 0);

// A refusal before any output costs nothing in these categories, or without one; in the others it is billed.
// platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/pricing
const FREE_REFUSALS = new Set(['cyber', 'cryptanalysis', 'general_harms']);
const isFree = (usage, category) => !usage?.output_tokens && (!category || FREE_REFUSALS.has(category));

/**
 * What an API answer is billed for: [{ model, usage }]. Usually one. With the server-side fallback, usage covers only
 * the model that answered, and the ones that declined before it are in usage.iterations.
 */
export function billedAttempts(response, asked) {
  const final = response.model || asked;
  const blocks = (response.content || []).filter((b) => b.type === 'fallback');
  const tried = response.usage?.iterations || [];
  const fellBack = blocks.length > 0 || tried.some((t) => t.type === 'fallback_message');
  const out = [];
  if (fellBack) {
    for (const t of tried) {
      if (!t.model || t.model === final) continue;
      const b = blocks.find((x) => x.from?.model === t.model);
      if (!b || !isFree(t, b.trigger?.category)) out.push({ model: t.model, usage: t });
    }
  }
  if (!(response.stop_reason === 'refusal' && isFree(response.usage, response.stop_details?.category))) out.push({ model: final, usage: response.usage || {} });
  return out;
}
