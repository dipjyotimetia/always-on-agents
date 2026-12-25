import { statSync } from "node:fs";
import path from "node:path";
import type {
  CanUseTool,
  HookCallback,
  HookJSONOutput,
  PermissionResult,
  PreToolUseHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { askOperator } from "../../permissions/ask.js";
import { getDeferredCall, markDeferredExecuted, markDeferredFailed } from "../../permissions/defer.js";
import {
  allowsUntrustedRead,
  evaluatePolicy,
  globMatch,
  onlyReads,
  refuseProgressNote,
  type Policy,
  type PolicyVerdict,
  type RunStarter,
} from "../../policy/policy.js";
import { applyStandingRules, commandFolder, guardedPaths, noteRuleUse, targetRefusal } from "../../policy/rules.js";
import { routineRequestProblem } from "../../timers/routine-request.js";
import { BROWSER_TOOLS, browserTarget, type BrowserManager, type BrowserTarget } from "../../tools/browser.js";
import { checkpointNote } from "../../tools/checkpoint.js";
import { resolveForRead, resolveForSearch, resolveForWrite } from "../../tools/fs.js";
import { startsGit, untrustedGitDir } from "../../tools/git-safety.js";
import { holdToReadable } from "../../tools/read-command.js";
import { commandsReachNetwork, resolveSandbox, workspaceCwd } from "../../tools/sandbox.js";
import { changedSince, seenFiles, splitSeen } from "../../tools/seen-files.js";
import { assertPublicUrl } from "../../tools/web.js";
import { errorMessage } from "../../util/errors.js";
import { parseJson, recordOrEmpty, stringField } from "../../util/json.js";
import { realResolve } from "../../util/paths.js";
import { approvalSummary } from "../approval-summary.js";
import { ALWAYS_DEFERS, CORE_TOOLS, MEMORY_PATH_TOOLS, PARENT_ONLY } from "../tool-sets.js";
import type { SeenLinks } from "../seen-links.js";
import { argText } from "../catalog/define.js";
import type { SavedOutput } from "./saved-output.js";
import { markRead } from "../../memory/store.js";
import type { SdkToolLog } from "./tool-log.js";
import { listsTool, MCP_RESOURCE_TOOLS, READ_TOOLS, sdkToolName, WRITE_TOOLS } from "./tool-names.js";

/*
 * Every call the SDK wants to make passes here twice: the PreToolUse hook sees all of them and
 * applies the policy, and the permission gate defers those the policy asks about.
 */

/**
 * Why the agent that makes a call may not use a tool. The SDK holds its subagents to their own lists, but
 * one without a list is offered everything, so what no subagent may have is refused here. The agent a run
 * works as keeps the core tools whatever its list says, as in the native engine.
 */
function notForAgent(
  patterns: readonly string[] | undefined,
  name: string,
  subagent: boolean,
): PolicyVerdict | undefined {
  if (subagent) {
    return PARENT_ONLY.has(name)
      ? {
          decision: "deny",
          reason: `subagents cannot use ${name}; put what is needed in your report to the parent agent`,
        }
      : undefined;
  }
  // ToolSearch only loads the definitions of tools that are checked here when they are called.
  if (!patterns || CORE_TOOLS.has(name) || name === "ToolSearch" || listsTool(patterns, name)) return undefined;
  return { decision: "deny", reason: `tool ${name} is not available to this agent` };
}

/**
 * The parts of a call that decide what it does. The SDK may add or reorder
 * cosmetic fields (description, timeout) between the deferred call and the
 * approved retry, so those are left out of the key. A command's folder is part
 * of it (`cwd`, added by the caller): the same words do something else elsewhere.
 */
export function grantKey(toolName: string, input: Record<string, unknown>): string {
  const pick = (...keys: string[]) => Object.fromEntries(keys.map((key) => [key, input[key] ?? null]));
  let essential: Record<string, unknown>;
  if (toolName === "Bash") essential = pick("command", "cwd");
  else if (toolName === "Write") essential = pick("file_path", "content");
  else if (toolName === "Edit") essential = pick("file_path", "old_string", "new_string", "replace_all");
  else {
    essential = Object.fromEntries(
      Object.keys(input)
        .filter((key) => key !== "description" && key !== "timeout")
        .sort()
        .map((key) => [key, input[key]]),
    );
  }
  return JSON.stringify({ tool: toolName, input: essential });
}

/** Why an approved call may not be made: its files are not what they were when the operator was asked. */
function filesChanged({ db, config }: { db: Db; config: Config }, id: string, name: string): string | undefined {
  const { args, seen } = splitSeen(name, recordOrEmpty(parseJson(getDeferredCall(db, id)?.arguments_json ?? "{}")));
  return changedSince(config, name, args, seen);
}

/** The folder an operator approved this command in, when a grant for it is waiting. */
function approvedFolder(grants: ReadonlyMap<string, string>, input: Record<string, unknown>): string | undefined {
  const command = stringField(input, "command");
  for (const key of grants.keys()) {
    const { tool: toolName, input: granted } = recordOrEmpty(parseJson(key));
    const args = recordOrEmpty(granted);
    if (toolName === "Bash" && stringField(args, "command") === command) return stringField(args, "cwd");
  }
  return undefined;
}

/** A `cd` that isWorkspaceCd recognises. */
export function cdCommand(folder: string): string {
  return folder.includes("'") ? `cd "${folder}"` : `cd '${folder}'`;
}

/**
 * Whether a command only moves the shell to another workspace folder. That runs
 * nothing, and every later call is checked in the folder it is made from.
 */
function isWorkspaceCd(config: Config, command: string, cwd: string | undefined): boolean {
  const match = /^cd (?:([\w@%+=:,./-]+)|'([^'\n\r]+)'|"([^"$`\\!\n\r]+)")$/.exec(command.trim());
  const target = match?.[1] ?? match?.[2] ?? match?.[3];
  // `cd -` and options mean something other than the folder they spell.
  if (target === undefined || target.startsWith("-")) return false;
  try {
    workspaceCwd(config, path.resolve(cwd ?? config.workspaceDir, target));
    return true;
  } catch {
    return false;
  }
}

/** Tools that walk a folder instead of reading one file. */
const SEARCH_TOOLS = new Set(["Glob", "Grep"]);

/** The folder a Glob pattern starts from. Throws on a pattern that can leave it. */
function globBase(from: string, pattern: string): string {
  const fixed = pattern.split(/[*?[{]/)[0] ?? "";
  if (/(^|[/{,])\.\.([/},]|$)/.test(pattern) || /^~|[{,]\s*[/~]/.test(pattern)) {
    throw new Error("use a plain pattern below one folder, and name the folder in path");
  }
  return path.resolve(from, fixed.slice(0, fixed.lastIndexOf("/") + 1));
}

/**
 * The absolute path a call names. The SDK resolves a relative path from the shell's folder, not
 * the workspace. For Grep and Glob it also trims the path and reads `~` as its own home, which
 * is in DATA_DIR, after the hook has seen the path as the model wrote it.
 */
function namedPath(config: Config, name: string, target: string, cwd: string | undefined): string {
  const text = SEARCH_TOOLS.has(name) ? target.trim() : target;
  if (/^~(\/|$)/.test(text)) throw new Error("give the folder's full path instead of ~");
  return path.resolve(cwd ?? config.workspaceDir, text);
}

/**
 * Why a content search may not read a folder: a path rule keeps a file in it from the agent.
 * The SDK runs the search itself, so unlike search_files its matches cannot be left out.
 */
async function refusedSearch(
  opts: { config: Config; policy: Policy; db?: Db },
  name: string,
  input: Record<string, unknown>,
  cwd: string,
  approved: boolean,
): Promise<string | undefined> {
  const { db, policy, config } = opts;
  if (name !== "Grep" || !db) return undefined;
  const guarded = guardedPaths(db, policy, name);
  if (guarded.length === 0) return undefined;
  const dir = realResolve(namedPath(config, name, stringField(input, "path") ?? ".", cwd));
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  for await (const file of new Bun.Glob("**").scan({ cwd: dir, dot: true, absolute: true })) {
    if (!guarded.some((pattern) => globMatch(pattern, file))) continue;
    const why = targetRefusal(db, policy, { tool: name, args: { resolvedPath: file } }, approved);
    if (why !== undefined)
      return `a file in this folder is kept from this search (${why}); search a file or a folder without it`;
  }
  return undefined;
}

/** WebFetch runs inside the SDK, so the address rules of web_fetch are applied before it starts. */
async function refusedUrl(config: Config, name: string, input: Record<string, unknown>): Promise<string | undefined> {
  if (name !== "WebFetch") return undefined;
  try {
    await assertPublicUrl(new URL(argText(input, "url")), config.webFetchAllowPrivate);
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

const namedFile = (input: Record<string, unknown>): string | undefined =>
  stringField(input, "file_path") ?? stringField(input, "notebook_path") ?? stringField(input, "path");

/** The real path of a call that reads a file the SDK saved for this conversation. */
function savedFile(
  opts: { config: Config; saved?: SavedOutput },
  name: string,
  input: Record<string, unknown>,
  cwd?: string,
): string | undefined {
  const named = name === "Read" || name === "Grep" ? namedFile(input) : undefined;
  if (named === undefined || !opts.saved) return undefined;
  try {
    return opts.saved.find(namedPath(opts.config, name, named, cwd));
  } catch {
    return undefined;
  }
}

/** The real path a file tool is about to touch, if it names one. Throws when it may not touch it. */
function resolveTarget(config: Config, name: string, input: Record<string, unknown>, cwd?: string): string | undefined {
  const named = namedFile(input);
  const target = named === undefined ? undefined : namedPath(config, name, named, cwd);
  if (MEMORY_PATH_TOOLS.has(name)) {
    return named === undefined ? undefined : realResolve(path.resolve(config.memoryDir, named));
  }
  if (WRITE_TOOLS.has(name)) {
    if (!target) throw new Error("missing file path");
    return resolveForWrite(config, target);
  }
  if (SEARCH_TOOLS.has(name)) {
    const folder = resolveForSearch(config, target ?? cwd ?? ".");
    if (name === "Glob") resolveForSearch(config, globBase(folder, argText(input, "pattern")));
    return folder;
  }
  return READ_TOOLS.has(name) && target ? resolveForRead(config, target) : undefined;
}

/** What the policy decided for a Bash call, adjusted for the folder it runs in and the sandbox there is. */
function shellVerdict(config: Config, verdict: PolicyVerdict, command: string, cwd?: string): PolicyVerdict {
  if (verdict.decision === "deny") return verdict;
  if (!verdict.fixed && isWorkspaceCd(config, command, cwd)) {
    return { decision: "allow", reason: "only changes to a workspace folder" };
  }
  if (verdict.decision !== "allow") return verdict;
  const problem =
    resolveSandbox(config) === "none"
      ? "no sandbox is available"
      : startsGit(command)
        ? untrustedGitDir(config, cwd)
        : undefined;
  return problem ? { decision: "ask", reason: `${verdict.reason}; raised to ask because ${problem}` } : verdict;
}

/** Path rules and the operator policy for one SDK tool call. Shared by the hook and canUseTool. */
function precheck(
  opts: {
    config: Config;
    policy: Policy;
    taint: { value: boolean };
    startedBy?: RunStarter;
    links?: SeenLinks;
    db?: Db;
    saved?: SavedOutput;
  },
  name: string,
  input: Record<string, unknown>,
  cwd?: string,
): PolicyVerdict {
  let resolvedPath: string | undefined;
  try {
    resolvedPath = savedFile(opts, name, input, cwd) ?? resolveTarget(opts.config, name, input, cwd);
  } catch (error) {
    return { decision: "deny", reason: errorMessage(error) };
  }
  // Path rules match the real target, so a symlink or a relative path cannot dodge them.
  const args = resolvedPath === undefined ? input : { ...input, resolvedPath };
  const call = {
    tool: name,
    args,
    tainted: opts.taint.value,
    ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
    ...(name === "Bash" && cwd !== undefined ? { cwd: commandFolder(opts.config.workspaceDir, cwd) } : {}),
  };
  // Raised before the standing rules are applied, so that one of those can still allow this exact command.
  const decided = holdToReadable(opts, evaluatePolicy(opts.policy, call), input, cwd);
  const ruled = opts.db ? applyStandingRules(opts.db, decided, call) : decided;
  const verdict = refuseProgressNote(ruled, call, opts.startedBy);
  if (ALWAYS_DEFERS.has(name) && verdict.decision === "ask") return { ...verdict, decision: "allow" };
  if (
    allowsUntrustedRead(
      opts.config.webReadUntrusted,
      verdict,
      { tool: name, args: input },
      (url) => opts.links?.has(url) ?? false,
    )
  ) {
    return { decision: "allow", reason: "reads a public address this run was given" };
  }
  return name === "Bash" ? shellVerdict(opts.config, verdict, argText(input, "command"), cwd) : verdict;
}

/** Tools whose output is untrusted content. */
export function readsUntrusted(name: string, config: Config): boolean {
  // Same rule as run_command: networked sandboxed commands read untrusted content.
  if (name === "Bash") return commandsReachNetwork(config);
  return (
    name.startsWith("mcp__") ||
    name === "WebFetch" ||
    name === "WebSearch" ||
    MCP_RESOURCE_TOOLS.has(name) ||
    name === "read_email_attachment" ||
    (BROWSER_TOOLS.has(name) && name !== "browser_screenshot" && name !== "browser_close")
  );
}

/** Save the workspace before a call that may change files in it. Returns what it could not save, if anything. */
async function saveBefore(config: Config, name: string, input: Record<string, unknown>): Promise<string> {
  const command = name === "Bash" ? argText(input, "command") : undefined;
  if (command === undefined ? !WRITE_TOOLS.has(name) : onlyReads(command)) return "";
  const label = `before ${name} ${command?.slice(0, 120) ?? argText(input, "file_path")}`;
  const note = await checkpointNote(config, label);
  return /^\(checkpoint \w+\)$/.test(note) ? "" : note;
}

/**
 * PreToolUse hook. The SDK skips canUseTool for calls it already allows (read
 * tools, sandboxed commands), so the policy is applied here first: deny blocks
 * the call and ask forces it through canUseTool, which defers it.
 */
export function createPolicyHook(opts: {
  config: Config;
  policy: Policy;
  taint: { value: boolean };
  startedBy?: RunStarter;
  links?: SeenLinks;
  /** Where the standing rules are; without it only the policy decides. */
  db?: Db;
  sessionKey?: string;
  guard?: <T>(work: () => T) => T;
  /** The `tools:` list of the agent this run works as. The SDK applies its subagents' own lists. */
  agentTools?: readonly string[] | undefined;
  /** Filled with the real folder each call was made in, by tool-use id; the permission gate reads it. */
  folders?: Map<string, string>;
  /** Filled with whether the session was untrusted when each call was made, for the gate as well. */
  taints?: Map<string, boolean>;
  /** The files the SDK saved for this conversation; the hook learns which one it is. */
  saved?: SavedOutput;
  calls?: SdkToolLog;
  /** Asks the plugins; the answer is why the call must not run. */
  askPlugins?: (call: { id: string; name: string; args: Record<string, unknown> }) => Promise<string | undefined>;
}): HookCallback {
  const check = async (input: PreToolUseHookInput): Promise<HookJSONOutput> => {
    const args = recordOrEmpty(input.tool_input);
    const name = sdkToolName(input.tool_name, input.mcp_server);
    opts.saved?.follow(opts.config, input.transcript_path);
    opts.calls?.open(input.tool_use_id, {
      tool: name,
      args,
      agent: input.agent_type,
      tainted: opts.taint.value,
      savedOutput: savedFile(opts, name, args, input.cwd) !== undefined,
    });
    // Bash keeps its folder between calls, so checks use the session's current one.
    const barred = notForAgent(opts.agentTools, name, input.agent_id !== undefined);
    const objection = barred ? undefined : await opts.askPlugins?.({ id: input.tool_use_id, name, args });
    const checked: PolicyVerdict =
      objection === undefined
        ? (barred ?? precheck(opts, name, args, input.cwd))
        : { decision: "deny", reason: objection };
    const refused =
      checked.decision === "deny"
        ? undefined
        : ((await refusedUrl(opts.config, name, args)) ??
          (await refusedSearch(opts, name, args, input.cwd, checked.decision === "ask")));
    const verdict: PolicyVerdict = refused === undefined ? checked : { decision: "deny", reason: refused };
    opts.folders?.set(input.tool_use_id, commandFolder(opts.config.workspaceDir, input.cwd));
    opts.taints?.set(input.tool_use_id, opts.taint.value);
    const { db } = opts;
    // Counted here, not in the gate: the SDK skips the gate for calls it allows itself.
    if (db && opts.guard && verdict.ruleId !== undefined) {
      opts.guard(() => noteRuleUse(db, verdict, { tool: name, sessionKey: opts.sessionKey ?? "" }));
    }
    if (verdict.decision === "allow") {
      // Here and not in the gate, which the SDK may skip for a sandboxed command.
      const unsaved = name === "Bash" ? await saveBefore(opts.config, name, args) : "";
      if (readsUntrusted(name, opts.config)) opts.taint.value = true;
      return unsaved ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: unsaved } } : {};
    }
    if (verdict.decision === "deny") opts.calls?.end(input.tool_use_id, "denied", verdict.reason);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: verdict.decision,
        permissionDecisionReason:
          verdict.decision === "deny" && objection === undefined
            ? `denied by policy: ${verdict.reason}`
            : verdict.reason,
      },
    };
  };
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    try {
      return await check(input);
    } catch (error) {
      // The SDK goes on with the call when a hook throws, so a check that fails must refuse it.
      const reason = `the call could not be checked: ${errorMessage(error)}`;
      opts.calls?.end(input.tool_use_id, "denied", reason);
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      };
    }
  };
}

/** Map one SDK permission request onto the operator policy and the deferred-call store. */
export function createPermissionGate(opts: {
  db: Db;
  config: Config;
  policy: Policy;
  inboxId: string;
  sessionKey: string;
  taint: { value: boolean };
  startedBy?: RunStarter;
  links?: SeenLinks;
  browser?: BrowserManager;
  guard: <T>(work: () => T) => T;
  grants: Map<string, string>;
  /** The versions of memory files this run has seen (see ToolContext). */
  memoryRead?: Map<string, string>;
  onDeferred: (id: string) => void;
  agentTools?: readonly string[] | undefined;
  folders?: Map<string, string>;
  taints?: Map<string, boolean>;
  /** The files the SDK saved for this conversation; the hook learns which one it is. */
  saved?: SavedOutput;
  calls?: SdkToolLog;
}): CanUseTool {
  return async (toolName, input, options): Promise<PermissionResult> => {
    const refuse = (message: string, reason = message): PermissionResult => {
      opts.calls?.end(options.toolUseID, "denied", reason);
      return { behavior: "deny", message };
    };
    const name = sdkToolName(toolName, options.mcpServer);
    // The gate does not learn the session's folder, so the hook leaves it here.
    const folder = opts.folders?.get(options.toolUseID);
    opts.folders?.delete(options.toolUseID);
    // The hook marks the session for what this call is about to read. The call itself was
    // written before that, so it is judged by the mark it was made under.
    const taint = { value: opts.taints?.get(options.toolUseID) ?? opts.taint.value };
    opts.taints?.delete(options.toolUseID);
    const barred = notForAgent(opts.agentTools, name, options.agentID !== undefined);
    const checked = barred ?? precheck({ ...opts, taint }, name, input, folder);
    // Deny (path rules, hardline, policy) wins even over an operator grant.
    if (checked.decision === "deny") return refuse(`denied: ${checked.reason}`, checked.reason);

    // The operator decides on a command and the folder it runs in; the model's call does not name the folder.
    const placed = name === "Bash" && folder !== undefined ? { ...input, cwd: folder } : input;
    const key = grantKey(name, placed);
    const granted = opts.grants.get(key);
    if (granted) {
      opts.grants.delete(key);
      const changed = filesChanged(opts, granted, name);
      if (changed) {
        opts.guard(() => markDeferredFailed(opts.db, granted, changed));
        return refuse(changed);
      }
      opts.calls?.approved(options.toolUseID);
      opts.guard(() => markDeferredExecuted(opts.db, granted, { executedBy: "claude-agent-sdk" }));
      // The operator saw what it says and approved replacing the note, which this run need not have read.
      if (name === "write_memory" && opts.memoryRead && typeof input["path"] === "string")
        markRead(opts.memoryRead, opts.config.memoryDir, input["path"]);
      await saveBefore(opts.config, name, input);
      if (readsUntrusted(name, opts.config)) opts.taint.value = true;
      return { behavior: "allow" };
    }

    const verdict = checked;
    if (verdict.decision === "ask") {
      const approvedIn = name === "Bash" ? approvedFolder(opts.grants, input) : undefined;
      if (approvedIn !== undefined) {
        return refuse(
          `This command was approved in ${approvedIn}, not in ${folder ?? "this folder"}. ` +
            `Run ${cdCommand(approvedIn)} by itself first, then make the approved call again.`,
          "approved in another folder",
        );
      }
      const problem = name === "save_routine" ? routineRequestProblem(opts.config, input) : undefined;
      if (problem) return refuse(problem);
      let target: BrowserTarget | undefined;
      try {
        target = opts.browser && (await browserTarget(opts.browser, opts.sessionKey, name, input));
      } catch (error) {
        return refuse(errorMessage(error));
      }
      const { args: own } = splitSeen(name, target ? { ...input, ...target } : placed);
      const seen = seenFiles(opts.config, name, own);
      const shown = seen ? { ...own, seen } : own;
      const summary = approvalSummary(opts.db, name === "Bash" ? "run_command" : name, shown, opts.taint.value);
      const deferredId = opts.guard(() =>
        askOperator(
          opts.db,
          { inboxId: opts.inboxId, sessionKey: opts.sessionKey, toolName: `sdk:${name}`, args: shown },
          (id) => `Approval required for ${name} (${id}): ${verdict.reason}\n${summary}`,
          { toolName: name, arguments: shown },
        ),
      );
      opts.onDeferred(deferredId);
      opts.calls?.end(options.toolUseID, "waiting", verdict.reason);
      return {
        behavior: "deny",
        message: `Deferred for operator approval (${deferredId}). Stop now; you will be resumed with the decision.`,
        interrupt: true,
      };
    }
    // The hook has saved it before a command.
    if (name !== "Bash") await saveBefore(opts.config, name, input);
    if (readsUntrusted(name, opts.config)) opts.taint.value = true;
    return { behavior: "allow" };
  };
}
