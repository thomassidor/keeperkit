// The tool loop on the Claude Code CLI, on its own login (a Claude plan): the CLI runs the loop, and reaches the
// app's tools, and nothing else, over MCP.
//
//   1. An HTTP server on 127.0.0.1, on a port of its own, serves the tools (keeperkit/mcp). Each run has a new random
//      token, and a request without it gets a 401.
//   2. The server's address and token, and the system prompt, go into files only this user can read. Not into
//      arguments: other programs can see a command line, and Windows limits its length.
//   3. `claude -p` runs in keeperkit's empty folder with its own tools off, no other MCP servers, no slash commands
//      and no saved session; the prompt comes on stdin.
//   4. Its events (stream-json) give the turns, the usage, the plan's limits and how the run ended. The first one
//      lists the tools: if the app's server isn't connected, or a tool is listed that isn't the app's, the run stops.
//   5. However the run ends, the CLI and what it started are ended, the server closed and the files deleted. A tool
//      call still under way is waited for first, so the app's own work is never left half done.
//
// The tool calls follow tool-call.js. Tested with Claude Code 2.1.358 (TESTED_CLI).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createMcp } from '../../mcp.js';
import { addUsage, costByModel } from '../cost.js';
import { killTree, spawnCommand } from '../spawn.js';
import { createToolCalls } from '../tool-call.js';
import { CLIS, claudeFailure, workDir } from './cli.js';

export const TESTED_CLI = '2.1.358';

const KEYS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const CUT_OFF = { max_tokens: 'a reply was cut off (max_tokens)', model_context_window_exceeded: 'a reply was cut off (the context window is full)' };
// A tool is called as soon as the model has written the call, a moment before the answer's usage arrives. A call waits
// this long for it, so shouldStop and the tool see the turn they belong to; and the CLI is given this long after the
// finishing tool, so the last answer is counted.
const ANSWER_WAIT_MS = 500, FINISH_WAIT_MS = 2000;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });

// CLIs still running when this process ends are ended with it
const live = new Set();
let hooked = false;
function track(child) {
  if (!hooked) {
    hooked = true;
    process.once('exit', () => {
      for (const c of live) {
        if (process.platform !== 'win32') { killTree(c, 'SIGKILL'); continue; }
        try { execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* gone */ }
      }
    });
  }
  live.add(child);
}

export async function runCliLoop({
  model = undefined, system = undefined, prompt = undefined, tools = [], effort = 'high', maxTurns = 250, concurrency = 1,
  isFinished = () => false, shouldStop = () => null, onTurn = () => {}, signal = undefined,
  command = undefined, configDir = undefined, ignoreApiKeys = false, timeoutSeconds = 600, toolTimeoutSeconds = 300, name = 'keeperkit',
} = {}) {
  if (typeof prompt !== 'string' || !prompt) throw new Error('runToolLoop: on the "claude-code" backend the prompt is text, and can\'t be empty.');
  if (system != null && typeof system !== 'string') throw new Error('runToolLoop: on the "claude-code" backend the system prompt is text.');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) throw new Error(`runToolLoop: the name "${name}" should be 1 to 32 letters, digits, _ or -.`);
  const a = CLIS['claude-code'];
  const msgs = [{ role: 'user', content: prompt }];
  const usage = {}, byModel = {};
  const answersById = new Map();   // the model's answers, by message id
  const counted = new Set();       // tool call ids whose answer is complete: its usage counted, onTurn called
  const waiters = new Map();       // tool call id → who waits for that
  const received = new Set();      // tool call ids that reached the server
  let answers = 0, lastText = '', rateLimit = null, lastStop = null, lastError = null, errorText = '', result = null, cliVersion = null;
  let ending = null, concluded = false, current = null, child = null, spawnError = null, exit = null, stderr = '', noise = '', stopping = false, hardKill = null;
  let closed = Promise.resolve(), hasClosed = false, giveUp = () => {};   // the CLI has closed
  const costUsd = () => (result?.total_cost_usd ?? costByModel(byModel));

  // ending the run: the first reason counts
  function finish(outcome, error = null, errorCode = null) {
    if (concluded) return;
    if (!ending) ending = { outcome, error, errorCode };
    calls.end(outcome, error);
    stopChild(ending.outcome === 'finished');
  }
  async function stopChild(graceful) {
    if (stopping || !child || hasClosed) return;
    stopping = true;
    // the answer that made the finishing call still gets counted
    if (graceful) await Promise.race([Promise.all([...received].map(answered)).then(() => sleep(20)), sleep(FINISH_WAIT_MS)]);
    if (hasClosed) return;
    killTree(child);
    // one that won't go is ended the hard way; and if its output still stays open, the run stops waiting for it
    hardKill = setTimeout(() => {
      if (hasClosed) return;
      killTree(child, 'SIGKILL');
      hardKill = setTimeout(giveUp, 3000);
      hardKill.unref();
    }, 5000);
    hardKill.unref();
  }
  const calls = createToolCalls({
    tools, isFinished, shouldStop, concurrency,
    state: () => ({ turn: Math.max(0, answers - 1), costUsd: costUsd(), usage, messages: msgs }),
    onEnd: (e) => finish(e.outcome, e.error, e.outcome === 'error' ? 'failed' : null),
  });
  const over = () => ({ ...conclude(), messages: msgs, usage, byModel, costUsd: costUsd(), lastText, turns: answers, rateLimit, cliVersion });
  if (signal?.aborted) { ending = { outcome: 'stopped', error: 'stopped', errorCode: null }; return over(); }

  // --- the model's answers, from the events -----------------------------------------------------------------
  const answered = (id) => (counted.has(id) ? Promise.resolve() : new Promise((r) => { waiters.set(id, [...(waiters.get(id) || []), r]); }));
  function answerOf(id, message) {
    let an = answersById.get(id);
    if (!an) {
      an = { id, model: message?.model || model || 'unknown', start: message?.usage || {}, delta: null, uses: [], texts: [], done: false, msg: { role: 'assistant', content: [] } };
      answersById.set(id, an);
      msgs.push(an.msg);
    }
    return an;
  }
  // an answer is complete: its usage is final
  async function count(an, tell = true) {
    if (an.done || !an.delta) return;
    an.done = true;
    const u = { ...an.start, ...(an.delta.usage || {}) };
    addUsage(usage, u, an.model);
    addUsage(byModel[an.model] ||= {}, u, an.model);
    answers++;
    lastStop = an.delta.delta?.stop_reason || null;
    try {
      if (tell) await onTurn({ turn: answers - 1, response: { id: an.id, model: an.model, content: an.msg.content, stop_reason: lastStop, usage: u }, messages: msgs, usage, costUsd: costUsd(), rateLimit });
    } finally {
      for (const id of an.uses) release(id);
    }
  }
  function release(id) {
    counted.add(id);
    for (const r of waiters.get(id) || []) r();
    waiters.delete(id);
  }

  function checkInit(ev) {
    cliVersion = ev.claude_code_version || null;
    const mine = new Set(tools.map((t) => `mcp__${name}__${t.name}`));
    const server = (ev.mcp_servers || []).find((s) => s.name === name);
    const listed = ev.tools || [];
    const others = listed.filter((t) => !mine.has(t)), missing = [...mine].filter((t) => !listed.includes(t));
    if (server?.status !== 'connected') finish('error', `Claude Code didn't connect to the app's tools: the "${name}" server is ${server ? `"${server.status}"` : 'not listed'}.`, 'failed');
    else if (others.length) finish('error', `Claude Code offers tools that aren't the app's (${others.slice(0, 5).join(', ')}), so the run was stopped.`, 'failed');
    else if (missing.length) finish('error', `Claude Code doesn't offer the app's ${missing.slice(0, 5).join(', ')}.`, 'failed');
  }

  async function onEvent(ev) {
    if (ev.type === 'system' && ev.subtype === 'init') checkInit(ev);
    else if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (e.type === 'message_start') current = answerOf(e.message?.id || ev.api_message_id, e.message);
      else if (e.type === 'message_delta' && (ev.api_message_id || current)) (ev.api_message_id ? answerOf(ev.api_message_id) : current).delta = e;
      else if (e.type === 'message_stop' && (ev.api_message_id || current)) await count(ev.api_message_id ? answerOf(ev.api_message_id) : current);
    } else if (ev.type === 'assistant') {
      const m = ev.message || {};
      // an API error is told as a message of the CLI's own, not the model's
      if (ev.error) { lastError = ev.error; errorText = (m.content || []).map((b) => b.text || '').join(' ').trim() || errorText; msgs.push({ role: 'assistant', content: m.content || [], error: ev.error }); return; }
      const an = answerOf(m.id, m);
      for (const b of m.content || []) {
        an.msg.content.push(b);
        if (b.type === 'text') an.texts.push(b.text);
        if (b.type === 'tool_use') an.uses.push(b.id);
      }
      lastText = an.texts.join('\n').trim() || lastText;
    } else if (ev.type === 'user') msgs.push({ role: 'user', content: ev.message?.content ?? [] });
    else if (ev.type === 'rate_limit_event') rateLimit = ev.rate_limit_info || rateLimit;
    else if (ev.type === 'result') {
      result = ev;
      setTimeout(() => stopChild(false), 3000).unref();   // the CLI ends by itself after its result; if not, it is ended
    }
    // any other type is one this version doesn't know: left alone
  }

  // how the run ended, once the CLI has closed
  function conclude() {
    if (ending) return ending;
    if (spawnError) {
      return spawnError.code === 'ENOENT'
        ? { outcome: 'error', error: `Couldn't find ${a.label} ("${command || a.command}"). ${a.install}`, errorCode: 'not_installed' }
        : { outcome: 'error', error: spawnError.message, errorCode: 'failed' };
    }
    if (result) {
      if (result.subtype === 'error_max_turns' || result.terminal_reason === 'max_turns') return { outcome: 'max_turns', error: null, errorCode: null };
      if (lastStop === 'refusal') return { outcome: 'refused', error: 'the model declined', errorCode: null };
      if (CUT_OFF[lastStop]) return { outcome: 'cut_off', error: CUT_OFF[lastStop], errorCode: null };
      if (lastError === 'max_output_tokens') return { outcome: 'cut_off', error: CUT_OFF.max_tokens, errorCode: null };
      if (result.terminal_reason === 'prompt_too_long') return { outcome: 'cut_off', error: CUT_OFF.model_context_window_exceeded, errorCode: null };
      if (result.is_error || (result.subtype && result.subtype !== 'success')) {
        const why = String(result.result || (result.errors || []).join('; ') || errorText || result.subtype || '').slice(0, 400);
        return { outcome: 'error', error: `Claude Code: ${why}`, errorCode: claudeFailure({ status: result.api_error_status, error: lastError, rateLimit, text: why }) };
      }
      return { outcome: 'done', error: null, errorCode: null };
    }
    const tail = (stderr || noise).trim().slice(-400);
    const hint = /unknown option|unknown argument/i.test(tail) ? ` This version of the CLI may be too old: the loop was tested with ${TESTED_CLI}.` : '';
    return { outcome: 'error', error: `${a.label} ended (${exit ?? 'no exit code'}) without a result${tail ? `: ${tail}` : '.'}${hint}`, errorCode: claudeFailure({ error: lastError, rateLimit, text: tail }) };
  }

  // --- the server, the files, the CLI ----------------------------------------------------------------------
  const token = crypto.randomBytes(32).toString('base64url');
  const bearer = Buffer.from(`Bearer ${token}`);
  let made = 0;
  const mcp = createMcp({
    name, version: '1.0.0',
    tools: tools.map((t) => ({
      name: t.name, description: t.description || '', inputSchema: t.input_schema || { type: 'object', properties: {} },
      async run(input, ctx) {
        const id = String(ctx.meta?.['claudecode/toolUseId'] || `call_${++made}`);
        received.add(id);
        if (!calls.ended) await Promise.race([answered(id), sleep(ANSWER_WAIT_MS)]);
        const r = await calls.call({ id, name: t.name, input }, ctx.gone);
        // once the run has ended the CLI gets no more results: with one, the model would start an answer nobody reads
        if (ending) await closed;
        return { text: r.text || (r.isError ? 'Failed.' : 'Done.'), ...(r.image ? { image: { data: r.image.data, mimeType: r.image.mediaType } } : {}), isError: Boolean(r.isError) };
      },
    })),
  });
  const server = http.createServer((req, res) => {
    const got = Buffer.from(String(req.headers.authorization || ''));
    if (got.length !== bearer.length || !crypto.timingSafeEqual(got, bearer)) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":"unauthorized"}'); }
    if ((req.url || '').split('?')[0] !== '/mcp') { res.writeHead(404); return res.end(); }
    // the CLI gives up on a call (its time limit): the tool hears of it through ctx.signal
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    mcp.handle(req, res, { ctx: { gone: gone.signal } }).catch(() => res.destroy());
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let dir = null, timer = null;
  const stop = () => finish('stopped', 'stopped');

  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeperkit-loop-'));
    const configFile = path.join(dir, 'mcp.json'), systemFile = path.join(dir, 'system.txt');
    fs.writeFileSync(configFile, JSON.stringify({ mcpServers: { [name]: { type: 'http', url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
    if (system) fs.writeFileSync(systemFile, system, { mode: 0o600 });
    // --include-partial-messages: only its events carry an answer's stop reason and final usage
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--tools', '', '--strict-mcp-config', '--mcp-config', configFile, '--allowedTools', `mcp__${name}__*`,
      '--disable-slash-commands', '--no-session-persistence', '--max-turns', String(maxTurns),
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(system ? ['--system-prompt-file', systemFile] : [])];
    // every tool up front; and the CLI's three limits on a tool call, which by default cut a call off after a minute
    // while the tool goes on, or move it to the background after two, where its result is lost
    const toolMs = Math.max(1, Math.round(toolTimeoutSeconds * 1000));
    const env = { ...a.env({ configDir, ignoreApiKeys }), ENABLE_TOOL_SEARCH: 'false', MCP_TOOL_TIMEOUT: String(toolMs),
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: String(toolMs), CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: String(toolMs + 60000) };

    closed = new Promise((resolve) => {
      try { child = spawnCommand(command || a.command, args, { cwd: workDir(), env, ownGroup: true }); } catch (e) { spawnError = e; return resolve(); }
      track(child);
      const end = () => { hasClosed = true; live.delete(child); resolve(); };
      child.on('error', (e) => { spawnError = e; end(); });
      child.on('close', (code, sig) => { exit = code ?? sig; end(); });
      giveUp = () => { child.stdout.destroy(); child.stderr.destroy(); exit ??= 'not ended'; resolve(); };
    });
    let chain = Promise.resolve();
    if (child) {
      let buffer = '';
      // as text: a letter split over two chunks stays whole
      child.stdout.setEncoding('utf8').on('data', (d) => {
        buffer += d;
        for (let i; (i = buffer.indexOf('\n')) >= 0;) {
          const line = buffer.slice(0, i).trim();
          buffer = buffer.slice(i + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { noise = `${noise}\n${line}`.slice(-2000); continue; }
          // one after another, in the order they came; a throw is one of the app's own functions'
          chain = chain.then(() => onEvent(ev)).catch((e) => finish('error', e?.message || String(e), 'failed'));
        }
      });
      child.stderr.setEncoding('utf8').on('data', (d) => { stderr = (stderr + d).slice(-4000); });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
      if (timeoutSeconds > 0) {
        timer = setTimeout(() => finish('error', `${a.short} took longer than ${timeoutSeconds} s.`, 'timeout'), timeoutSeconds * 1000);
        timer.unref();
      }
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    }
    await closed;
    await chain;
    // an answer whose end was never told (the CLI was ended first) still counts, when its usage is known
    for (const an of answersById.values()) await count(an, false).catch(() => {});
    if (result?.usage) {
      // the CLI's own totals, when it gave them
      for (const k of KEYS) usage[k] = result.usage[k] || 0;
      for (const [m, u] of Object.entries(result.modelUsage || {})) {
        Object.assign(byModel[m] ||= {}, { input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cache_creation_input_tokens: u.cacheCreationInputTokens || 0, cache_read_input_tokens: u.cacheReadInputTokens || 0 });
      }
    }
    const end = conclude();
    concluded = true;
    calls.end(end.outcome, end.error);   // tools still running see their signal, and calls yet to come are refused
    for (const id of [...waiters.keys()]) release(id);
    await calls.idle();
    return { ...end, messages: msgs, usage, byModel, costUsd: costUsd(), lastText, turns: answers, rateLimit, cliVersion };
  } finally {
    concluded = true;
    clearTimeout(timer);
    clearTimeout(hardKill);
    signal?.removeEventListener('abort', stop);
    if (child && !hasClosed) killTree(child, 'SIGKILL');   // only after a throw: otherwise it has closed by now
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left for the system */ }
  }
}
