import type { WebReadMode } from "../core/config.js";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { parseJsonFile, problemsOf } from "../util/json.js";

/**
 * Operator-owned tool policy. Every tool call is checked here before it runs:
 * allow runs it, ask turns it into a deferred call that waits for approval,
 * deny refuses it. The file lives in DATA_DIR, which tools can never read or write.
 */
export type Decision = "allow" | "ask" | "deny";

const decisionSchema = z.enum(["allow", "ask", "deny"]);

export type PolicyRule = {
  /** Tool name, or a glob such as "mcp__github__*". */
  tool: string;
  /** Regex tested against the command for run_command (and Bash in the SDK engine). */
  command?: string | undefined;
  /** Glob tested against the resolved path for file tools. */
  path?: string | undefined;
  /** Hostname glob for web_fetch and proxied requests. */
  host?: string | undefined;
  decision: Decision;
  /** Optional note shown in approval requests and logs. */
  reason?: string | undefined;
  /** Only in DEFAULT_POLICY: allows a command only while it reads what the file tools may (src/tools/read-command.ts). */
  readableOnly?: true;
};

/** Tools whose path the policy may see as the model wrote it; every other path is resolved first. */
const OWN_PATHS = /^(mcp__|plugin_)/;

/**
 * policy.json. Strict, and a condition that can never match is refused: a rule that
 * is dropped, or loses its condition, may allow what the operator meant to deny.
 */
const policyRuleSchema = z
  .strictObject({
    tool: z.string().min(1),
    command: z.string().min(1).refine(isRegex, "is not a valid regular expression").optional(),
    path: z.string().min(1).optional(),
    host: z
      .string()
      .min(1)
      .refine(
        (host) => !/\/|[^:]:\d+$/.test(host),
        "must be a host name such as *.example.com, without https://, port or path",
      )
      .refine(
        (host) => /^[\x21-\x7e]+$/.test(host),
        "must be written the way addresses hold it, such as xn--bcher-kva.example for bücher.example",
      )
      .optional(),
    decision: decisionSchema,
    reason: z.string().optional(),
  })
  .refine((rule) => rule.path === undefined || OWN_PATHS.test(rule.tool) || /^[/*?]/.test(rule.path), {
    path: ["path"],
    message: "is matched against the full path, so it must start with / or **/",
  }) satisfies z.ZodType<PolicyRule>;
const policySchema = z.strictObject({
  rules: z.array(policyRuleSchema).default([]),
  defaults: z.record(z.string(), decisionSchema).default({}),
  escalateWhenTainted: z.array(z.string()).optional(),
});

function isRegex(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

export type Policy = {
  rules: PolicyRule[];
  /** Decision for tools no rule matches. */
  defaults: Record<string, Decision>;
  /** When a run has read untrusted content, these decisions are raised from allow to ask. */
  escalateWhenTainted: string[];
};

/** The operator's own words, only outside events, or the runtime: a routine, a timer, a decision or a task. */
export type RunStarter = "operator" | "outside" | "runtime";

export type PolicyInput = {
  tool: string;
  args: Record<string, unknown>;
  /** Set when the run handles webhook payloads or fetched web content. */
  tainted?: boolean;
  /** What started the run, where that is known. */
  startedBy?: RunStarter;
  /** The decision for a tool the policy does not name, such as a plugin's, in place of a "*" default other than deny. */
  fallback?: Decision;
};

export type PolicyVerdict = {
  decision: Decision;
  reason: string;
  /** The policy allows this call; only the untrusted session raised it to ask. */
  escalated?: true;
  /** An ask that a standing "always allow" rule cannot lift: a rule in policy.json, or a step only the operator can take. */
  fixed?: true;
  /** Decided by a rule about this one path or host, not about the tool as a whole. */
  targeted?: true;
  /** Allowed by the default rule for read-only commands of the SDK, which holds only for what the file tools may read. */
  readableOnly?: true;
  /** The standing rule (./rules.ts) that made this decision. */
  ruleId?: number;
};

/** Commands refused no matter what the policy file says. Tested as written, and as the shell reads them without quotes and escapes. */
const HARDLINE: ReadonlyArray<{ re: RegExp; label: string }> = [
  {
    // Any argument counts, as in "rm -rf ./build /". The option --rm is not the command.
    re: /(?<!-)\brm[ \t]+([^\s;&|]+[ \t]+){0,50}(\/+|~\/*|\$\{?HOME\}?\/*)(\s|$|[*;&|()<>`])/i,
    label: "recursive delete of / or home",
  },
  { re: /\bmkfs(\.\w+)?\b/i, label: "filesystem format" },
  { re: /\bdd\b[^\n]*\bof=\/dev\/(sd|nvme|hd|vd|mmcblk)/i, label: "raw disk write" },
  { re: />\|?\s*\/dev\/(sd|nvme|hd|vd|mmcblk)/i, label: "raw disk write" },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, label: "fork bomb" },
  { re: /\b(shutdown|reboot|halt|poweroff)\b/i, label: "power control" },
  { re: /\bchmod\s+(-R\s+)?[0-7]*777\s+\/(\s|$|\*)/i, label: "chmod 777 /" },
  { re: /\b(curl|wget)\b[^|\n]*\|&?\s*((sudo|env)\s+)?([\w./-]*\/)?(ba|z|da)?sh\b/i, label: "pipe download to shell" },
  { re: /\bsudo\b/i, label: "sudo" },
];

/** Characters with no meaning to the shell beyond splitting words, quotes included. */
const PLAIN = "[^;&|<>`$\\\\(){}\\n\\r]";
/**
 * One git argument. No quotes or globs, which could spell an option that writes a
 * file or runs a program without showing it here, except inside the options that take text.
 */
const GIT_ARG =
  "(?:--(?:format|pretty|grep|author|committer|since|until|after|before|date)=" +
  `(?:"[^"${PLAIN.slice(2)}*"|'[^'${PLAIN.slice(2)}*')|[^\\s"'*?\\[\\];&|<>\`$\\\\(){}]+)`;
/** Long options that write a file or run a program, and any abbreviation of them. Not `.`, which stops at U+2028 where the shell does not. */
const GIT_REFUSED = "(?![\\s\\S]*\\s--(?:o(?!neline\\b)|ext?(?![a-z])|ext-|te|exec|show-s))";

const READ_PROGRAM = `(?:ls|pwd|cat|head|tail|wc|grep)(?: ${PLAIN}*)?`;
/** One read-only program and plain arguments, matched against the whole command. */
const READ_ONLY_COMMAND =
  `^(?:${READ_PROGRAM}` +
  `|${GIT_REFUSED}git (?:status|log|diff|show)(?: +${GIT_ARG})* *` +
  // Only flags that list: a name after `git branch` creates a branch, and -D, -f or -m change one.
  "|git branch(?: +(?:-[arv]+|--(?:all|remotes|list|verbose|show-current|merged|no-merged|no-color|no-column)))* *)$";

/** Tools that write a file at a path the agent chooses (native and Claude Agent SDK names). */
const FILE_WRITE_TOOLS = ["write_file", "edit_file", "Write", "Edit"] as const;

const GIT_WRITE_REASON = "writes to .git can make git run other programs";

/** Calls that wait for the operator whatever the policy says, and why. */
const OPERATOR_DECIDES: Readonly<Record<string, string>> = {
  // The answer to a handover is the operator's part of the work.
  browser_handover: "only the operator can finish this step",
  // A routine runs again and again, with its instruction read as the operator's.
  save_routine: "a routine keeps running with this instruction as if you had written it",
};

export const DEFAULT_POLICY: Policy = {
  rules: [
    // Git runs programs named in .git/config and .git/hooks, and the read-only git
    // commands below run without approval. A write there would turn an allowed
    // `git status` into an unapproved command, so it waits for the operator.
    // A file named .git counts too: it points git at another folder.
    ...FILE_WRITE_TOOLS.flatMap((tool) =>
      ["**/.git", "**/.git/**"].map((target): PolicyRule => ({
        tool,
        path: target,
        decision: "ask",
        reason: GIT_WRITE_REASON,
      })),
    ),
    {
      tool: "run_command",
      // The whole command must be one read-only program with plain arguments: no shell
      // metacharacters, so "ls && curl ..." or "cat x; rm y" never match. find and rg are
      // left out because -exec, -delete and --pre run other programs.
      command: READ_ONLY_COMMAND,
      decision: "allow",
      reason: "read-only command",
    },
    {
      // The SDK's sandbox shows commands more than its Read tool may open, so sdk/gate.ts also checks what they name.
      tool: "Bash",
      command: READ_ONLY_COMMAND,
      decision: "allow",
      reason: "read-only command, on what the file tools may read",
      readableOnly: true,
    },
  ],
  defaults: {
    read_memory: "allow",
    write_memory: "allow",
    set_followup: "allow",
    notify_user: "allow",
    record_silence: "allow",
    mark_progress_complete: "allow",
    request_approval: "allow",
    // Secret tools: DATA_DIR/secrets.json decides whether a use waits for approval.
    // A policy rule here can still raise a use to ask or deny it.
    proxied_request: "allow",
    run_with_secret: "allow",
    browser_fill_secrets: "allow",
    list_secrets: "allow",
    wallet_balance: "allow",
    // Goals, the dreaming buffer and offers. offer_help enforces its own budget in code.
    set_goal: "allow",
    list_goals: "allow",
    offer_help: "allow",
    resolve_offer: "allow",
    buffer_note: "allow",
    drop_buffer_notes: "allow",
    search_sessions: "allow",
    search_memory: "allow",
    read_skill: "allow",
    propose_skill: "allow",
    // Only loads tool definitions; each tool it names is still checked when called.
    ToolSearch: "allow",
    read_file: "allow",
    outline_file: "allow",
    list_dir: "allow",
    search_files: "allow",
    write_file: "allow",
    edit_file: "allow",
    run_command: "ask",
    web_fetch: "allow",
    web_search: "allow",
    read_email_attachment: "allow",
    delegate: "allow",
    spawn_task: "allow",
    list_tasks: "allow",
    cancel_task: "allow",
    browser_navigate: "allow",
    browser_snapshot: "allow",
    browser_screenshot: "allow",
    browser_back: "allow",
    browser_close: "allow",
    browser_click: "allow",
    browser_type: "allow",
    browser_press: "allow",
    browser_select: "allow",
    browser_hover: "allow",
    browser_scroll: "allow",
    browser_wait: "allow",
    browser_tabs: "allow",
    browser_handover: "ask",
    save_routine: "ask",
    pause_routine: "allow",
    list_routines: "allow",
    "mcp__*": "ask",
    // Claude Agent SDK built-in tools
    Read: "allow",
    Glob: "allow",
    Grep: "allow",
    Edit: "allow",
    Write: "allow",
    Bash: "ask",
    WebFetch: "allow",
    WebSearch: "allow",
    Agent: "allow",
    Task: "allow",
    TodoWrite: "allow",
    Skill: "allow",
    "*": "ask",
  },
  escalateWhenTainted: [
    // set_goal: the heartbeat reads goals as a trusted routine, so a goal written
    // from an untrusted session needs approval or it becomes a way to persist an injection.
    "write_file",
    "edit_file",
    "run_command",
    "web_fetch",
    "web_search",
    "spawn_task",
    "proxied_request",
    "set_goal",
    "browser_navigate",
    "browser_click",
    "browser_type",
    "browser_press",
    "browser_select",
    "browser_hover",
    "Edit",
    "Write",
    "Bash",
    "WebFetch",
    "WebSearch",
    "mcp__*",
    "mcp__runtime__browser_*",
  ],
};

export function loadPolicy(policyPath: string): Policy {
  if (!existsSync(policyPath)) return DEFAULT_POLICY;
  const parsed = policySchema.safeParse(parseJsonFile(policyPath, readFileSync(policyPath, "utf8")));
  if (!parsed.success) throw new Error(`invalid ${policyPath}: ${problemsOf(parsed.error)}`);
  const { rules, defaults, escalateWhenTainted } = parsed.data;
  return {
    rules,
    defaults: { ...DEFAULT_POLICY.defaults, ...defaults },
    escalateWhenTainted: escalateWhenTainted ?? DEFAULT_POLICY.escalateWhenTainted,
  };
}

const READS = new RegExp(`^${READ_PROGRAM}$`);
/** Whether a command cannot change a file. Not said of git, which may run a program that the repository names. */
export const onlyReads = (command: string): boolean => READS.test(command);

/**
 * Programs that only read their arguments or store them as text, with plain arguments and joined
 * by &&. Nothing named in them runs, so a commit message or a search may mention a refused command.
 */
const INERT_PART = new RegExp(`${READ_ONLY_COMMAND}|^git (?:add|commit)(?: ${PLAIN}*)?$|^cd ${PLAIN}+$`);
const isInert = (command: string) => command.split("&&").every((part) => INERT_PART.test(part.trim()));

export function hardlineViolation(command: string): string | undefined {
  if (isInert(command)) return undefined;
  const plain = command.replace(/\\\n|["'\\]/g, "");
  return HARDLINE.find((item) => item.re.test(command) || (plain !== command && item.re.test(plain)))?.label;
}

function ruleMatches(rule: PolicyRule, input: PolicyInput, command: string | undefined): boolean {
  if (!globMatch(rule.tool, input.tool)) return false;
  if (rule.command !== undefined && (command === undefined || !new RegExp(rule.command).test(command))) return false;
  if (rule.path !== undefined) {
    const target = pathOf(input);
    if (target === undefined || !globMatch(rule.path, target)) return false;
  }
  if (rule.host === undefined) return true;
  const host = hostOf(input);
  return host !== undefined && hostMatch(rule.host, host);
}

function ruleVerdict(rule: PolicyRule): PolicyVerdict {
  return {
    decision: rule.decision,
    reason: rule.reason ?? `policy rule for ${rule.tool}`,
    ...(rule.decision === "ask" ? { fixed: true } : {}),
    ...(rule.path !== undefined || rule.host !== undefined ? { targeted: true } : {}),
    ...(rule.readableOnly ? { readableOnly: true } : {}),
  };
}

/** What happens to a call that no rule names: the most specific default for its tool. */
function defaultVerdict(policy: Policy, input: PolicyInput): PolicyVerdict {
  const key = Object.keys(policy.defaults)
    .filter((pattern) => globMatch(pattern, input.tool))
    .sort((a, b) => specificity(b) - specificity(a))[0];
  const verdict: PolicyVerdict =
    key === "*" && input.fallback !== undefined && policy.defaults["*"] !== "deny"
      ? { decision: input.fallback, reason: `default for ${input.tool}` }
      : { decision: (key && policy.defaults[key]) || "ask", reason: `default for ${key ?? "unknown tool"}` };
  // A policy.json with its own rules drops the .git rules above, and macOS opens .GIT as
  // .git. Only a rule the operator wrote for these tools can allow such a write.
  const writesGit =
    FILE_WRITE_TOOLS.some((tool) => tool === input.tool) && pathOf(input)?.toLowerCase().split("/").includes(".git");
  return verdict.decision === "allow" && writesGit
    ? { decision: "ask", reason: GIT_WRITE_REASON, fixed: true }
    : verdict;
}

export function evaluatePolicy(policy: Policy, input: PolicyInput): PolicyVerdict {
  const command = commandOf(input);
  if (command !== undefined) {
    const hard = hardlineViolation(command);
    if (hard) return { decision: "deny", reason: `hardline block: ${hard}` };
  }
  const rule = policy.rules.find((candidate) => ruleMatches(candidate, input, command));
  const verdict = rule ? ruleVerdict(rule) : defaultVerdict(policy, input);
  const operatorOnly = OPERATOR_DECIDES[input.tool];
  if (operatorOnly !== undefined && verdict.decision !== "deny")
    return { decision: "ask", reason: operatorOnly, fixed: true };
  if (verdict.decision !== "allow") return verdict;
  if (input.tainted && policy.escalateWhenTainted.some((pattern) => globMatch(pattern, input.tool))) {
    return {
      decision: "ask",
      reason: `${verdict.reason}; raised to ask because this run read untrusted content`,
      escalated: true,
    };
  }
  // A page or an email must not be able to switch off the operator's alerts. This does not depend on
  // escalateWhenTainted, because a policy.json with a list of its own would lose it.
  const asksFirst = input.tainted || (input.startedBy !== undefined && input.startedBy !== "operator");
  if (input.tool === "pause_routine" && asksFirst) {
    return {
      decision: "ask",
      reason: `${verdict.reason}; raised to ask because ${input.tainted ? "this run read untrusted content" : "the operator did not ask for it in this run"}`,
      escalated: true,
    };
  }
  return verdict;
}

/**
 * A progress note on a goal, in a run that only outside events started, is refused instead of put to the
 * operator: nobody asked for it, and the events it would record stay searchable. A new goal, or a change
 * to what one means, still asks, and so does every call an operator's own rule decides.
 */
export function refuseProgressNote(
  verdict: PolicyVerdict,
  call: { tool: string; args: Record<string, unknown> },
  startedBy: RunStarter | undefined,
): PolicyVerdict {
  const { outcome, done_when: doneWhen } = call.args;
  const progressOnly = call.tool === "set_goal" && outcome === undefined && doneWhen === undefined;
  if (startedBy !== "outside" || !progressOnly || verdict.decision !== "ask" || !verdict.escalated) return verdict;
  return {
    decision: "deny",
    reason:
      "an outside event started this run, so saving goal progress would need the operator, who is not asked for that. Nothing is lost: search_sessions finds this event later. Finish the run without it",
  };
}

function specificity(pattern: string): number {
  return pattern.replaceAll("*", "").length + (pattern.includes("*") ? 0 : 1000);
}

function commandOf(input: PolicyInput): string | undefined {
  if (input.tool !== "run_command" && input.tool !== "Bash" && input.tool !== "run_with_secret") return undefined;
  const { command } = input.args;
  return typeof command === "string" ? command : "";
}

export function pathOf(input: PolicyInput): string | undefined {
  for (const key of ["resolvedPath", "path", "file_path", "notebook_path"]) {
    const value = input.args[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function hostOf(input: PolicyInput): string | undefined {
  const { url } = input.args;
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/** A host rule against a hostname. Case, a final dot and the brackets of an IPv6 address name the same host, so none can dodge a rule. */
export function hostMatch(pattern: string, host: string): boolean {
  const plain = (name: string) =>
    name
      .toLowerCase()
      .replace(/\.+$/, "")
      .replace(/^\[|\]$/g, "");
  return globMatch(plain(pattern), plain(host));
}

/** Glob with * (no slash) and ** (anything). Patterns without wildcards match exactly. */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern.charAt(i);
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // "s": a file name may hold a line break, which must not dodge a rule.
  return new RegExp(`^${re}$`, "s").test(value);
}

/** Tools that only read the web, and SDK tools that do the same. */
const WEB_READS = new Set(["web_fetch", "browser_navigate", "WebFetch"]);
const WEB_SEARCHES = new Set(["web_search", "WebSearch"]);

/**
 * Whether an untrusted session may read the web without approval after all. The
 * danger is an address that carries private text to a stranger, so by default only
 * addresses the run was given (`seen`) are opened. A search goes to the operator's
 * own search provider. A rule or default of ask or deny in the policy still holds.
 */
export function allowsUntrustedRead(
  mode: WebReadMode,
  verdict: PolicyVerdict,
  input: Pick<PolicyInput, "tool" | "args">,
  seen: (url: string) => boolean,
): boolean {
  if (verdict.escalated !== true || mode === "ask") return false;
  if (WEB_SEARCHES.has(input.tool)) return true;
  if (!WEB_READS.has(input.tool)) return false;
  const { url } = input.args;
  return mode === "any" || (typeof url === "string" && seen(url));
}
