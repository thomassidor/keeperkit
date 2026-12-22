// JSON answers: finding the object in a reply, checking it against the schema (the parts of JSON Schema that
// structured answers use), and the strict form OpenAI's structured output wants.

/** The JSON object in a reply: the whole text, a ```json block, or the outermost {…}. null when there is none. */
export function jsonIn(text) {
  if (text && typeof text === 'object') return text;
  const s = String(text || '').trim();
  const tries = [s, (s.match(/```(?:json)?\s*([\s\S]*?)```/) || [])[1], s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)];
  for (const t of tries) {
    if (!t) continue;
    try { const v = JSON.parse(t); if (v && typeof v === 'object') return v; } catch { /* the next try */ }
  }
  return null;
}

const has = (o, k) => Object.hasOwn(o, k);

/** The schema a "$ref" within the same document ("#/$defs/Place") points to, or null. */
function refIn(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return null;
  let s = root;
  for (const part of ref.slice(1).split('/').filter(Boolean)) {
    const k = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
    if (!s || typeof s !== 'object' || !has(s, k)) return null;
    s = s[k];
  }
  return s;
}

/**
 * What's wrong with a value against the schema, as short lines (at most 8). Empty when it fits. Checks types, enum,
 * const, number bounds, required and extra properties, items, anyOf, oneOf (as anyOf), allOf and $ref within the
 * schema. Not checked: lengths, patterns and formats.
 */
export function checkAnswer(schema, value, at = 'answer', out = [], root = schema) {
  if (out.length >= 8 || !schema) return out;
  if (schema.$ref) checkAnswer(refIn(root, schema.$ref), value, at, out, root);
  for (const s of schema.allOf || []) checkAnswer(s, value, at, out, root);
  // anyOf (zod's nullable objects, say): fits when one of them does
  for (const some of [schema.anyOf, schema.oneOf]) {
    if (!Array.isArray(some) || !some.length) continue;
    const tries = some.map((s) => checkAnswer(s, value, at, [], root));
    if (!tries.some((t) => !t.length)) out.push(...tries.sort((a, b) => a.length - b.length)[0]);
  }
  const types = [schema.type].flat().filter(Boolean);
  const type = Array.isArray(value) ? 'array' : value === null ? 'null'
    : typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
  if (types.length && !types.includes(type) && !(type === 'integer' && types.includes('number'))) {
    out.push(`${at} should be ${types.join(' or ')}, not ${type}`);
    return out;
  }
  if (schema.enum && !schema.enum.includes(value)) out.push(`${at} should be one of ${schema.enum.join(', ')}`);
  if (has(schema, 'const') && JSON.stringify(schema.const) !== JSON.stringify(value)) out.push(`${at} should be ${JSON.stringify(schema.const)}`);
  if (typeof value === 'number') {
    const { minimum: min, maximum: max, exclusiveMinimum: over, exclusiveMaximum: under } = schema;
    if (typeof min === 'number' && value < min) out.push(`${at} should be at least ${min}`);
    if (typeof max === 'number' && value > max) out.push(`${at} should be at most ${max}`);
    if (typeof over === 'number' && value <= over) out.push(`${at} should be more than ${over}`);
    if (typeof under === 'number' && value >= under) out.push(`${at} should be less than ${under}`);
  }
  if (type === 'array' && schema.items) value.forEach((x, i) => checkAnswer(schema.items, x, `${at}[${i}]`, out, root));
  if (type === 'object') {
    const props = schema.properties || {};
    for (const k of schema.required || []) if (!has(value, k)) out.push(`${at} is missing "${k}"`);
    for (const [k, x] of Object.entries(value)) {
      if (has(props, k)) checkAnswer(props[k], x, `${at}.${k}`, out, root);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') checkAnswer(schema.additionalProperties, x, `${at}.${k}`, out, root);
      else if (schema.properties && schema.additionalProperties === false) out.push(`${at} has "${k}", which isn't in the schema`);
    }
  }
  return out.slice(0, 8);
}

const mapValues = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));

/** A schema that also takes null. */
function nullable(s) {
  if (s.type && !has(s, 'const')) {
    return { ...s, type: [...new Set([s.type, 'null'].flat())], ...(s.enum ? { enum: [...new Set([...s.enum, null])] } : {}) };
  }
  if (Array.isArray(s.anyOf)) return s.anyOf.some((x) => x.type === 'null') ? s : { ...s, anyOf: [...s.anyOf, { type: 'null' }] };
  return { anyOf: [s, { type: 'null' }] };
}

/** OpenAI's strict structured output wants closed objects with every property required: optional ones become nullable. */
export function strictSchema(node) {
  if (!node || typeof node !== 'object') return node;
  const out = { ...node };
  if (node.items) out.items = strictSchema(node.items);
  for (const k of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(node[k])) out[k] = node[k].map(strictSchema);
  for (const k of ['$defs', 'definitions']) if (node[k]) out[k] = mapValues(node[k], strictSchema);
  if (node.properties) {
    const req = new Set(node.required || []);
    out.properties = Object.fromEntries(Object.entries(node.properties).map(([k, p]) => [k, req.has(k) ? strictSchema(p) : nullable(strictSchema(p))]));
    out.required = Object.keys(node.properties);
    out.additionalProperties ??= false;
  }
  return out;
}

/**
 * Takes the nulls strictSchema let in back out of an answer. With the schema (as it was before strictSchema), only
 * those: a null the schema itself allows, or requires, stays. Without it, every null property goes.
 */
export function stripNulls(v, schema = null, root = schema) {
  if (!v || typeof v !== 'object') return v;
  let s = schema;
  for (let i = 0; s?.$ref && i < 20; i++) s = refIn(root, s.$ref);
  // of several schemas, the one the value fits once its nulls are out
  for (const some of [s?.anyOf, s?.oneOf]) {
    for (const x of some || []) {
      const out = stripNulls(v, x, root);
      if (!checkAnswer(x, out, 'answer', [], root).length) return out;
    }
  }
  if (Array.isArray(v)) return v.map((x) => stripNulls(x, s?.items || null, root));
  const props = s?.properties;
  if (root && !props) return v;   // a part the schema says nothing about
  const goes = (k, x) => x === null && (!props || (has(props, k) && !s.required?.includes(k) && checkAnswer(props[k], null, 'answer', [], root).length > 0));
  return Object.fromEntries(Object.entries(v).filter(([k, x]) => !goes(k, x)).map(([k, x]) => [k, stripNulls(x, props && has(props, k) ? props[k] : null, root)]));
}
