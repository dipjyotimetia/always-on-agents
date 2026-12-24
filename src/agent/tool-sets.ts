import type { Config } from "../core/config.js";
import { globMatch } from "../policy/policy.js";
import { BROWSER_TOOLS } from "../tools/browser.js";
import { searchConfigured } from "../tools/search.js";
import type { AgentDefinition } from "./custom-agents.js";
import { TOOL_DEFS } from "./tool-registry.js";
import type { ToolDef } from "./types.js";

/*
 * Which tools exist in which group, and which of them a run or a subagent is offered.
 */

/** Tools that reach outside the runtime and run outside the database guard. */
const SYSTEM_TOOL_NAMES = [
  "read_file",
  "outline_file",
  "list_dir",
  "search_files",
  "write_file",
  "edit_file",
  "run_command",
  "web_fetch",
  "web_search",
] as const;

export type SystemToolName = (typeof SYSTEM_TOOL_NAMES)[number];

export const SYSTEM_TOOLS: ReadonlySet<string> = new Set(SYSTEM_TOOL_NAMES);

export function isSystemTool(name: string): name is SystemToolName {
  return SYSTEM_TOOLS.has(name);
}

/** Defers by design, so an "ask" from the policy is already answered. Only a deny changes anything. */
export const ALWAYS_DEFERS: ReadonlySet<string> = new Set(["request_approval"]);

/** A background task reports to its parent session; it does not message the operator itself. */
export const NOT_IN_TASKS: ReadonlySet<string> = new Set(["notify_user", "offer_help"]);

/** Tools that use a secret; the secret broker checks and runs them. */
export const SECRET_TOOLS = new Set(["proxied_request", "run_with_secret"]);

/** Results that hold pages and links from outside, none of it written by the model. */
export const WEB_RESULT_TOOLS: ReadonlySet<string> = new Set([
  "web_fetch",
  "web_search",
  "browser_fill_secrets",
  ...BROWSER_TOOLS,
]);

/** Tools a subagent never gets: it reports to its parent instead of acting on the user's behalf. */
export const PARENT_ONLY = new Set([
  "notify_user",
  "request_approval",
  "proxied_request",
  "set_followup",
  "record_silence",
  "mark_progress_complete",
  "write_memory",
  "spawn_task",
  "list_tasks",
  "cancel_task",
  "propose_skill",
  "run_with_secret",
  "list_secrets",
  "browser_fill_secrets",
  "browser_handover",
  "set_goal",
  "list_goals",
  "save_routine",
  "pause_routine",
  "list_routines",
  "offer_help",
  "resolve_offer",
  "buffer_note",
  "drop_buffer_notes",
]);

/** Core tools every main run keeps, even when a custom agent narrows its tool list. */
export const CORE_TOOLS = new Set([
  "read_memory",
  "write_memory",
  "set_followup",
  "notify_user",
  "request_approval",
  "record_silence",
  "mark_progress_complete",
  "search_sessions",
  "search_memory",
  "read_skill",
  "wallet_balance",
  "set_goal",
  "list_goals",
  "save_routine",
  "pause_routine",
  "list_routines",
  "offer_help",
  "resolve_offer",
  "buffer_note",
  "drop_buffer_notes",
]);

/** Tools whose path is inside the memory folder. Path rules match the full path, as for files. */
export const MEMORY_PATH_TOOLS: ReadonlySet<string> = new Set([
  "read_memory",
  "write_memory",
  "mark_progress_complete",
]);

/** The tools a subagent may use: its definition's list, minus parent-only tools. */
export function subagentToolDefs(
  ctx: { config: Config; depth: number; browser?: object | undefined; readAttachment?: object | undefined },
  def: AgentDefinition,
  mcpTools: ToolDef[],
): ToolDef[] {
  const canDelegate = ctx.depth + 1 < ctx.config.subagentMaxDepth;
  return [...TOOL_DEFS, ...mcpTools].filter((tool) => {
    if (PARENT_ONLY.has(tool.name)) return false;
    if (BROWSER_TOOLS.has(tool.name) && !ctx.browser) return false;
    if (tool.name === "web_search" && !searchConfigured(ctx.config)) return false;
    if (tool.name === "read_email_attachment" && !ctx.readAttachment) return false;
    if (tool.name === "delegate" && !canDelegate) return false;
    if (!def.tools) return true;
    return def.tools.some((pattern) => globMatch(pattern, tool.name));
  });
}

/** The tools a main run with a custom agent may use. */
export function agentToolDefs(
  def: AgentDefinition | undefined,
  mcpTools: ToolDef[],
  opts: { browser?: boolean; secrets?: boolean; search?: boolean; email?: boolean } = {},
): ToolDef[] {
  const all = [...TOOL_DEFS, ...mcpTools].filter(
    (tool) =>
      (opts.browser || !BROWSER_TOOLS.has(tool.name)) &&
      (opts.search || tool.name !== "web_search") &&
      (opts.email || tool.name !== "read_email_attachment") &&
      ((opts.browser && opts.secrets) || tool.name !== "browser_fill_secrets") &&
      (opts.secrets || (tool.name !== "list_secrets" && !SECRET_TOOLS.has(tool.name))),
  );
  const patterns = def?.tools;
  if (!patterns) return all;
  return all.filter((tool) => CORE_TOOLS.has(tool.name) || patterns.some((pattern) => globMatch(pattern, tool.name)));
}
