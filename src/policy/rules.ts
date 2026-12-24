import path from "node:path";
import { nowIso, withTransaction, type Db } from "../core/db.js";
import { recordAudit } from "../ops/audit.js";
import { realResolve } from "../util/paths.js";
import { InputError } from "../util/errors.js";
import { stringField } from "../util/json.js";
import {
  DEFAULT_POLICY,
  evaluatePolicy,
  globMatch,
  hardlineViolation,
  hostMatch,
  hostOf,
  pathOf,
  type Decision,
  type Policy,
  type PolicyInput,
  type PolicyVerdict,
} from "./policy.js";

/**
 * Standing rules: what the operator allows, asks about or refuses from the control UI
 * or CLI, without editing policy.json. They are read from the database on every tool
 * call, so adding or removing one takes effect at once.
 *
 * - "never" and "ask first" rules only tighten: never beats ask first, which beats always
 *   allow, and both hold in every session.
 * - An "always allow" rule only answers a question the policy would otherwise put to the
 *   operator by default. It cannot lift a deny, an ask written in policy.json or a call only
 *   the operator may decide, does nothing in a session that has read untrusted content,
 *   and expires.
 */
export type StandingRule = {
  id: number;
  tool: string;
  /** For allow: the exact command. For ask and deny: text the command contains. */
  command: string | null;
  /** The folder an allowed command runs in. */
  cwd: string | null;
  path: string | null;
  host: string | null;
  decision: Decision;
  note: string;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  uses: number;
};

export type RuleDraft = {
  tool: string;
  decision: Decision;
  command?: string | undefined;
  cwd?: string | undefined;
  path?: string | undefined;
  host?: string | undefined;
  note?: string | undefined;
  /** Days until the rule ends. An allow rule always ends; the default is DEFAULT_ALLOW_DAYS. */
  days?: number | undefined;
};

const DEFAULT_ALLOW_DAYS = 90;
const MAX_DAYS = 365;
const MAX_RULES = 100;

/** The Claude Agent SDK's names for tools the native engine has too, so one rule covers both engines. */
const SAME_TOOL: Readonly<Record<string, string>> = {
  Bash: "run_command",
  Read: "read_file",
  NotebookRead: "read_file",
  LS: "list_dir",
  Glob: "search_files",
  Grep: "search_files",
  Write: "write_file",
  Edit: "edit_file",
  MultiEdit: "edit_file",
  NotebookEdit: "edit_file",
  WebFetch: "web_fetch",
  WebSearch: "web_search",
  Agent: "delegate",
  Task: "delegate",
  Skill: "read_skill",
  // Its only action is an external message, which is what the approval shows.
  request_approval: "send_external",
};

const COMMAND_TOOLS: ReadonlySet<string> = new Set(["run_command", "run_with_secret"]);
const FILE_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "outline_file",
  "list_dir",
  "search_files",
  "write_file",
  "edit_file",
]);
const HOST_TOOLS: ReadonlySet<string> = new Set([
  "web_fetch",
  "browser_navigate",
  "proxied_request",
  "browser_fill_secrets",
]);

/** Tools whose stored call can run after an approval, besides MCP, plugin and browser tools. */
const ASKABLE: ReadonlySet<string> = new Set([
  ...FILE_TOOLS,
  "run_command",
  "run_with_secret",
  "proxied_request",
  "web_fetch",
  "web_search",
  "read_email_attachment",
  "set_goal",
  "pause_routine",
  "spawn_task",
  "send_external",
  "save_routine",
]);

/** Never allowed ahead of time: each of these is a decision about one specific use. */
const NEVER_STANDING: ReadonlySet<string> = new Set([
  "send_external",
  "save_routine",
  "browser_handover",
  "proxied_request",
  "run_with_secret",
  "browser_fill_secrets",
]);

/** Tools a rule can name, for a form to suggest. */
export function ruleTools(): string[] {
  const named = Object.keys(DEFAULT_POLICY.defaults).filter(
    (tool) => !tool.includes("*") && !Object.hasOwn(SAME_TOOL, tool),
  );
  return [...new Set([...named, ...ASKABLE])].sort();
}

function canonicalTool(name: string): string {
  const bare = name.replace(/^sdk:/, "");
  return Object.hasOwn(SAME_TOOL, bare) ? (SAME_TOOL[bare] ?? bare) : bare;
}

/** Servers added in the control UI (mcp_<server>__<tool>) have an approval mode of their own. */
function isDashboardMcp(tool: string): boolean {
  return /^mcp_(?!_)/.test(tool);
}

export function listStandingRules(db: Db): StandingRule[] {
  return db.query<StandingRule, []>("SELECT * FROM standing_rules ORDER BY id DESC").all();
}

function activeRules(db: Db): StandingRule[] {
  return db
    .query<StandingRule, [string]>(
      "SELECT * FROM standing_rules WHERE expires_at IS NULL OR expires_at > ? ORDER BY id",
    )
    .all(nowIso());
}

export type RuleInput = PolicyInput & {
  /** The folder a command runs in, resolved. */
  cwd?: string | undefined;
};

function matches(rule: StandingRule, input: RuleInput): boolean {
  const tool = canonicalTool(input.tool);
  if (!globMatch(rule.tool, tool)) return false;
  if (rule.command !== null) {
    const command = COMMAND_TOOLS.has(tool) ? stringField(input.args, "command")?.trim() : undefined;
    if (command === undefined) return false;
    if (
      rule.decision === "allow" ? command !== rule.command : !command.toLowerCase().includes(rule.command.toLowerCase())
    )
      return false;
  }
  if (rule.cwd !== null && rule.cwd !== input.cwd) return false;
  if (rule.path !== null) {
    const target = FILE_TOOLS.has(tool) ? pathOf(input) : undefined;
    if (target === undefined || !globMatch(rule.path, target)) return false;
  }
  if (rule.host !== null) {
    const host = HOST_TOOLS.has(tool) ? hostOf(input) : undefined;
    if (host === undefined || !hostMatch(rule.host, host)) return false;
  }
  return true;
}

/** Apply the standing rules to what the policy decided about one call. */
export function applyStandingRules(db: Db, verdict: PolicyVerdict, input: RuleInput): PolicyVerdict {
  if (verdict.decision === "deny") return verdict;
  const rules = activeRules(db).filter((rule) => matches(rule, input));
  const found = (decision: Decision) => rules.find((rule) => rule.decision === decision);
  const deny = found("deny");
  if (deny) return { decision: "deny", reason: `your rule: never${noted(deny)}`, ruleId: deny.id, ...targeted(deny) };
  const ask = found("ask");
  // Not marked escalated: WEB_READ_UNTRUSTED must not answer a question the operator asked for.
  if (ask)
    return {
      decision: "ask",
      reason: `your rule: ask first${noted(ask)}`,
      fixed: true,
      ruleId: ask.id,
      ...targeted(ask),
    };
  const allow = found("allow");
  if (!allow || !canStand(verdict, input)) return verdict;
  return { decision: "allow", reason: `your rule: always allow${noted(allow)}`, ruleId: allow.id };
}

function targeted(rule: StandingRule): Pick<PolicyVerdict, "targeted"> {
  return rule.path !== null || rule.host !== null ? { targeted: true } : {};
}

/**
 * Why a rule keeps one more target from a call that already runs: a file a search found,
 * or a host a page redirects to. Only rules about paths and hosts count, since the rest
 * was decided with the call. One the operator approved gets past "ask", never past "deny".
 */
export function targetRefusal(db: Db, policy: Policy, input: PolicyInput, approved: boolean): string | undefined {
  const verdict = applyStandingRules(db, evaluatePolicy(policy, input), input);
  if (!verdict.targeted || verdict.decision === "allow" || (approved && verdict.decision === "ask")) return undefined;
  return verdict.reason;
}

/** The path patterns that a "never" or "ask first" rule sets for a tool, in the policy or standing. */
export function guardedPaths(db: Db, policy: Policy, tool: string): string[] {
  const name = canonicalTool(tool);
  return [
    ...policy.rules.filter((rule) => globMatch(rule.tool, tool)),
    ...activeRules(db).filter((rule) => globMatch(rule.tool, name)),
  ].flatMap((rule) => (rule.decision !== "allow" && rule.path ? [rule.path] : []));
}

/** Whether an always-allow rule may answer this call. */
function canStand(verdict: PolicyVerdict, input: RuleInput): boolean {
  const tool = canonicalTool(input.tool);
  return (
    verdict.decision === "ask" &&
    !verdict.fixed &&
    !verdict.escalated &&
    input.tainted !== true &&
    !NEVER_STANDING.has(tool) &&
    !isDashboardMcp(tool)
  );
}

function noted(rule: StandingRule): string {
  return rule.note ? ` (${rule.note})` : "";
}

/** Count a call a rule decided. What an always-allow rule let through also goes in the audit log. */
export function noteRuleUse(db: Db, verdict: PolicyVerdict, call: { tool: string; sessionKey: string }): void {
  const { ruleId } = verdict;
  if (ruleId === undefined) return;
  withTransaction(db, () => {
    const now = nowIso();
    const rule = db
      .query<StandingRule, [string, number]>(
        "UPDATE standing_rules SET uses = uses + 1, last_used_at = ? WHERE id = ? RETURNING *",
      )
      .get(now, ruleId);
    if (rule?.decision === "allow" && verdict.decision === "allow") {
      recordAudit(db, {
        actor: "agent",
        action: "rule.used",
        target: `rule ${rule.id}`,
        detail: `${describeRule(rule)} in ${call.sessionKey}`,
      });
    }
  });
}

/** A rule in words, such as "always allow run_command `npm test` in /srv/work". */
export function describeRule(rule: RuleText): string {
  const { command, cwd, path: target, host } = rule;
  const verb = rule.decision === "allow" ? "always allow" : rule.decision === "ask" ? "ask first for" : "never allow";
  return [
    verb,
    rule.tool === "*" ? "any tool" : rule.tool,
    command ? (rule.decision === "allow" ? `\`${command}\`` : `with "${command}" in the command`) : "",
    cwd ? `in ${cwd}` : "",
    target ? `on ${target}` : "",
    host ? `at ${host}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

type RuleText = { tool: string; decision: Decision } & {
  [K in "command" | "cwd" | "path" | "host"]?: string | null | undefined;
};

type Checked = Pick<StandingRule, "tool" | "decision" | "command" | "cwd" | "path" | "host" | "note" | "expires_at">;

/** What a rule matches on, trimmed. Null where the rule does not say. */
type RuleTerms = Pick<Checked, "tool" | "decision" | "command" | "path" | "host"> & { folder: string | null };

function assertTool({ tool, path: target, host }: RuleTerms): void {
  const glob = tool.includes("*");
  if (!/^[A-Za-z0-9_.*-]{1,200}$/.test(tool))
    throw new InputError("name one tool, such as run_command or mcp__github__*");
  if (tool === "*" && target === null && host === null) {
    throw new InputError("a rule for every tool needs a path or a host; to halt everything, stop the agent");
  }
  if (
    !glob &&
    !tool.includes("__") &&
    !tool.startsWith("plugin_") &&
    !ASKABLE.has(tool) &&
    !Object.hasOwn(DEFAULT_POLICY.defaults, tool)
  ) {
    throw new InputError(`unknown tool: ${tool}`);
  }
}

/** Each term only means something for some tools; elsewhere the rule would never match. */
function assertTerms({ tool, decision, command, folder, path: target, host }: RuleTerms, note: string | null): void {
  if ([command, folder, target, host, note].some((value) => value !== null && value.length > 2_000))
    throw new InputError("that is too long for a rule");
  if (command !== null && !COMMAND_TOOLS.has(tool))
    throw new InputError("command only applies to run_command and run_with_secret");
  if (target !== null && !FILE_TOOLS.has(tool) && tool !== "*") throw new InputError("path only applies to file tools");
  if (host !== null && !HOST_TOOLS.has(tool) && tool !== "*")
    throw new InputError("host only applies to web_fetch, browser_navigate, proxied_request and browser_fill_secrets");
  if (folder !== null && (decision !== "allow" || tool !== "run_command"))
    throw new InputError("a folder only applies to a command you always allow");
  if (host !== null && !/^[a-z0-9.*:[\]-]+$/.test(host))
    throw new InputError("host must be a name such as example.com or *.example.com");
}

function assertAskable(tool: string): void {
  const glob = tool.includes("*");
  if (
    !(glob
      ? tool === "*" || /^(mcp|plugin_|browser_)/.test(tool)
      : ASKABLE.has(tool) || /^(mcp_|plugin_|browser_)/.test(tool))
  ) {
    throw new InputError(`${tool} cannot wait for approval; choose never instead`);
  }
}

function assertAllowable({ tool, command }: RuleTerms): void {
  if (tool.includes("*")) throw new InputError("an always-allow rule names one tool, without *");
  if (NEVER_STANDING.has(tool)) throw new InputError(`${tool} needs your decision every time`);
  if (isDashboardMcp(tool))
    throw new InputError("set the approval mode of this server on the MCP servers page instead");
  if (tool === "run_command" && command === null) throw new InputError("give the exact command to allow");
  const hard = command === null ? undefined : hardlineViolation(command);
  if (hard) throw new InputError(`this command is always refused: ${hard}`);
}

/** Check a rule and put it in the form it is matched in. Throws InputError on one that could not work as written. */
function checkRule(draft: RuleDraft, workspaceDir: string): Checked {
  const { decision } = draft;
  const text = (value: string | undefined) => value?.trim() || null;
  const tool = canonicalTool(draft.tool.trim());
  const command = text(draft.command);
  const folder = text(draft.cwd);
  const target = text(draft.path);
  const host = text(draft.host)?.toLowerCase() ?? null;
  const terms: RuleTerms = { tool, decision, command, folder, path: target, host };
  assertTool(terms);
  assertTerms(terms, text(draft.note));
  if (decision === "ask") assertAskable(tool);
  if (decision === "allow") assertAllowable(terms);
  const { days } = draft;
  if (days !== undefined && (!Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS)) {
    throw new InputError(`a rule can last from 1 to ${MAX_DAYS} days`);
  }
  const lasts = days ?? (decision === "allow" ? DEFAULT_ALLOW_DAYS : undefined);
  return {
    tool,
    decision,
    command,
    host,
    note: draft.note?.trim().slice(0, 300) ?? "",
    cwd: tool === "run_command" && decision === "allow" ? commandFolder(workspaceDir, folder ?? undefined) : null,
    // File tools are matched on their real absolute path.
    path:
      target === null || target.startsWith("**") || target.startsWith("/")
        ? target
        : path.join(realResolve(workspaceDir), target),
    expires_at: lasts === undefined ? null : new Date(Date.now() + lasts * 86_400_000).toISOString(),
  };
}

/** The real folder a command runs in: `cwd` from the workspace, links followed. */
export function commandFolder(workspaceDir: string, cwd: string | undefined): string {
  return realResolve(path.resolve(workspaceDir, cwd ?? "."));
}

/** Save a rule. One that matches the same calls the same way is replaced, which renews its end date. */
export function addStandingRule(db: Db, draft: RuleDraft, opts: { workspaceDir: string; actor: string }): StandingRule {
  const rule = checkRule(draft, opts.workspaceDir);
  return withTransaction(db, () => {
    db.query(
      `DELETE FROM standing_rules WHERE (expires_at IS NOT NULL AND expires_at <= ?)
         OR (tool = ? AND decision = ? AND command IS ? AND cwd IS ? AND path IS ? AND host IS ?)`,
    ).run(nowIso(), rule.tool, rule.decision, rule.command, rule.cwd, rule.path, rule.host);
    const count = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM standing_rules").get()?.n ?? 0;
    if (count >= MAX_RULES) throw new InputError(`there are already ${MAX_RULES} rules; remove one first`, 409);
    const saved = db
      .query<StandingRule, (string | null)[]>(
        `INSERT INTO standing_rules (tool, command, cwd, path, host, decision, note, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        rule.tool,
        rule.command,
        rule.cwd,
        rule.path,
        rule.host,
        rule.decision,
        rule.note,
        opts.actor.slice(0, 200),
        nowIso(),
        rule.expires_at,
      );
    if (!saved) throw new Error("the rule was not saved");
    recordAudit(db, { actor: opts.actor, action: "rule.add", target: `rule ${saved.id}`, detail: describeRule(saved) });
    return saved;
  });
}

export function removeStandingRule(db: Db, id: number, actor: string): StandingRule {
  return withTransaction(db, () => {
    const rule = db.query<StandingRule, [number]>("DELETE FROM standing_rules WHERE id = ? RETURNING *").get(id);
    if (!rule) throw new InputError("unknown rule", 404);
    recordAudit(db, { actor, action: "rule.remove", target: `rule ${id}`, detail: describeRule(rule) });
    return rule;
  });
}

/**
 * The always-allow rule that would have answered a waiting call, or undefined when none
 * could: the session has read untrusted content, something other than the default asks,
 * or the tool needs a decision every time. Only commands and MCP or plugin tools are
 * offered. Computed from the stored call, never from what a client sends.
 */
export function standingRuleFor(
  db: Db,
  policy: Policy,
  workspaceDir: string,
  call: {
    toolName: string;
    args: Record<string, unknown>;
    tainted: boolean;
  },
): RuleDraft | undefined {
  const name = call.toolName.replace(/^sdk:/, "");
  const isCommand = canonicalTool(name) === "run_command";
  const isPlugin = name.startsWith("plugin_");
  if (!isCommand && !isPlugin && !name.startsWith("mcp__")) return undefined;
  let cwd: string | undefined;
  try {
    cwd = isCommand ? commandFolder(workspaceDir, stringField(call.args, "cwd")) : undefined;
  } catch {
    return undefined; // the folder is now a loop of links
  }
  const input: RuleInput = {
    tool: name,
    args: call.args,
    tainted: call.tainted,
    cwd,
    ...(isPlugin ? { fallback: "ask" as const } : {}),
  };
  const decided = evaluatePolicy(policy, input);
  // It waits, so the default rule for read-only commands did not hold for what this one reads.
  const asked: PolicyVerdict = decided.readableOnly ? { decision: "ask", reason: decided.reason } : decided;
  const verdict = applyStandingRules(db, asked, input);
  if (!canStand(verdict, input)) return undefined;
  const command = isCommand ? stringField(call.args, "command")?.trim() : undefined;
  if (isCommand && !command) return undefined;
  return { tool: name, decision: "allow", ...(command === undefined ? {} : { command, cwd }) };
}
