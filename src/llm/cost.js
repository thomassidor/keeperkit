// What model use costs: usage as the API returns it (or as addUsage sums it) at list prices.
import { DEFAULT_MODEL, MODELS, WEB_SEARCH_USD, resolveModel } from './models.js';

const KEYS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const searchesIn = (u) => u?.web_search_requests ?? u?.server_tool_use?.web_search_requests ?? 0;

/** USD at list prices. Unknown models cost as the default model (Opus). */
export function costOf(usage = {}, model = DEFAULT_MODEL) {
  const [i, o, w, r] = (MODELS[resolveModel(model)] || MODELS[DEFAULT_MODEL]).prices;
  return ((usage.input_tokens || 0) * i + (usage.output_tokens || 0) * o
    + (usage.cache_creation_input_tokens || 0) * w + (usage.cache_read_input_tokens || 0) * r) / 1e6
    + searchesIn(usage) * WEB_SEARCH_USD;
}

/** Add usage `u` to the sum `a` (in place) and return it. Web searches are kept as web_search_requests. */
export function addUsage(a, u) {
  for (const k of KEYS) a[k] = (a[k] || 0) + (u?.[k] || 0);
  const s = searchesIn(u);
  if (s || a.web_search_requests) a.web_search_requests = (a.web_search_requests || 0) + s;
  return a;
}

/** The cost of usage kept per model: { model: usage }. */
export const costByModel = (byModel) => Object.entries(byModel).reduce((s, [m, u]) => s + costOf(u, m), 0);
