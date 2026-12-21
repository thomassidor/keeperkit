// The Claude models, in one place: ids, the short names the Claude Code CLI takes, list prices and which
// have the API's server-side fallback when a model declines. Update this file when a model comes or goes;
// every app gets it with its next keeperkit version.

export const DEFAULT_MODEL = 'claude-opus-5-5';

// prices: USD per million tokens [input, output, cache write (5 min), cache read]
export const MODELS = {
  'claude-fable-5-2': { alias: 'fable', label: 'Claude Fable 5.2', prices: [8, 40, 10, 0.2], fallback: true },
  // verified organizations only; the same surface and prices as Claude Fable 5.2
  'claude-mythos-5-2': { alias: 'mythos', label: 'Claude Mythos 5.2', prices: [8, 40, 10, 0.2], fallback: true },
  'claude-opus-5-5': { alias: 'opus', label: 'Claude Opus 5.5', prices: [4, 20, 5, 0.2], fallback: true },
  'claude-sonnet-5-5': { alias: 'sonnet', label: 'Claude Sonnet 5.5', prices: [2, 10, 2.5, 0.1], fallback: true },
  // Claude Haiku has no server-side fallback
  'claude-haiku-5-5': { alias: 'haiku', label: 'Claude Haiku 5.5', prices: [0.1, 0.5, 0.125, 0.01], fallback: false },
};

/** USD per web search, on top of the tokens. */
export const WEB_SEARCH_USD = 10 / 1000;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** A model id from an id or a short name ("opus" → claude-opus-5-5). Unknown ids are returned as they are. */
export function resolveModel(name) {
  const n = String(name || '').trim();
  if (!n) return DEFAULT_MODEL;
  const hit = Object.entries(MODELS).find(([, m]) => m.alias === n.toLowerCase());
  return hit ? hit[0] : n;
}

/** The short name the Claude Code CLI takes for a model ("claude-opus-5-5" → "opus"), else the id. */
export const aliasOf = (id) => MODELS[resolveModel(id)]?.alias || id;

/** What's known of a model, or null. */
export const modelInfo = (id) => MODELS[resolveModel(id)] || null;

/** Whether the API can fall back to another model when this one declines (server-side-fallback beta). */
export const hasFallback = (id) => Boolean(modelInfo(id)?.fallback);
