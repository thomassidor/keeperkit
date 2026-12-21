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

/** What's wrong with a value against the schema, as short lines (at most 8). Empty when it fits. */
export function checkAnswer(schema, value, at = 'answer', out = []) {
  if (out.length >= 8 || !schema) return out;
  // anyOf (zod's nullable objects, say): fits when one of them does
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    const tries = schema.anyOf.map((s) => checkAnswer(s, value, at, []));
    if (!tries.some((t) => !t.length)) out.push(...tries.sort((a, b) => a.length - b.length)[0]);
    return out.slice(0, 8);
  }
  const types = [schema.type].flat().filter(Boolean);
  const type = Array.isArray(value) ? 'array' : value === null ? 'null'
    : typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
  if (types.length && !types.includes(type) && !(type === 'integer' && types.includes('number'))) {
    out.push(`${at} should be ${types.join(' or ')}, not ${type}`);
    return out;
  }
  if (schema.enum && !schema.enum.includes(value)) out.push(`${at} should be one of ${schema.enum.join(', ')}`);
  if (type === 'array' && schema.items) value.forEach((x, i) => checkAnswer(schema.items, x, `${at}[${i}]`, out));
  if (type === 'object' && schema.properties) {
    for (const k of schema.required || []) if (!(k in value)) out.push(`${at} is missing "${k}"`);
    for (const [k, x] of Object.entries(value)) {
      if (schema.properties[k]) checkAnswer(schema.properties[k], x, `${at}.${k}`, out);
      else if (schema.additionalProperties === false) out.push(`${at} has "${k}", which isn't in the schema`);
    }
  }
  return out.slice(0, 8);
}

/** OpenAI's strict structured output wants every property required: optional ones become nullable. */
export function strictSchema(node) {
  if (!node || typeof node !== 'object') return node;
  const out = { ...node };
  if (node.items) out.items = strictSchema(node.items);
  if (node.properties) {
    const req = new Set(node.required || []);
    out.properties = Object.fromEntries(Object.entries(node.properties).map(([k, p]) => {
      const q = strictSchema(p);
      if (req.has(k)) return [k, q];
      return [k, { ...q, type: [q.type, 'null'].flat(), ...(q.enum ? { enum: [...q.enum, null] } : {}) }];
    }));
    out.required = Object.keys(node.properties);
  }
  return out;
}

/** Takes the nulls strictSchema let in back out of an answer. */
export function stripNulls(v) {
  if (Array.isArray(v)) return v.map(stripNulls);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)]));
  return v;
}
