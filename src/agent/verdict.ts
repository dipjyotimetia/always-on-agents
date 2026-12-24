import path from "node:path";
import { allowsUntrustedRead, evaluatePolicy, refuseProgressNote, type PolicyVerdict } from "../policy/policy.js";
import { applyStandingRules, noteRuleUse, targetRefusal, type RuleInput } from "../policy/rules.js";
import { startsGit, untrustedGitDir } from "../tools/git-safety.js";
import { resolveSandbox } from "../tools/sandbox.js";
import { errorMessage } from "../util/errors.js";
import { stringField } from "../util/json.js";
import { realResolve, within } from "../util/paths.js";
import type { DispatchContext } from "./dispatch-context.js";
import { argText } from "./catalog/define.js";
import { MEMORY_PATH_TOOLS, SYSTEM_TOOLS } from "./tool-sets.js";
import type { ToolCall } from "./types.js";

/*
 * What the policy and the operator's rules decide about a call of the native engine.
 */

type VerdictContext = Pick<
  DispatchContext,
  "config" | "policy" | "taint" | "startedBy" | "policyWorkspace" | "links" | "plugins"
> &
  Partial<Pick<DispatchContext, "db">>;

/**
 * The real path that policy rules see, so a symlink cannot dodge them. A path in a job's
 * copy of the workspace stands for the same path in the original, however it is spelled.
 */
function policyPath(ctx: Pick<DispatchContext, "config" | "policyWorkspace">, requested: string): string {
  const real = realResolve(path.resolve(ctx.config.workspaceDir, requested));
  if (ctx.policyWorkspace === undefined) return real;
  const copy = realResolve(ctx.config.workspaceDir);
  return within(real, copy) ? realResolve(path.join(ctx.policyWorkspace, path.relative(copy, real))) : real;
}

/** Tools that read the workspace when the call names no path. */
const DEFAULT_TO_WORKSPACE: ReadonlySet<string> = new Set(["list_dir", "search_files"]);

export function policyVerdict(ctx: VerdictContext, call: ToolCall): PolicyVerdict {
  const target = stringField(call.arguments, "path") ?? (DEFAULT_TO_WORKSPACE.has(call.name) ? "." : undefined);
  let resolvedPath: string | undefined;
  let cwd: string | undefined;
  try {
    if (target !== undefined && SYSTEM_TOOLS.has(call.name)) resolvedPath = policyPath(ctx, target);
    if (target !== undefined && MEMORY_PATH_TOOLS.has(call.name))
      resolvedPath = realResolve(path.resolve(ctx.config.memoryDir, target));
    if (call.name === "run_command") cwd = policyPath(ctx, stringField(call.arguments, "cwd") ?? ".");
  } catch (error) {
    return { decision: "deny", reason: errorMessage(error) };
  }
  const args = { ...call.arguments, ...(resolvedPath === undefined ? {} : { resolvedPath }) };
  const plugin = ctx.plugins?.tool(call.name);
  const input: RuleInput = {
    tool: call.name,
    args,
    tainted: ctx.taint.value,
    ...(ctx.startedBy ? { startedBy: ctx.startedBy } : {}),
    ...(plugin ? { fallback: plugin.readOnly && !ctx.taint.value ? "allow" : "ask" } : {}),
    ...(cwd === undefined ? {} : { cwd }),
  };
  const decided = evaluatePolicy(ctx.policy, input);
  const ruled = ctx.db ? applyStandingRules(ctx.db, decided, input) : decided;
  const verdict = refuseProgressNote(ruled, input, ctx.startedBy);
  if (
    allowsUntrustedRead(
      ctx.config.webReadUntrusted,
      verdict,
      { tool: call.name, args },
      (url) => ctx.links?.has(url) ?? false,
    )
  ) {
    return { decision: "allow", reason: "reads a public address this run was given" };
  }
  if (call.name === "run_command" && verdict.decision === "allow" && resolveSandbox(ctx.config) === "none") {
    return { decision: "ask", reason: `${verdict.reason}; raised to ask because no command sandbox is available` };
  }
  if (call.name === "run_command" && verdict.decision === "allow" && startsGit(argText(call.arguments, "command"))) {
    const problem = untrustedGitDir(ctx.config, stringField(call.arguments, "cwd"));
    if (problem) return { decision: "ask", reason: `${verdict.reason}; raised to ask because ${problem}` };
  }
  return verdict;
}

export function countRule(ctx: DispatchContext, verdict: PolicyVerdict, tool: string): void {
  if (verdict.ruleId !== undefined) ctx.guard(() => noteRuleUse(ctx.db, verdict, { tool, sessionKey: ctx.sessionKey }));
}

/** Why a rule keeps a file or an address that a running call came upon from the agent. */
export type TargetCheck = (target: { path: string } | { url: string }) => string | undefined;

/** Checks what a search finds and where a page redirects. `approved` when the operator allowed this very call. */
export function targetCheck(
  ctx: Pick<DispatchContext, "db" | "config" | "policy" | "policyWorkspace">,
  tool: string,
  approved = false,
): TargetCheck {
  return (target) =>
    targetRefusal(
      ctx.db,
      ctx.policy,
      {
        tool,
        args: "path" in target ? { resolvedPath: policyPath(ctx, target.path) } : target,
      },
      approved,
    );
}
