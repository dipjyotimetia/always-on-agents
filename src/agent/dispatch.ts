import { executeMcpTool } from "../mcp/bridge.js";
import type { ToolCallOutcome } from "../http/ui/types.js";
import type { SpanHandle } from "../ops/telemetry/spans.js";
import { recordToolCall } from "../ops/tool-log.js";
import { askOperator } from "../permissions/ask.js";
import { PLUGIN_TOOL_PREFIX } from "../plugins/host.js";
import type { PolicyVerdict } from "../policy/policy.js";
import { wrapUntrusted } from "../policy/untrusted.js";
import { routineRequestProblem } from "../timers/routine-request.js";
import { saveAttachment } from "../tools/attachments.js";
import { BROWSER_TOOLS, browserTarget, runBrowserTool } from "../tools/browser.js";
import { seenFiles, splitSeen } from "../tools/seen-files.js";
import { stringField } from "../util/json.js";
import { approvalSummary } from "./approval-summary.js";
import {
  fail,
  failedCall,
  resultText,
  stripIdempotency,
  succeed,
  succeedUntrusted,
  waiting,
  type DispatchContext,
  type SeenVerdict,
} from "./dispatch-context.js";
import { dispatchSecretFill, dispatchSecretUse } from "./dispatch-secrets.js";
import { contextNote } from "./plugin-hooks.js";
import { runDelegation } from "./subagents.js";
import { executeSystemTool, neverRuns, noteWrite, returnsUntrusted } from "./system-tools.js";
import { argumentProblem, executeTool, withMeaning } from "./tool-registry.js";
import { ALWAYS_DEFERS, SECRET_TOOLS, SYSTEM_TOOLS, WEB_RESULT_TOOLS } from "./tool-sets.js";
import { tracedTool } from "./traced.js";
import type { ToolCall, ToolResult } from "./types.js";
import { countRule, policyVerdict, targetCheck } from "./verdict.js";

/*
 * Every tool call of the native engine goes through dispatchTool: is the tool available, what does the
 * policy say, does the operator have to decide, and only then does it run.
 */

/** Run one tool call. Any secret value in the result is replaced before the model sees it. */
export async function dispatchTool(ctx: DispatchContext, call: ToolCall): Promise<ToolResult> {
  const seen: SeenVerdict = {};
  const started = Date.now();
  const tainted = ctx.taint.value;
  const record = (logged: Logged) =>
    recordToolCall(ctx.db, ctx.config, {
      inboxId: ctx.inboxId,
      sessionKey: ctx.sessionKey,
      agent: ctx.agentName ?? "main",
      tool: call.name,
      args: call.arguments,
      ...logged,
      tainted,
      durationMs: Date.now() - started,
      redact: ctx.secrets && ((text) => ctx.secrets?.redact(text) ?? ""),
    });
  return tracedTool(call, { agent: ctx.agentName ?? "main", depth: ctx.depth }, async (traced) => {
    let result: ToolResult;
    try {
      result = await dispatchUnredacted(ctx, call, traced, seen);
    } catch (error) {
      record({ outcome: "stopped" });
      throw error;
    }
    // A command killed by a stop still returns what it printed; it did not finish.
    const logged = ctx.signal.aborted ? { outcome: "stopped" as const } : outcomeOf(call, result, seen.verdict);
    record(logged);
    const hooks = seen.hooked && !ctx.signal.aborted ? ctx.plugins?.bundles.hooks : undefined;
    if (hooks?.has("PostToolUse") && ["ok", "failed"].includes(logged.outcome)) {
      const context = await hooks.afterTool(ctx, hookedCall(call), resultForHooks(ctx, call, result));
      result = { ...result, note: contextNote(context, ctx.taint.value) };
    }
    if (result.ok && !result.deferred && WEB_RESULT_TOOLS.has(call.name)) ctx.links?.add(result.content);
    const { raw: _raw, ...shown } = result;
    if (!ctx.secrets) return shown;
    const { content, note } = shown;
    return { ...shown, content: ctx.secrets.redact(content), ...(note ? { note: ctx.secrets.redact(note) } : {}) };
  });
}

const hookedCall = (call: ToolCall) => ({
  id: call.id,
  name: call.name,
  args: stripIdempotency(call.arguments),
});

/** A call's result as plugins get it: the text the model reads, or an MCP server's answer in the protocol's own form. */
function resultForHooks({ secrets }: DispatchContext, { name }: ToolCall, result: ToolResult): unknown {
  const value =
    result.raw ??
    (name.startsWith("mcp_")
      ? { content: [{ type: "text", text: result.content }], isError: !result.ok }
      : result.content);
  return secrets ? secrets.redactValue(value) : value;
}

type Logged = { outcome: ToolCallOutcome; reason?: string | undefined; output?: string | undefined };

/** What the tool-call log keeps of a result: never the output itself, only a refusal or an error the runtime wrote. */
function outcomeOf(call: ToolCall, result: ToolResult, verdict: PolicyVerdict | undefined): Logged {
  // Outside text is screened for planted instructions, not stored.
  const output = result.content.startsWith("<<<UNTRUSTED_EVENT_DATA>>>") ? result.content : undefined;
  if (result.deferred) return { outcome: "waiting", reason: verdict?.reason };
  if (result.ok) return { outcome: "ok", output };
  if (verdict?.decision === "deny" || result.content.startsWith("needs operator approval"))
    return { outcome: "denied", reason: verdict?.reason };
  // A failed command's text holds what it printed.
  const quiet = output !== undefined || call.name === "run_command" || call.name === "run_with_secret";
  return { outcome: "failed", output, reason: quiet ? undefined : result.content };
}

function notePolicy(traced: SpanHandle, verdict: PolicyVerdict, seen: SeenVerdict): void {
  seen.verdict = verdict;
  traced.set({
    "nightporter.policy.decision": verdict.decision,
    "nightporter.policy.escalated": verdict.reason.includes("raised to ask"),
  });
}

/** What the policy and the operator's rules say, noted on the span, for the log, and as a use of the rule. */
function decide(ctx: DispatchContext, call: ToolCall, traced: SpanHandle, seen: SeenVerdict): PolicyVerdict {
  const verdict = policyVerdict(ctx, call);
  notePolicy(traced, verdict, seen);
  countRule(ctx, verdict, call.name);
  return verdict;
}

async function dispatchUnredacted(
  ctx: DispatchContext,
  call: ToolCall,
  traced: SpanHandle,
  seen: SeenVerdict,
): Promise<ToolResult> {
  if (ctx.allowedTools && !ctx.allowedTools.has(call.name)) {
    const reason = `tool ${call.name} is not available to this agent`;
    seen.verdict = { decision: "deny", reason };
    return fail(call.id, reason);
  }
  const invalid = argumentProblem(call);
  if (invalid) return fail(call.id, invalid);
  const refused = await ctx.plugins?.bundles.hooks.beforeTool(ctx, hookedCall(call));
  if (refused !== undefined) {
    seen.verdict = { decision: "deny", reason: refused };
    return fail(call.id, refused);
  }
  seen.hooked = true;
  // Servers added in the dashboard (mcp_<server>__<tool>). Each server's own approval
  // mode decides whether a call waits for the operator; the policy file can still deny one.
  if (call.name.startsWith("mcp_") && !call.name.startsWith("mcp__")) {
    return await callDashboardMcp(ctx, call, decide(ctx, call, traced, seen));
  }
  const spawnAgent = call.name === "spawn_task" ? stringField(call.arguments, "agent") : undefined;
  if (spawnAgent && !ctx.agents.has(spawnAgent)) {
    return fail(call.id, `unknown agent: ${spawnAgent}`);
  }
  if (SECRET_TOOLS.has(call.name)) {
    if (!ctx.secrets) return fail(call.id, "no secrets are configured");
    traced.set({ "nightporter.secret.use": true });
    return await dispatchSecretUse(ctx, ctx.secrets, call, seen);
  }
  if (call.name === "browser_fill_secrets") {
    traced.set({ "nightporter.secret.use": true });
    return await dispatchSecretFill(ctx, call, seen);
  }
  const verdict = decide(ctx, call, traced, seen);
  if (verdict.decision === "deny") return fail(call.id, `denied by policy: ${verdict.reason}`);
  if (verdict.decision === "ask" && !ALWAYS_DEFERS.has(call.name)) {
    return await deferToOperator(ctx, call, verdict.reason);
  }
  try {
    return await runAllowed(ctx, call);
  } catch (error) {
    return failedCall(ctx, call, error);
  }
}

async function callDashboardMcp(ctx: DispatchContext, call: ToolCall, verdict: PolicyVerdict): Promise<ToolResult> {
  if (verdict.decision === "deny") return fail(call.id, `denied by policy: ${verdict.reason}`);
  let result: ToolResult | null;
  try {
    result = await executeMcpTool({
      db: ctx.db,
      call,
      inboxId: ctx.inboxId,
      sessionKey: ctx.sessionKey,
      signal: ctx.signal,
      guard: ctx.guard,
      tainted: ctx.taint.value,
      subagent: ctx.subagent,
      // A rule the operator added in the control UI holds here too; policy.json leaves this to the server's mode.
      askFirst: verdict.decision === "ask" && verdict.ruleId !== undefined,
    });
  } catch (error) {
    return failedCall(ctx, call, error);
  }
  if (!result) return fail(call.id, `unknown MCP tool: ${call.name}`);
  if (!result.ok || result.deferred) return result;
  // Whatever a remote server returns is data.
  const raw = { content: [{ type: "text", text: result.content }], isError: false };
  return { ...result, ...succeedUntrusted(ctx, { ...call, id: result.toolCallId }, result.content), raw };
}

/** Store the call for the operator to decide on, unless this run or this call cannot wait for that. */
async function deferToOperator(ctx: DispatchContext, call: ToolCall, reason: string): Promise<ToolResult> {
  if (ctx.subagent) {
    return fail(
      call.id,
      `needs operator approval (${reason}). Do not retry; include this request in your report so the parent agent can ask for approval.`,
    );
  }
  // Its subagents work inside this run, which ends when a call waits.
  if (call.name === "delegate")
    return fail(call.id, `denied by policy: ${reason}, and delegate cannot wait for approval`);
  const problem =
    call.name === "save_routine"
      ? routineRequestProblem(ctx.config, call.arguments)
      : neverRuns(ctx.config, call.name, call.arguments);
  if (problem) return fail(call.id, problem);
  let target: Record<string, unknown> | undefined;
  try {
    // The operator decides on a page and an element, not on a bare ref.
    target =
      ctx.browser && (await browserTarget(ctx.browser, ctx.browserKey ?? ctx.sessionKey, call.name, call.arguments));
  } catch (error) {
    return failedCall(ctx, call, error);
  }
  const { page: _page, element: _element, ...asked } = call.arguments;
  // Nor on a wildcard: what it stands for is told, and checked again before the call runs.
  const { args: own } = splitSeen(call.name, target ? { ...asked, ...target } : call.arguments);
  const seen = seenFiles(ctx.config, call.name, own, ctx.notCopied);
  const args = stripIdempotency(seen ? { ...own, seen } : own);
  const { db, inboxId, sessionKey } = ctx;
  return ctx.guard(() => {
    const summary = approvalSummary(db, call.name, args, ctx.taint.value);
    const id = askOperator(
      db,
      { inboxId, sessionKey, toolName: call.name, args },
      (deferredId) => `Approval required for ${call.name} (${deferredId}): ${reason}\n${summary}`,
    );
    return waiting(call.id, id);
  });
}

async function runAllowed(ctx: DispatchContext, call: ToolCall): Promise<ToolResult> {
  const { name } = call;
  if (name.startsWith("mcp__")) {
    if (!ctx.mcp) return fail(call.id, "no MCP servers are configured");
    const result = await ctx.mcp.callTool(name, stripIdempotency(call.arguments), ctx.signal);
    return { ...succeedUntrusted(ctx, call, result.content), ok: result.ok, raw: result.raw };
  }
  if (name.startsWith(PLUGIN_TOOL_PREFIX)) {
    if (!ctx.plugins) return fail(call.id, "no plugins are running");
    const content = await ctx.plugins.callTool(name, stripIdempotency(call.arguments), ctx.signal);
    return succeedUntrusted(ctx, call, resultText(content));
  }
  if (SYSTEM_TOOLS.has(name)) {
    const content = await executeSystemTool(ctx.config, name, call.arguments, ctx.signal, targetCheck(ctx, name));
    noteWrite(ctx.db, ctx.config, name, call.arguments, {
      sessionKey: ctx.sessionKey,
      tainted: ctx.taint.value,
      inCopy: ctx.policyWorkspace !== undefined,
    });
    return returnsUntrusted(ctx.db, ctx.config, name, call.arguments, content)
      ? succeedUntrusted(ctx, call, content)
      : succeed(call.id, content);
  }
  if (BROWSER_TOOLS.has(name)) {
    if (!ctx.browser) return fail(call.id, "browser control is turned off (BROWSER=false)");
    const key = ctx.browserKey ?? ctx.sessionKey;
    const { content, untrusted } = await runBrowserTool(
      ctx.config,
      ctx.browser,
      key,
      name,
      stripIdempotency(call.arguments),
    );
    return untrusted ? succeedUntrusted(ctx, call, content) : succeed(call.id, content);
  }
  if (name === "read_email_attachment") {
    if (!ctx.readAttachment) return fail(call.id, "email is not configured");
    const content = await saveAttachment(ctx.config, ctx.readAttachment, call.arguments, ctx.signal);
    return succeedUntrusted(ctx, call, content);
  }
  if (name === "delegate") {
    const result = await runDelegation(ctx, call, dispatchTool);
    // A subagent that read outside text may repeat it in its report, which has limits of its own.
    return result.ok && ctx.taint.value
      ? succeed(call.id, wrapUntrusted(result.content, Number.POSITIVE_INFINITY))
      : result;
  }
  const ready = await withMeaning(ctx, call, ctx.signal);
  return ctx.guard(() => executeTool(ready, call));
}
