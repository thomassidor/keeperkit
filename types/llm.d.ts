export type Backend = 'api' | 'claude-code' | 'codex' | 'gemini' | 'command' | 'fake';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ErrorCode = 'not_installed' | 'not_signed_in' | 'usage_limit' | 'refused' | 'cut_off' | 'bad_answer' | 'timeout' | 'failed';
export class LlmError extends Error { code: ErrorCode; status?: number; costUsd?: number; /** bad_answer: what did not fit the schema. */ problems?: string[]; usage?: Usage; model?: string; constructor(code: ErrorCode, message: string, extra?: object) }

export interface Usage { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; web_search_requests?: number;
  /** In a sum: the part from requests with a prompt over 100,000 tokens, which some models price apart. */
  long_prompt?: Usage; [k: string]: unknown }
/** What each backend is: its names, whether it holds an answer to the schema itself, whether it takes images. */
export interface BackendInfo { label: string; short: string; holdsSchema: boolean; images: boolean; models?: string[]; recommended?: string }
export const BACKENDS: Record<Backend, BackendInfo>;
/** The command-line backends, with their default command and how to install them. */
export const CLIS: Record<'claude-code' | 'codex' | 'gemini' | 'command', BackendInfo & { command: string; install: string; signIn(options: LlmOptions): string; [k: string]: unknown }>;
/** Whether a command can be found: a path that exists, or a name on PATH. */
export function onPath(command: string): boolean;
export type JsonSchema = Record<string, unknown>;
export interface Image { mediaType: string; data?: string; buffer?: Uint8Array }

export interface LlmOptions {
  backend?: Backend; model?: string; effort?: Effort;
  /** api: an Anthropic client (made from the environment when left out). */
  client?: unknown; maxTokens?: number; fallback?: boolean;
  /** CLIs */
  command?: string; configDir?: string; timeoutSeconds?: number; name?: string;
  /** claude-code: leave ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN out of the CLI's environment, so it runs on the plan's login. */
  ignoreApiKeys?: boolean;
  args?: string[]; schemaEnv?: string; modelEnv?: string; imagesEnv?: string;
  /** fake */
  answer?: unknown;
}
export interface AskRequest { prompt: string; system?: string; schema?: JsonSchema; images?: Image[]; model?: string; effort?: Effort; maxTokens?: number; retries?: number; signal?: AbortSignal }
export interface Answer<T = any> { data: T | null; text: string; model: string | null; usage: Usage | null; costUsd: number; tries: number }
export interface Llm {
  backend: Backend; label: string; short: string; model: string | null;
  ask<T = any>(req: AskRequest): Promise<Answer<T>>;
  status(): Promise<{ loggedIn: boolean; who: string | null } | null>;
  signInHint(): string;
}
export function createLlm(options?: LlmOptions): Llm;

export const DEFAULT_MODEL: string;
export const EFFORTS: Effort[];
export const MODELS: Record<string, { alias: string; label: string; prices: [number, number, number, number]; long?: [number, number, number, number]; fallback: boolean }>;
export function resolveModel(name: string): string;
export function aliasOf(id: string): string;
export function modelInfo(id: string): (typeof MODELS)[string] | null;
export function hasFallback(id: string): boolean;
/** USD for one request's usage; for usage summed over requests, costByModel. */
export function costOf(usage: Usage, model?: string): number;
export function addUsage(sum: Usage, usage: Usage | null | undefined, model?: string | null): Usage;
export function costByModel(byModel: Record<string, Usage>): number;
export function jsonIn(text: unknown): any;
export function checkAnswer(schema: JsonSchema, value: unknown): string[];
export function strictSchema(schema: JsonSchema): JsonSchema;
/** With the schema, only the nulls it doesn't allow itself. */
export function stripNulls<T>(value: T, schema?: JsonSchema | null): T;
export function defaultClient(): Promise<unknown>;

export interface ToolResult { text: string; image?: { mediaType: string; data: string } | null; isError?: boolean }
export interface Tool {
  name: string; description: string; input_schema: JsonSchema;
  /** ctx.signal (not on the api backend) fires when the run has ended, or the caller has given up on this call. */
  run(input: any, ctx: { call: any; turn: number; messages: any[]; signal?: AbortSignal }): string | ToolResult | Promise<string | ToolResult>;
}
export interface LoopResult {
  outcome: 'finished' | 'done' | 'stopped' | 'refused' | 'cut_off' | 'max_turns' | 'error';
  /** turns: how many answers the model gave. errorCode: with the outcome "error", what kind; null otherwise. */
  error: string | null; errorCode: ErrorCode | null; messages: any[]; usage: Usage; byModel: Record<string, Usage>; costUsd: number; lastText: string; turns: number;
  /** Not on the api backend: the plan's limits as Claude Code last reported them (its rate_limit_info), or null. */
  rateLimit?: Record<string, unknown> | null;
  /** claude-code: the version of the CLI that ran, when it said. */
  cliVersion?: string | null;
}
/** One answer of the scripted model (backend "fake"). */
export interface FakeStep {
  text?: string; calls?: { name: string; input?: Record<string, unknown>; id?: string }[]; usage?: Usage;
  stop?: 'refusal' | 'max_tokens' | 'model_context_window_exceeded'; rateLimit?: Record<string, unknown>;
  /** Ends the run as a failing CLI would, with this code. */
  error?: ErrorCode | true; message?: string;
}
export type FakeScript = (FakeStep | null)[] | ((state: { turn: number; results: { id: string; name: string; input: any; text: string; isError: boolean }[]; messages: any[] }) => FakeStep | null | undefined | Promise<FakeStep | null | undefined>);
export const CONTEXT_CLEARING: { trigger: number; keep: number; clearAtLeast: number };
export function loopOptions(model: string, options?: { effort?: Effort; tokenBudget?: number; contextClearing?: Partial<typeof CONTEXT_CLEARING> | false; fallback?: boolean }): Record<string, unknown>;
export function runToolLoop(options: {
  /**
   * 'api' (default), or 'fake': a script for the model, with the tools really run. On 'fake', client, messages, serverTools,
   * maxTokens, tokenBudget, contextClearing, cache, fallback and request are refused, the input of each call is checked
   * against the tool's input_schema, and shouldStop runs before each tool call.
   */
  backend?: 'api' | 'claude-code' | 'fake';
  /** fake: what the model answers, turn by turn. */
  script?: FakeScript;
  /** claude-code, fake: how many tools may run at the same time (1). */
  concurrency?: number;
  /**
   * claude-code: the Claude Code CLI runs the loop on its own login and reaches only these tools, over an MCP server
   * on 127.0.0.1 that lasts as long as the run. prompt and system are text; model is a name the CLI takes ("opus").
   * command, configDir and ignoreApiKeys are those of createLlm. timeoutSeconds (600) is for the whole run;
   * toolTimeoutSeconds (300) for one tool call; name ("keeperkit") names the server: the model sees mcp__<name>__<tool>.
   */
  command?: string; configDir?: string; ignoreApiKeys?: boolean; timeoutSeconds?: number; toolTimeoutSeconds?: number; name?: string;
  client?: unknown; model?: string; system?: string | unknown[]; prompt?: string | unknown[]; messages?: any[];
  tools?: Tool[]; serverTools?: Record<string, unknown>[]; effort?: Effort; maxTokens?: number; maxTurns?: number; tokenBudget?: number;
  contextClearing?: Partial<typeof CONTEXT_CLEARING> | false; fallback?: boolean; cache?: boolean;
  isFinished?(call: any, result: ToolResult): boolean | Promise<boolean>;
  shouldStop?(state: { turn: number; costUsd: number; usage: Usage; messages: any[] }): string | null | undefined | Promise<string | null | undefined>;
  onTurn?(state: { turn: number; response: any; messages: any[]; usage: Usage; costUsd: number; rateLimit?: Record<string, unknown> | null }): void | Promise<void>;
  signal?: AbortSignal; request?: Record<string, unknown>;
}): Promise<LoopResult>;
