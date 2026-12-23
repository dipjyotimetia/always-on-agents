import type { LiveRun } from "../ops/live.js";
import type { PluginHost } from "../plugins/host.js";
import type { Policy, PolicyVerdict } from "../policy/policy.js";
import { wrapUntrusted } from "../policy/untrusted.js";
import type { AttachmentReader } from "../tools/attachments.js";
import type { BrowserManager } from "../tools/browser.js";
import type { McpManager } from "../tools/mcp.js";
import type { BrainResolver } from "./brains/factory.js";
import type { AgentDefinition } from "./custom-agents.js";
import type { SeenLinks } from "./seen-links.js";
import type { ToolContext } from "./catalog/define.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import type { ModelUsage, ToolCall, ToolResult } from "./types.js";

export interface DispatchContext extends ToolContext {
  policy: Policy;
  policyWorkspace?: string;
  /** Paths the workspace copy this run works in leaves out. */
  notCopied?: readonly string[];
  mcp: McpManager | undefined;
  /** Plugins from plugins.json, for the tools they add. */
  plugins?: PluginHost | undefined;
  agents: Map<string, AgentDefinition>;
  brainFor: BrainResolver;
  /** 0 for the main run, 1 for its subagents, and so on. */
  depth: number;
  subagent: boolean;
  /** When set, only these tools may run (custom agents and subagents). */
  allowedTools: Set<string> | undefined;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
  /** Each model call's tokens and cost, at the price of the model that answered (subagents included). */
  onUsage?: (usage: ModelUsage) => void;
  /** True once the run's token budget is spent; subagents check it before every turn. */
  budgetExceeded?: () => boolean;
  taint: { value: boolean };
  /** Addresses this run was given or read, which it may open even when untrusted. */
  links?: SeenLinks;
  /** Fetches email attachments; read_email_attachment is offered only when it is set. */
  readAttachment?: AttachmentReader | undefined;
  /** Shared Chromium; browser_* tools are offered only when it is set. */
  browser?: BrowserManager | undefined;
  /** Which tab this run drives; defaults to the session key. */
  browserKey?: string;
  /** Progress feed for the control UI; subagents report through their parent's. */
  live?: LiveRun;
  /** gen_ai.agent.name for telemetry: the custom agent, or main. */
  agentName?: string;
}

export function fail(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: false, content };
}

export function succeed(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: true, content };
}

/** A result that holds text from outside: it is wrapped as data, and the session that read it is tainted. */
export function succeedUntrusted(ctx: Pick<DispatchContext, "taint">, call: ToolCall, content: string): ToolResult {
  ctx.taint.value = true;
  return succeed(call.id, wrapUntrusted(content));
}

/** The result of a call that waits for the operator. */
export function waiting(toolCallId: string, deferredId: string): ToolResult {
  return {
    toolCallId,
    ok: true,
    deferred: true,
    deferredId,
    content: `deferred:${deferredId} (waiting for operator approval; end this run)`,
  };
}

export function stripIdempotency(args: Record<string, unknown>): Record<string, unknown> {
  const { idempotencyKey: _ignored, ...rest } = args;
  return rest;
}

/** A tool that threw. An error a remote server or page wrote is data, like its results. */
export function failedCall(ctx: DispatchContext, call: ToolCall, error: unknown): ToolResult {
  if (ctx.signal.aborted) throw error;
  if (!(error instanceof UntrustedError)) return fail(call.id, errorMessage(error));
  ctx.taint.value = true;
  return fail(call.id, wrapUntrusted(error.message));
}

/** Filled in with what the policy said about a call, for the tool-call log. */
export type SeenVerdict = { verdict?: PolicyVerdict };

/** A plugin's result as text, whatever its code really returned. */
export function resultText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}
