// An MCP server for an app's own tools, without the SDK: the JSON-RPC methods (initialize, ping, tools/list,
// tools/call), over Streamable HTTP (one POST endpoint, a JSON answer to each request) or over stdio
// (newline-delimited JSON). No sessions and no server-sent events: each request stands on its own, so a restart
// loses nothing and the endpoint can sit behind any proxy.
//
//   const mcp = createMcp({
//     name: 'example-app', version: '1.2.0', instructions: 'What the tools are for, for the model.',
//     tools: [{ name: 'add', description: 'Adds two numbers.', inputSchema: { type: 'object', properties: { … } },
//               run: (args, ctx) => `${args.a + args.b}` }],
//   })
//   // HTTP: the app checks who is calling first (keeperkit/oauth's verify), then
//   if (url.pathname === '/mcp') return mcp.handle(req, res, { ctx: { user } })
//   // stdio (`app mcp`, for Claude Code on the same machine)
//   await mcp.serveStdio()
//
// A tool's run(args, ctx) returns a string, { text, image: { data, mimeType }, isError }, or a whole MCP result
// ({ content: [...] }). A tool that throws answers with its message as an error result, which the model reads;
// tools is an array or a function (ctx) => array, so a caller can see fewer tools.
import readline from 'node:readline';

export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// a batch is one request, so it gets no more done at once than a few requests would
const BATCH_MAX = 100, BATCH_AT_ONCE = 4;

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

function toResult(r) {
  if (r && typeof r === 'object' && Array.isArray(r.content)) return { ...r, isError: Boolean(r.isError) };
  if (r == null || typeof r !== 'object') return { content: [{ type: 'text', text: r == null ? '' : String(r) }], isError: false };
  const content = [{ type: 'text', text: r.text == null ? '' : String(r.text) }];
  for (const im of [].concat(r.image || [], r.images || [])) content.push({ type: 'image', data: im.data, mimeType: im.mimeType });
  const out = { content, isError: Boolean(r.isError) };
  if (r.structuredContent !== undefined) out.structuredContent = r.structuredContent;
  return out;
}

function readBody(req, limit, given) {
  const b = given !== undefined ? given : req.body;
  if (b !== undefined) {
    return Promise.resolve(Buffer.isBuffer(b) || typeof b === 'string' ? String(b) : JSON.stringify(b));
  }
  // read by someone else already (a framework's body parser): waiting for it would never end
  if (req.readableEnded) return Promise.reject(Object.assign(new Error('The body was read already: give it to handle() as { body }.'), { status: 500 }));
  const tooLarge = () => Object.assign(new Error('The request is too large.'), { status: 413 });
  if (Number(req.headers?.['content-length']) > limit) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    // past the limit the rest is read and dropped, so the client still gets the 413 (and, far past it, cut off)
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
      else if (size > 4 * limit) { reject(tooLarge()); req.destroy(); }
    });
    req.on('end', () => (size > limit ? reject(tooLarge()) : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
    req.on('close', () => reject(new Error('The request broke off.')));   // after an end it changes nothing
  });
}

export function createMcp({ name, version = '0.0.0', title, instructions, tools = [], origins = [], maxBodyBytes = 4 << 20, onError } = {}) {
  if (!name) throw new Error('Give the MCP server a name.');
  const listOf = (ctx) => {
    const list = typeof tools === 'function' ? tools(ctx) : tools;
    for (const t of list) if (!t?.name || typeof t.run !== 'function') throw new Error('Each tool needs a name and a run(args, ctx) function.');
    return list;
  };

  /**
   * One JSON-RPC message in, its answer out (null for a notification or a response). ctx goes to the tools;
   * ctx.protocolVersion is the version agreed on, where the transport knows it.
   */
  async function handleMessage(msg, ctx = {}) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg?.id, -32600, 'Not a JSON-RPC 2.0 message.');
    const { id, method, params = {} } = msg;
    const isRequest = id !== undefined && id !== null && typeof method === 'string';
    if (!method) return null;                                   // a response to something we never ask
    const reply = (result) => (isRequest ? { jsonrpc: '2.0', id, result } : null);
    try {
      switch (method) {
        case 'initialize':
          return reply({
            protocolVersion: MCP_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name, version, ...(title ? { title } : {}) },
            ...(instructions ? { instructions } : {}),
          });
        case 'ping': return reply({});
        case 'tools/list':
          return reply({ tools: listOf(ctx).map((t) => ({
            name: t.name, ...(t.title ? { title: t.title } : {}), description: t.description || '',
            inputSchema: t.inputSchema || { type: 'object', properties: {} },
            ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}), ...(t.annotations ? { annotations: t.annotations } : {}),
          })) });
        case 'tools/call': {
          const tool = listOf(ctx).find((t) => t.name === params.name);
          if (!tool) return isRequest ? rpcError(id, -32602, `Unknown tool: ${params.name}`) : null;
          let result;
          // what the client sent along with the call (Claude Code: the model's own id for it), as ctx.meta
          try { result = toResult(await tool.run(params.arguments || {}, params._meta ? { ...ctx, meta: params._meta } : ctx)); } catch (e) {
            onError?.(e, { tool: tool.name, ctx });
            result = { content: [{ type: 'text', text: e?.message || String(e) }], isError: true };
          }
          return reply(result);
        }
        default:
          if (method.startsWith('notifications/')) return null;
          return isRequest ? rpcError(id, -32601, `Method not found: ${method}`) : null;
      }
    } catch (e) {
      onError?.(e, { method, ctx });
      return isRequest ? rpcError(id, -32603, e?.message || 'Internal error') : null;
    }
  }

  const sendJson = (res, status, body, headers = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { ...(text ? { 'Content-Type': 'application/json' } : {}), 'Cache-Control': 'no-store', ...headers });
    res.end(text);
  };

  /**
   * Streamable HTTP on a plain Node request (with Fastify, request.raw and { body: request.body }, as
   * Fastify has read the body by then; one on req.body is found by itself).
   * POST only: GET and DELETE answer 405, as a server without sessions or a stream may. An Origin that isn't this
   * host or one of `origins` is refused (403), against DNS rebinding.
   */
  async function handle(req, res, { ctx = {}, body } = {}) {
    const origin = req.headers?.origin;
    if (origin) {
      let ok = false;
      try { const o = new URL(origin); ok = o.host.toLowerCase() === String(req.headers.host || '').toLowerCase() || origins.includes(o.origin); } catch { /* bad */ }
      if (!ok) return sendJson(res, 403, rpcError(null, -32600, 'Requests from this origin are refused.'));
    }
    if (req.method !== 'POST') return sendJson(res, 405, rpcError(null, -32600, 'Send MCP messages with POST.'), { Allow: 'POST' });
    const pv = req.headers?.['mcp-protocol-version'];
    if (pv && !MCP_VERSIONS.includes(String(pv))) return sendJson(res, 400, rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${pv}`));
    let msg;
    try { msg = JSON.parse(await readBody(req, maxBodyBytes, body)); } catch (e) {
      if (e.status === 500) onError?.(e, { ctx });
      return sendJson(res, e.status || 400, rpcError(null, e.status ? -32600 : -32700, e.status ? e.message : 'Parse error'));
    }
    const c = { ...ctx, protocolVersion: pv ? String(pv) : msg?.method === 'initialize' ? msg.params?.protocolVersion : '2025-03-26' };
    // a batch (allowed by 2025-03-26 only) gets an array back
    if (Array.isArray(msg)) {
      if (!msg.length) return sendJson(res, 400, rpcError(null, -32600, 'An empty batch.'));
      if (msg.length > BATCH_MAX) return sendJson(res, 400, rpcError(null, -32600, `A batch can have at most ${BATCH_MAX} messages.`));
      const answers = [];
      let next = 0;
      const work = async () => { while (next < msg.length) { const i = next++; answers[i] = await handleMessage(msg[i], c); } };
      await Promise.all(Array.from({ length: BATCH_AT_ONCE }, work));
      const out = answers.filter(Boolean);
      return out.length ? sendJson(res, 200, out) : sendJson(res, 202);
    }
    const out = await handleMessage(msg, c);
    return out ? sendJson(res, 200, out) : sendJson(res, 202);
  }

  /**
   * The same over stdio: one JSON message per line in and out. Anything the app prints with console.log goes to
   * stderr meanwhile, as it would break the protocol. Resolves when the input ends and every call has answered.
   */
  function serveStdio({ input = process.stdin, output = process.stdout, ctx = {} } = {}) {
    const log = console.log;
    if (output === process.stdout) console.log = (...a) => console.error(...a);
    const send = (m) => output.write(`${JSON.stringify(m)}\n`);
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    const pending = new Set();
    let agreed;
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { send(rpcError(null, -32700, 'Parse error')); return; }
      if (msg?.method === 'initialize') agreed = MCP_VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : MCP_VERSIONS[0];
      const p = handleMessage(msg, { ...ctx, protocolVersion: agreed }).then((out) => out && send(out)).finally(() => pending.delete(p));
      pending.add(p);
    });
    return new Promise((resolve) => rl.on('close', async () => {
      await Promise.allSettled([...pending]);
      console.log = log;
      resolve();
    }));
  }

  return { name, version, handleMessage, handle, serveStdio, tools: listOf };
}
