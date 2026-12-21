export type Backend = 'api' | 'claude-code' | 'codex' | 'gemini' | 'command' | 'fake';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ErrorCode = 'not_installed' | 'not_signed_in' | 'refused' | 'cut_off' | 'bad_answer' | 'timeout' | 'failed';
export class LlmError extends Error { code: ErrorCode; status?: number; costUsd?: number; /** bad_answer: what did not fit the schema. */ problems?: string[]; usage?: Usage; model?: string; constructor(code: ErrorCode, message: string, extra?: object) }

export interface Usage { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; web_search_requests?: number; [k: string]: unknown }
export type JsonSchema = Record<string, unknown>;
export interface Image { mediaType: string; data?: string; buffer?: Uint8Array }

export interface LlmOptions {
  backend?: Backend; model?: string; effort?: Effort;
  /** api: an Anthropic client (made from the environment when left out). */
  client?: unknown; maxTokens?: number; fallback?: boolean;
  /** CLIs */
  command?: string; configDir?: string; timeoutSeconds?: number; name?: string;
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
export const MODELS: Record<string, { alias: string; label: string; prices: [number, number, number, number]; fallback: boolean }>;
export function resolveModel(name: string): string;
export function aliasOf(id: string): string;
export function modelInfo(id: string): (typeof MODELS)[string] | null;
export function hasFallback(id: string): boolean;
export function costOf(usage: Usage, model?: string): number;
export function addUsage(sum: Usage, usage: Usage | null | undefined): Usage;
export function costByModel(byModel: Record<string, Usage>): number;
export function jsonIn(text: unknown): any;
export function checkAnswer(schema: JsonSchema, value: unknown): string[];
export function strictSchema(schema: JsonSchema): JsonSchema;
export function stripNulls<T>(value: T): T;
export function defaultClient(): Promise<unknown>;

export interface ToolResult { text: string; image?: { mediaType: string; data: string } | null; isError?: boolean }
export interface Tool { name: string; description: string; input_schema: JsonSchema; run(input: any, ctx: { call: any; turn: number; messages: any[] }): string | ToolResult | Promise<string | ToolResult> }
export interface LoopResult {
  outcome: 'finished' | 'done' | 'stopped' | 'refused' | 'cut_off' | 'max_turns' | 'error';
  error: string | null; messages: any[]; usage: Usage; byModel: Record<string, Usage>; costUsd: number; lastText: string; turns: number;
}
export const CONTEXT_CLEARING: { trigger: number; keep: number; clearAtLeast: number };
export function loopOptions(model: string, options?: { effort?: Effort; tokenBudget?: number; contextClearing?: Partial<typeof CONTEXT_CLEARING> | false; fallback?: boolean }): Record<string, unknown>;
export function runToolLoop(options: {
  client?: unknown; model?: string; system?: string | unknown[]; prompt?: string | unknown[]; messages?: any[];
  tools?: Tool[]; serverTools?: Record<string, unknown>[]; effort?: Effort; maxTokens?: number; maxTurns?: number; tokenBudget?: number;
  contextClearing?: Partial<typeof CONTEXT_CLEARING> | false; fallback?: boolean; cache?: boolean;
  isFinished?(call: any, result: ToolResult): boolean | Promise<boolean>;
  shouldStop?(state: { turn: number; costUsd: number; usage: Usage; messages: any[] }): string | null | undefined | Promise<string | null | undefined>;
  onTurn?(state: { turn: number; response: any; messages: any[]; usage: Usage; costUsd: number }): void | Promise<void>;
  signal?: AbortSignal; request?: Record<string, unknown>;
}): Promise<LoopResult>;
