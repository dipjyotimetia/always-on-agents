export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** The model wrote arguments that are no JSON object, so what it meant is unknown and the call must not run. */
  unreadable?: true;
  /** Gemini's opaque signature for this call, which it wants back with the call. */
  thoughtSignature?: string;
}

export interface ToolResult {
  toolCallId: string;
  ok: boolean;
  content: string;
  deferred?: boolean;
  deferredId?: string;
  /** What plugins add for the model to read after the result. */
  note?: string;
  /** What plugins are told instead of the content: an MCP server's own answer. */
  raw?: unknown;
}

export type AgentMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  /** `failed`: the call was refused or went wrong, so the text may repeat what the model asked for. */
  | { role: "tool"; toolCallId: string; content: string; failed?: true };

export type RunOutcome =
  | { type: "notified"; body: string }
  /** The answer is in the conversation that the operator wrote in. */
  | { type: "answered" }
  | { type: "silence"; reason: string }
  | { type: "deferred"; deferredId: string; summary: string }
  | { type: "executed_approval" | "failed_approval"; deferredId: string; result: unknown }
  /** The operator cut this run off; what waits in the conversation runs next. */
  | { type: "stopped" }
  | { type: "error"; error: string };

/**
 * JSON Schema object passed to official provider SDKs as the tool input schema.
 * The index signature keeps this assignable to the SDKs' open schema types.
 * An interface without one is not, because interfaces can be merged later.
 */
export interface ToolInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
}

export interface BrainInput {
  messages: AgentMessage[];
  tools: ToolDef[];
  signal?: AbortSignal;
  /**
   * Instructions and memory index loaded on every run, sent before everything else but the tools.
   * Providers cache a prompt from its start up to the first change, so nothing that differs per run may be in it.
   */
  cacheableSystemPrefix?: string;
  /**
   * What will send these messages again: `never` nothing, so writing them to a cache would only cost;
   * `run` only the next turns of this run. Unset: later runs of the session too, perhaps after a pause.
   */
  resent?: "never" | "run";
}

/** Which provider and model actually answered; set by the brain factory, also after a fallback. */
export interface BrainServed {
  provider?: string;
  /** The configured name, which has the price. */
  model?: string;
  /** The name in the provider's reply, where it gives one: a dated snapshot, or another model altogether. */
  servedBy?: string;
}

export type BrainOutput =
  | ({
      type: "message";
      content: string;
      usage?: TokenUsage;
      /** The reply hit its length limit, so its end is missing. */
      truncated?: boolean;
    } & BrainServed)
  | ({
      type: "tool_calls";
      content?: string;
      toolCalls: ToolCall[];
      usage?: TokenUsage;
      /** The reply hit its length limit, so arguments may be missing: do not run the calls. */
      truncated?: boolean;
    } & BrainServed);

export interface Brain {
  complete(input: BrainInput): Promise<BrainOutput>;
  /** The provider and model this brain calls first, for telemetry. */
  readonly label?: { provider: string; model: string };
}

export interface TokenUsage {
  /** All input tokens, cached ones included. */
  inputTokens: number;
  outputTokens: number;
  /** Of inputTokens: read from the provider's prompt cache, when it reports them. */
  cacheReadTokens?: number;
  /** Of inputTokens: written to the provider's prompt cache, when it reports them. */
  cacheWriteTokens?: number;
  /** Of cacheWriteTokens: kept for an hour, which Anthropic bills at twice the input price. */
  cacheWriteHourTokens?: number;
  /** What the provider says it charged, in USD, when it says so. Otherwise the price list decides. */
  costUsd?: number;
}

/** One model call's usage as the loops report it: tokens, cost and who answered. */
export interface ModelUsage extends TokenUsage {
  /** USD at the price of the provider and model that answered (src/ops/pricing.ts). */
  costUsd: number;
  provider?: string;
  model?: string;
  /** True when the provider reported no usage and the runtime estimated it. */
  estimated?: boolean;
}

/** Which provider answers. `auto` picks one from the keys that are set. */
export type BrainKind = "auto" | "mock" | "anthropic" | "openai" | "gemini" | "openrouter";
export type ResolvedBrain = Exclude<BrainKind, "auto">;
