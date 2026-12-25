import { type DeferredCall, denialReason, getDeferredCall } from "../../permissions/defer.js";
import { executeApprovedCall } from "../../permissions/execute-approved.js";
import type { HookContext } from "../../plugins/bundle/run-hooks.js";
import type { Policy } from "../../policy/policy.js";
import { commandFolder } from "../../policy/rules.js";
import { cutText, wrapUntrusted } from "../../policy/untrusted.js";
import { storedTarget, type BrowserTarget } from "../../tools/browser.js";
import { splitSeen } from "../../tools/seen-files.js";
import { errorMessage } from "../../util/errors.js";
import { parseJson, parseJsonObject, recordOrEmpty, stringField } from "../../util/json.js";
import { callServices, type RunAgentOptions } from "../run.js";
import { cdCommand, grantKey } from "./gate.js";

/** What the operator's decisions in a batch allow this run to do, and what it is told about them. */
export type Decisions = {
  /** One-time grants: the key of a call that was deferred, to the id it was approved under. */
  grants: Map<string, string>;
  /** The page and element the operator approved, by the key of the call that acts on them. */
  targets: Map<string, BrowserTarget>;
  /** The prompt of a run that resumes after decisions; empty without any. */
  note: string;
  /** What plugins said about the calls that ran. */
  context: HookContext[];
};

type DecisionContext = Pick<
  RunAgentOptions,
  "db" | "config" | "inboxId" | "sessionKey" | "events" | "signal" | "services"
> & {
  policy: Policy;
  taint: { value: boolean };
  guard: <T>(work: () => T) => T;
};

/** Turn the approval events of a batch into grants for the exact calls that were deferred. */
export async function readDecisions(ctx: DecisionContext): Promise<Decisions> {
  const decisions: Decisions = { grants: new Map(), targets: new Map(), note: "", context: [] };
  for (const event of ctx.events.filter((item) => item.source === "approval")) {
    const row = getDeferredCall(ctx.db, stringField(parseJsonObject(event.payload), "deferredId") ?? "");
    if (!row || row.session_key !== ctx.sessionKey || row.inbox_id !== ctx.inboxId) {
      throw new Error("approval event does not match a deferred call in this session");
    }
    // A runtime action (send_external, proxied_request, set_goal, ...) deferred by
    // request_approval here or by the native engine: the runtime runs the stored
    // arguments itself, exactly as the native engine does.
    decisions.note += row.tool_name.startsWith("sdk:")
      ? readSdkDecision(ctx, row, decisions)
      : await runRuntimeAction(ctx, row, decisions);
  }
  return decisions;
}

function afterDenial(row: DeferredCall): string {
  const reason = denialReason(row);
  return reason
    ? `Do not retry it as it was. The operator's reason, which you follow like any message from them: ${JSON.stringify(reason)}`
    : "Do not retry it; continue without it.";
}

async function runRuntimeAction(ctx: DecisionContext, row: DeferredCall, { context }: Decisions): Promise<string> {
  const { id, tool_name: toolName, status } = row;
  if (status === "denied") return `The operator denied ${toolName} (${id}). ${afterDenial(row)}\n`;
  if (status !== "approved" && status !== "executed" && status !== "failed") {
    return `The ${toolName} call (${id}) could not run (${status}). Ask again only if it is still needed.\n`;
  }
  try {
    const execution = await executeApprovedCall({
      ...callServices(ctx.services ?? {}),
      db: ctx.db,
      deferredId: id,
      inboxId: ctx.inboxId,
      sessionKey: ctx.sessionKey,
      guard: ctx.guard,
      config: ctx.config,
      policy: ctx.policy,
      signal: ctx.signal ?? new AbortController().signal,
    });
    context.push(...(execution.context ?? []));
    const { untrusted } = recordOrEmpty(execution.result);
    if (untrusted === true) ctx.taint.value = true;
    const text = JSON.stringify(execution.result ?? null);
    const result = untrusted === true ? wrapUntrusted(text) : cutText(text);
    return execution.ok
      ? `The operator approved ${toolName} (${id}); the runtime ran the stored call. Do not repeat it. Result:\n${result}\n`
      : `The operator approved ${toolName} (${id}) but it failed. Result:\n${result}\n`;
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return `The approved ${toolName} call (${id}) could not run: ${errorMessage(error)}\n`;
  }
}

/** A call the SDK makes itself: approval grants it once, and the model is told to make it again. */
function readSdkDecision({ config }: DecisionContext, row: DeferredCall, { grants, targets }: Decisions): string {
  const toolName = row.tool_name.slice("sdk:".length);
  const { args: stored } = splitSeen(toolName, recordOrEmpty(parseJson(row.arguments_json)));
  const target = storedTarget(toolName, stored);
  // The page and element, and a command's folder, were added for the operator; the model's call does not have them.
  const { page: _page, element: _element, ...browserArgs } = stored;
  const { cwd: storedCwd, ...bashArgs } = stored;
  const args = target ? browserArgs : toolName === "Bash" ? bashArgs : stored;
  const shown = JSON.stringify(args).slice(0, 2000);
  switch (row.status) {
    case "approved": {
      if (target) targets.set(grantKey(toolName, args), target);
      if (toolName !== "Bash") {
        grants.set(grantKey(toolName, args), row.id);
        return `The operator approved ${toolName} with ${shown}. Make exactly that call once now, then continue.\n`;
      }
      // As stored, links not followed again: a folder replaced by a link since then is not the approved one.
      const folder = typeof storedCwd === "string" ? storedCwd : commandFolder(config.workspaceDir, undefined);
      grants.set(grantKey(toolName, { ...args, cwd: folder }), row.id);
      return (
        `The operator approved ${toolName} with ${shown} in the folder ${folder}. ` +
        `Unless the shell is already there, run ${cdCommand(folder)} by itself first. Then make exactly the approved call once and continue.\n`
      );
    }
    case "denied":
      return `The operator denied ${toolName} with ${shown}. ${afterDenial(row)}\n`;
    case "executed":
      return `The approved ${toolName} call with ${shown} already ran. Do not repeat it; continue.\n`;
    default:
      return `The ${toolName} call with ${shown} could not run (${row.status}). Ask again only if it is still needed.\n`;
  }
}
