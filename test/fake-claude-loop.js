// The fake `claude -p` with tools: what test/fake-cli.js does when it gets --mcp-config. It connects to the MCP server
// in that file, calls its tools as a model would, and prints the events Claude Code prints (shaped as in
// test/fixtures/claude-code, recorded from real runs). Notes of what it saw go to FAKE_CLI_LOG as { loop: … } lines.
//
// FAKE_REPLAY=<fixture> prints a recorded run, making each recorded tool call for real.
// FAKE_LOOP=<json> scripts a run:
//   steps: [{ text, calls: [{ name, input }], parallel, stop, usage, deltaAfterMs, abandonAfterMs }]   one answer each
//   end: 'result' (default) | 'result_hang' | 'max_turns' | 'limit' | 'signed_out' | 'error' | 'crash' | 'hang'
//   extraTools: ['Bash'], status: 'failed', wrongToken: true, unknownOption: '--flag', noInit: true
import fs from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SESSION = '00000000-0000-4000-8000-000000000000';

export async function runLoop({ args, note }) {
  const spec = JSON.parse(process.env.FAKE_LOOP || '{}');
  const arg = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
  const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if (spec.unknownOption) { process.stderr.write(`error: unknown option '${spec.unknownOption}'\n`); process.exit(1); }

  const configFile = arg('--mcp-config'), systemFile = arg('--system-prompt-file');
  const [[name, server]] = Object.entries(JSON.parse(fs.readFileSync(configFile, 'utf8')).mcpServers);
  note({ pid: process.pid, cwd: process.cwd(), configFile, url: server.url, type: server.type, token: /^Bearer [\w-]{40,}$/.test(server.headers?.Authorization || ''),
    mode: (fs.statSync(configFile).mode & 0o777).toString(8), system: systemFile ? fs.readFileSync(systemFile, 'utf8') : null, cwdFiles: fs.readdirSync(process.cwd()) });

  let id = 0;
  async function rpc(method, params, { signal } = {}) {
    const res = await fetch(server.url, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': 'claude-code/fake', Authorization: spec.wrongToken ? 'Bearer wrong' : server.headers.Authorization,
        ...(method === 'initialize' ? {} : { 'MCP-Protocol-Version': '2025-11-25' }) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: id++ }), method, ...(params ? { params } : {}) }),
    });
    return { status: res.status, body: res.status === 200 ? await res.json() : null };
  }
  // one tool call, as the CLI makes it: with the model's id for it
  async function callTool(use, { abandonAfterMs } = {}) {
    const gone = abandonAfterMs != null ? AbortSignal.timeout(abandonAfterMs) : undefined;
    let r;
    try { r = await rpc('tools/call', { name: use.name.replace(`mcp__${name}__`, ''), arguments: use.input, _meta: { 'claudecode/toolUseId': use.id, progressToken: id } }, { signal: gone }); } catch (e) {
      note({ call: use.name, id: use.id, abandoned: e.name });
      return { type: 'tool_result', tool_use_id: use.id, content: 'The operation timed out.', is_error: true };
    }
    const result = r.body?.result;
    note({ call: use.name, id: use.id, status: r.status, result, error: r.body?.error });
    return { type: 'tool_result', tool_use_id: use.id, content: result?.content ?? [{ type: 'text', text: r.body?.error?.message || `HTTP ${r.status}` }], ...(result?.isError || !result ? { is_error: true } : {}) };
  }
  const userEvent = (content) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: SESSION });

  // connecting, as the CLI does before its first event
  let status = 'connected', listed = [];
  try {
    const first = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: 'fake' } });
    if (first.status !== 200) status = 'failed';
    else {
      await rpc('notifications/initialized');
      listed = (await rpc('tools/list')).body.result.tools;
    }
    note({ connect: first.status });
  } catch (e) { status = 'failed'; note({ connect: e.message }); }

  // --- a recorded run --------------------------------------------------------------------------------------
  if (process.env.FAKE_REPLAY) {
    // The CLI calls a tool as soon as its call is written, one after another. The rest of that answer (its end, with
    // the usage) comes from the API meanwhile; the tools' results and the next answer only once the calls are back.
    let calls = Promise.resolve();
    const held = [];
    const ofThisAnswer = (ev) => ev.type === 'rate_limit_event' || (ev.type === 'stream_event' && ev.event.type !== 'message_start');
    const flush = async () => { await calls; for (const ev of held.splice(0)) emit(ev); };
    for (const line of fs.readFileSync(process.env.FAKE_REPLAY, 'utf8').split('\n').filter(Boolean)) {
      const ev = JSON.parse(line);
      if (ev.type === 'user') { held.push(ev); continue; }
      if (!ofThisAnswer(ev)) await flush();
      emit(ev);
      if (ev.type === 'assistant') for (const b of ev.message.content) if (b.type === 'tool_use') calls = calls.then(() => callTool(b));
    }
    await flush();
    process.exit(0);
  }

  // --- a scripted run --------------------------------------------------------------------------------------
  const model = arg('--model') === 'opus' ? 'claude-opus-5-5' : 'claude-sonnet-5-5';
  if (!spec.noInit) {
    emit({ type: 'system', subtype: 'init', cwd: process.cwd(), session_id: SESSION, tools: [...listed.map((t) => `mcp__${name}__${t.name}`), ...(spec.extraTools || [])],
      mcp_servers: [{ name, status: spec.status || status, source: 'dynamic' }], model, permissionMode: 'default', slash_commands: [], apiKeySource: 'none',
      claude_code_version: spec.version || '2.1.358', output_style: 'default', agents: [], skills: [], plugins: [] });
  }
  const stream = (event, mid) => emit({ type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: null, api_message_id: mid });
  const total = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const rateLimit = (s) => emit({ type: 'rate_limit_event', rate_limit_info: { status: s, resetsAt: 1798486200, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: s === 'rejected' ? 1 : 0.25, resetsAt: 1798486200, status: s } } }, session_id: SESSION });
  let lastText = '', lastStop = null, n = 0;

  for (const step of spec.steps || []) {
    const mid = `msg_${String(++n).padStart(2, '0')}`;
    const start = { input_tokens: 2, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const usage = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...step.usage };
    const uses = (step.calls || []).map((c, i) => ({ type: 'tool_use', id: `toolu_${n}_${i + 1}`, name: `mcp__${name}__${c.name}`, input: c.input || {} }));
    emit({ type: 'system', subtype: 'status', status: 'requesting', session_id: SESSION });
    stream({ type: 'message_start', message: { id: mid, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: start } }, mid);
    // one event per block, each with the same partial usage and no stop reason, as the real CLI
    for (const b of [...(step.text ? [{ type: 'text', text: step.text }] : []), ...uses]) {
      emit({ type: 'assistant', message: { id: mid, type: 'message', role: 'assistant', model, content: [b], stop_reason: null, usage: start }, parent_tool_use_id: null, session_id: SESSION });
    }
    lastStop = step.stop || (uses.length ? 'tool_use' : 'end_turn');
    lastText = step.text || lastText;
    const answered = () => {
      stream({ type: 'message_delta', delta: { stop_reason: lastStop, stop_sequence: null }, usage }, mid);
      stream({ type: 'message_stop' }, mid);
      rateLimit('allowed');
      for (const k of Object.keys(total)) total[k] += usage[k];
    };
    // the tools are called at once; the answer's usage comes a moment after (deltaAfterMs: later still)
    const results = step.parallel ? Promise.all(uses.map((u) => callTool(u, step))) : (async () => { const out = []; for (const u of uses) out.push(await callTool(u, step)); return out; })();
    if (step.deltaAfterMs) await sleep(step.deltaAfterMs);
    answered();
    const content = await results;
    if (content.length) userEvent(content);
    if (step.stop) break;
  }

  const result = (extra) => emit({ type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: n, stop_reason: lastStop, terminal_reason: 'completed', duration_ms: 1,
    total_cost_usd: 0.0123, usage: total, modelUsage: { [model]: { inputTokens: total.input_tokens, outputTokens: total.output_tokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.0123 } },
    permission_denials: [], result: lastText, session_id: SESSION, ...extra });
  const end = spec.end || 'result';
  if (end === 'crash') { process.stderr.write('Fatal: something broke inside.\n'); process.exit(3); }
  if (end === 'hang') { note({ hanging: true }); await new Promise(() => { setInterval(() => {}, 1000); }); }
  if (end === 'max_turns') { result({ subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', errors: [], result: undefined }); process.exit(1); }
  if (end === 'error') { result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'model_error', errors: ['It broke on the way.'], result: undefined }); process.exit(1); }
  if (end === 'signed_out') { result({ is_error: true, result: 'Not logged in · Please run /login', terminal_reason: 'api_error' }); process.exit(1); }
  if (end === 'limit') {
    // as the Agent SDK's types say a reached limit is told; the wording is made up and not relied on
    rateLimit('rejected');
    emit({ type: 'assistant', message: { id: 'synthetic', type: 'message', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No more use for now.' }], stop_reason: null, usage: {} }, error: 'rate_limit', parent_tool_use_id: null, session_id: SESSION });
    result({ is_error: true, api_error_status: 429, result: 'No more use for now.', terminal_reason: 'api_error' });
    process.exit(1);
  }
  result({});
  if (end === 'result_hang') await new Promise(() => { setInterval(() => {}, 1000); });
  process.exit(0);
}
