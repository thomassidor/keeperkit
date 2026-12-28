// The MCP server: JSON-RPC methods, Streamable HTTP and stdio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createMcp, MCP_VERSIONS } from '../src/mcp.js';

const tools = [
  { name: 'add', description: 'Adds.', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } }, run: ({ a, b }) => String(a + b) },
  { name: 'who', run: (_args, ctx) => ({ text: `${ctx.user} on ${ctx.protocolVersion}`, image: { data: 'AAAA', mimeType: 'image/png' } }) },
  { name: 'boom', run: () => { throw new Error('No archive answers.'); } },
  { name: 'raw', run: () => ({ content: [{ type: 'text', text: 'as is' }] }) },
];

async function serve(mcp, ctx = {}) {
  const server = http.createServer((req, res) => mcp.handle(req, res, { ctx }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { url, post, close: () => new Promise((r) => server.close(r)) };
}

test('initialize, tools/list and tools/call', async () => {
  const mcp = createMcp({ name: 'demo', version: '1.0.0', instructions: 'Use the tools.', tools });
  const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x' } } });
  assert.deepEqual(init.result, { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'demo', version: '1.0.0' }, instructions: 'Use the tools.' });
  const old = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(old.result.protocolVersion, MCP_VERSIONS[0], 'an unknown version gets the newest');

  const list = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['add', 'who', 'boom', 'raw']);
  assert.deepEqual(list.result.tools[1].inputSchema, { type: 'object', properties: {} });
  assert.equal('run' in list.result.tools[0], false);

  const call = (name, args, ctx) => mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } }, ctx);
  assert.deepEqual((await call('add', { a: 2, b: 3 })).result, { content: [{ type: 'text', text: '5' }], isError: false });
  assert.deepEqual((await call('who', {}, { user: 'ada', protocolVersion: '2025-11-25' })).result.content, [
    { type: 'text', text: 'ada on 2025-11-25' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
  assert.deepEqual((await call('boom', {})).result, { content: [{ type: 'text', text: 'No archive answers.' }], isError: true });
  assert.deepEqual((await call('raw', {})).result, { content: [{ type: 'text', text: 'as is' }], isError: false });
  // what the client sends along with a call reaches the tool as ctx.meta
  const seen = createMcp({ name: 'demo', version: '1.0.0', tools: [{ name: 'meta', run: (_args, ctx) => JSON.stringify([ctx.meta ?? null, ctx.user]) }] });
  const withMeta = (meta) => seen.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'meta', ...(meta ? { _meta: meta } : {}) } }, { user: 'ada' });
  assert.equal((await withMeta({ 'claudecode/toolUseId': 'toolu_1' })).result.content[0].text, '[{"claudecode/toolUseId":"toolu_1"},"ada"]');
  assert.equal((await withMeta()).result.content[0].text, '[null,"ada"]');
  assert.equal((await call('nope', {})).error.code, -32602);

  assert.equal(await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await mcp.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' })).error.code, -32601);
  assert.deepEqual((await mcp.handleMessage({ jsonrpc: '2.0', id: 5, method: 'ping' })).result, {});
  assert.equal((await mcp.handleMessage({ id: 6, method: 'ping' })).error.code, -32600);
});

test('tools can depend on who calls', async () => {
  const mcp = createMcp({ name: 'demo', tools: (ctx) => (ctx.admin ? tools : tools.slice(0, 1)) });
  assert.equal((await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {})).result.tools.length, 1);
  assert.equal((await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'boom' } }, {})).error.code, -32602);
  assert.equal((await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { admin: true })).result.tools.length, 4);
});

test('Streamable HTTP: JSON answers, 202 for notifications, 405 for GET, versions and origins checked', async () => {
  const s = await serve(createMcp({ name: 'demo', tools, origins: ['https://ok.example'] }), { user: 'bo' });
  try {
    let r = await s.post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'who' } }, { 'mcp-protocol-version': '2025-06-18' });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.equal((await r.json()).result.content[0].text, 'bo on 2025-06-18');

    r = await s.post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'who' } });
    assert.equal((await r.json()).result.content[0].text, 'bo on 2025-03-26', 'no header: 2025-03-26, as the spec says');

    r = await s.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(r.status, 202);
    assert.equal(await r.text(), '');

    r = await s.post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '2030-01-01' });
    assert.equal(r.status, 400);

    r = await s.post('{not json');
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, -32700);

    r = await s.post([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
    assert.deepEqual((await r.json()).map((m) => m.id), [1, 2], 'a batch gets an array');

    r = await fetch(s.url, { headers: { accept: 'text/event-stream' } });
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('allow'), 'POST');
    assert.equal((await fetch(s.url, { method: 'DELETE' })).status, 405);

    r = await s.post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' });
    assert.equal(r.status, 403, 'DNS rebinding: another origin');
    assert.equal((await s.post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://ok.example' })).status, 200);
    assert.equal((await s.post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: new URL(s.url).origin })).status, 200, 'its own host');
  } finally { await s.close(); }
});

test('a body over the limit is refused', async () => {
  const s = await serve(createMcp({ name: 'demo', tools, maxBodyBytes: 100 }));
  try {
    const r = await s.post({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(500) } });
    assert.equal(r.status, 413);
  } finally { await s.close(); }
});

test('stdio: one message per line in and out', async () => {
  const mcp = createMcp({ name: 'demo', tools: [{ name: 'noisy', run: () => 'ok' }] });
  const input = new PassThrough(), output = new PassThrough();
  let out = '';
  output.on('data', (c) => { out += c; });
  const done = mcp.serveStdio({ input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  input.write('\n{bad\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'noisy' } })}\n`);
  input.end();
  await done;
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.find((m) => m.id === 1).result.protocolVersion, '2025-06-18');
  assert.equal(lines.find((m) => m.id === 2).result.content[0].text, 'ok');
  assert.equal(lines.find((m) => m.error)?.error.code, -32700);
});
