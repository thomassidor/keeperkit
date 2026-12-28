import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable, Writable } from 'node:stream';

export const MCP_VERSIONS: string[];

export type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };
export interface McpResult { content: McpContent[]; isError?: boolean; structuredContent?: unknown }

export interface McpTool<Ctx = Record<string, unknown>> {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** A string, { text, image(s), isError, structuredContent }, or a whole MCP result. A throw is an error result with its message. */
  /** ctx.meta: the call's `_meta`, when the client sent one (Claude Code: `claudecode/toolUseId`, the model's id for the call). */
  run(args: Record<string, any>, ctx: Ctx & { protocolVersion?: string; meta?: Record<string, unknown> }): unknown | Promise<unknown>;
}

export interface Mcp<Ctx = Record<string, unknown>> {
  name: string;
  version: string;
  /** One JSON-RPC message in, its answer out; null for a notification. */
  handleMessage(msg: unknown, ctx?: Ctx): Promise<Record<string, unknown> | null>;
  /** Streamable HTTP: POST with a JSON answer (202 for notifications; a batch of at most 100 gets an array), 405 for GET and DELETE, 403 for a foreign Origin. */
  /** body: the request's, when a framework has read it already (Fastify's request.body). */
  handle(req: IncomingMessage & { body?: unknown }, res: ServerResponse, options?: { ctx?: Ctx; body?: unknown }): Promise<void>;
  /** Newline-delimited JSON over stdio; resolves when the input ends. */
  serveStdio(options?: { input?: Readable; output?: Writable; ctx?: Ctx }): Promise<void>;
  /** The tools this ctx sees. */
  tools(ctx?: Ctx): McpTool<Ctx>[];
}

export function createMcp<Ctx = Record<string, unknown>>(options: {
  name: string;
  version?: string;
  title?: string;
  /** Shown to the model: what the tools are for. */
  instructions?: string;
  tools: McpTool<Ctx>[] | ((ctx: Ctx) => McpTool<Ctx>[]);
  /** Origins allowed besides the request's own host (an Origin header from anywhere else is refused). */
  origins?: string[];
  /** 4 MB by default. */
  maxBodyBytes?: number;
  onError?(error: unknown, where: { tool?: string; method?: string; ctx: Ctx }): void;
}): Mcp<Ctx>;
