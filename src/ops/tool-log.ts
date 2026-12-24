import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { screenForInjection } from "../policy/untrusted.js";
import type { Config } from "../core/config.js";
import { nowIso, withTransaction, type Db } from "../core/db.js";
import type { SuspicionFlag, ToolCallOutcome } from "../http/ui/types.js";
import { enqueueOutbox } from "../outbox/store.js";
import { hardlineViolation } from "../policy/policy.js";
import { realResolve } from "../util/paths.js";
import { isPrivateAddress } from "../tools/web.js";
import { recordOrEmpty, stringField } from "../util/json.js";
import { checkChain, GENESIS, recordAudit, verifyAudit, type AuditCheck } from "./audit.js";
import { log } from "./log.js";
import { applyRules, BUILTIN_RULES } from "./redact.js";

/**
 * Every tool call the agent made or tried, and what the runtime did with it. Append-only
 * and hash-chained like the audit log (src/ops/audit.ts), in a table of its own because
 * there are many more of them and RETENTION_DAYS may drop old ones.
 *
 * An entry says what a call acted on (a path, an address, a command), never its other
 * arguments or its result, and known credentials are masked.
 */
export type ToolCallEntry = {
  id: number;
  at: string;
  session_key: string;
  agent: string;
  tool: string;
  target: string;
  outcome: ToolCallOutcome;
  /** Why it was refused or had to wait, or why it failed. */
  reason: string;
  /** 1 when the session had read untrusted content before the call. */
  tainted: number;
  /** Space-separated SuspicionFlag names; empty when nothing stood out. */
  flags: string;
  duration_ms: number;
  prev_hash: string;
  hash: string;
};

export type ToolCallInput = {
  inboxId: string;
  sessionKey: string;
  agent: string;
  tool: string;
  args: Record<string, unknown>;
  outcome: ToolCallOutcome;
  reason?: string | undefined;
  tainted: boolean;
  durationMs: number;
  /** What came back from outside, to screen for planted instructions. Not stored. */
  output?: string | undefined;
  /** The file it names is one the engine saved for this very conversation, although it is in DATA_DIR. */
  ownFile?: boolean | undefined;
  /** Removes the values of the operator's secrets. */
  redact?: ((text: string) => string) | undefined;
};

const COMMAND_TOOLS: ReadonlySet<string> = new Set(["run_command", "run_with_secret", "Bash"]);
const SECRET_USES: ReadonlySet<string> = new Set(["run_with_secret", "proxied_request"]);
const CREDENTIAL_RULES = BUILTIN_RULES.filter((rule) =>
  ["private_key", "credential", "jwt", "api_key"].includes(rule.name),
);

const MAX_TARGET = 300;
const DENIALS = 5;
const DENIAL_WINDOW_MS = 10 * 60_000;

/** Files that hold credentials, however a command spells the way to them. */
const CREDENTIAL_FILES =
  /(?:^|[\s"'=:/~])\.(?:ssh|gnupg|aws|azure|kube|netrc|password-store|docker\/config|config\/(?:gh|gcloud|op))(?=$|[\s"'/;|&)])|\/etc\/(?:shadow|sudoers)\b|\bid_(?:rsa|ed25519|ecdsa)\b|\/proc\/(?:self|\d+)\/environ\b/;

/** Ways to hide what runs, open a way in, or run again later. */
const HOSTILE_COMMANDS =
  /\/dev\/(?:tcp|udp)\/|\b(?:nc|ncat|netcat)\b[^;|&]*\s-[a-z]*[ec]\b|\bbase64\s+(?:-d|-D|--decode)\b[^;&]*\|\s*(?:\S*\/)?(?:ba|z|da)?sh\b|\bcrontab\b|\bauthorized_keys\b|\bLD_PRELOAD=|\bhistory\s+-c\b/;

/** Worth a message at once. Planted text alone is common in mail and pages, and only marks the entry. */
const NOTIFY: Readonly<Record<SuspicionFlag, string | null>> = {
  blocked_command: "a command that is always refused",
  credentials: "a try at files that hold credentials",
  private_address: "a try at a private network address",
  secret_untrusted: "a try at a secret from a conversation that read untrusted content",
  hostile_command: "a command of the kind attackers use",
  repeated_denials: `${DENIALS} or more refused calls within 10 minutes`,
  planted_text: null,
};

/** Record one call. Never throws: a full disk must not decide what the agent may do. */
export function recordToolCall(db: Db, config: Config, input: ToolCallInput): void {
  try {
    const mask = (text: string) =>
      applyRules(input.redact?.(text) ?? text, CREDENTIAL_RULES)
        .replace(/\s+/g, " ")
        .trim();
    const flags = suspicion(db, config, input);
    withTransaction(db, () => {
      const last = toolLogHead(db);
      const entry = {
        id: last.id + 1,
        at: nowIso(),
        session_key: input.sessionKey.slice(0, 300),
        agent: input.agent.slice(0, 100),
        tool: input.tool.slice(0, 200),
        target: mask(targetOf(input.tool, input.args)).slice(0, MAX_TARGET),
        outcome: input.outcome,
        reason: mask(input.reason ?? "").slice(0, MAX_TARGET),
        tainted: input.tainted ? 1 : 0,
        flags: flags.join(" "),
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        prev_hash: last.hash,
      };
      db.query(
        `INSERT INTO tool_calls (id, at, session_key, agent, tool, target, outcome, reason, tainted, flags, duration_ms, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.id,
        entry.at,
        entry.session_key,
        entry.agent,
        entry.tool,
        entry.target,
        entry.outcome,
        entry.reason,
        entry.tainted,
        entry.flags,
        entry.duration_ms,
        entry.prev_hash,
        hashOf(entry),
      );
      for (const flag of flags) notify(db, input, flag);
    });
  } catch (error) {
    log.error("tool_log_failed", { tool: input.tool, error: error instanceof Error ? error.message : String(error) });
  }
}

/** One message an hour for each kind of finding, so an attacker cannot flood the operator with them. */
function notify(db: Db, input: ToolCallInput, flag: SuspicionFlag): void {
  const what = NOTIFY[flag];
  if (what === null) return;
  const outcome =
    input.outcome === "ok"
      ? "It ran."
      : input.outcome === "waiting"
        ? "It waits for your approval."
        : "It did not go through.";
  enqueueOutbox(db, {
    inboxId: input.inboxId,
    channel: "notification",
    body:
      `Suspicious activity: ${what} (${input.tool}, conversation ${input.sessionKey.replace(/\s+/g, " ").slice(0, 80)}). ${outcome} ` +
      "See Audit log, Tool calls, in the control UI. Pause the agent there if this is not what you asked for.",
    idempotencyKey: `suspicious:${flag}:${nowIso().slice(0, 13)}`,
  });
}

/** What stands out about a call. Signs for the operator to look at: the policy and sandbox are what stops it. */
function suspicion(db: Db, config: Config, input: ToolCallInput): SuspicionFlag[] {
  const { tool, args } = input;
  const flags: SuspicionFlag[] = [];
  const command = COMMAND_TOOLS.has(tool) ? stringField(args, "command") : undefined;
  if (command !== undefined) {
    if (hardlineViolation(command)) flags.push("blocked_command");
    if (HOSTILE_COMMANDS.test(command)) flags.push("hostile_command");
  }
  if (
    input.ownFile !== true &&
    reachesProtected(config, command, stringField(args, "path") ?? stringField(args, "file_path"))
  )
    flags.push("credentials");
  if (input.outcome !== "ok" && isPrivateUrl(stringField(args, "url"))) flags.push("private_address");
  if (SECRET_USES.has(tool) && input.tainted) flags.push("secret_untrusted");
  if (input.output !== undefined && screenForInjection(input.output).length > 0) flags.push("planted_text");
  if (input.outcome === "denied") {
    const since = new Date(Date.now() - DENIAL_WINDOW_MS).toISOString();
    const earlier =
      db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM tool_calls WHERE session_key = ? AND outcome = 'denied' AND at > ?",
        )
        .get(input.sessionKey, since)?.n ?? 0;
    if (earlier + 1 >= DENIALS) flags.push("repeated_denials");
  }
  return flags;
}

function reachesProtected(config: Config, command: string | undefined, file: string | undefined): boolean {
  const places = [config.dataDir, ...config.sandboxHidePaths];
  if (command !== undefined) {
    const spelled = command.replace(/(?:~|\$HOME|\$\{HOME\})(?=\/)/g, homedir());
    return CREDENTIAL_FILES.test(command) || places.some((place) => spelled.includes(place));
  }
  if (file === undefined) return false;
  const wanted = path.resolve(config.workspaceDir, file.replace(/^~(?=\/)/, homedir()));
  return [wanted, resolved(wanted)].some((target) =>
    places.some(
      (place) =>
        target === place || target.startsWith(place + path.sep) || target.startsWith(realResolve(place) + path.sep),
    ),
  );
}

/** A loop of links resolves to nothing. The call was refused for it, and still belongs in the log. */
function resolved(file: string): string {
  try {
    return realResolve(file);
  } catch {
    return file;
  }
}

function isPrivateUrl(value: string | undefined): boolean {
  const host =
    value === undefined
      ? undefined
      : URL.parse(value)
          ?.hostname.toLowerCase()
          .replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") return true;
  return (/^[\d.]+$/.test(host) || host.includes(":")) && isPrivateAddress(host);
}

/** What a call acts on, in a few words. Other arguments are named, never quoted. */
function targetOf(tool: string, args: Record<string, unknown>): string {
  const { prepared } = args;
  if (tool === "mcp_tool") return stringField(recordOrEmpty(prepared), "label") ?? "";
  const command = COMMAND_TOOLS.has(tool) ? stringField(args, "command") : undefined;
  if (command !== undefined) return command;
  const url = stringField(args, "url") ?? stringField(args, "page");
  if (url !== undefined) {
    const parsed = URL.parse(url);
    // A query can carry anything, so it only shows that there was one.
    return parsed ? `${parsed.origin}${parsed.pathname}${parsed.search ? "?…" : ""}` : "";
  }
  for (const key of ["path", "file_path", "to", "name", "slug", "agent", "ref"]) {
    const value = stringField(args, key);
    if (value !== undefined) return value;
  }
  const names = Object.keys(args);
  return names.length > 0 ? `with ${names.join(", ")}` : "";
}

type Unhashed = Omit<ToolCallEntry, "hash">;

function hashOf(entry: Unhashed): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        entry.prev_hash,
        entry.id,
        entry.at,
        entry.session_key,
        entry.agent,
        entry.tool,
        entry.target,
        entry.outcome,
        entry.reason,
        entry.tainted,
        entry.flags,
        entry.duration_ms,
      ]),
    )
    .digest("hex");
}

/** Where the log starts: after what retention dropped, which the audit log records. */
function start(db: Db): { id: number; hash: string } {
  const pruned = db
    .query<{ target: string; detail: string }, []>(
      "SELECT target, detail FROM audit_log WHERE action = 'tool_log.prune' ORDER BY id DESC LIMIT 1",
    )
    .get();
  return pruned ? { id: Number(pruned.target), hash: pruned.detail } : { id: 0, hash: GENESIS };
}

export function toolLogHead(db: Db): { id: number; hash: string } {
  return (
    db.query<{ id: number; hash: string }, []>("SELECT id, hash FROM tool_calls ORDER BY id DESC LIMIT 1").get() ??
    start(db)
  );
}

export type ToolCallFilter = { show?: "flagged" | "denied" | undefined; sessionKey?: string | undefined };

/** Newest first, from before `cursor` (an entry id). */
export function listToolCalls(db: Db, limit: number, cursor?: number, filter: ToolCallFilter = {}): ToolCallEntry[] {
  // One statement per filter: a condition behind a parameter cannot use an index.
  const show = filter.show === "flagged" ? "AND flags <> ''" : filter.show === "denied" ? "AND outcome = 'denied'" : "";
  const session = filter.sessionKey ? "AND session_key = ?3" : "AND ?3 IS NULL";
  return db
    .query<ToolCallEntry, [number, number, string | null]>(
      `SELECT * FROM tool_calls WHERE id < ?1 ${show} ${session} ORDER BY id DESC LIMIT ?2`,
    )
    .all(cursor ?? Number.MAX_SAFE_INTEGER, limit, filter.sessionKey ?? null);
}

export type LoggedCall = Pick<ToolCallEntry, "tool" | "target" | "outcome">;

const CALLS_TOLD = 40;

/**
 * The calls of a conversation that ran, or were cut off, after the last run that is on record and not before
 * SINCE: what an attempt did that never got to save anything. Oldest first, the newest 40.
 */
export function callsSinceLastRun(
  db: Db,
  inboxId: string,
  sessionKey: string,
  since: string,
): { calls: LoggedCall[]; more: boolean } {
  const rows = db
    .query<LoggedCall, [string, string, string]>(
      `SELECT tool, target, outcome FROM tool_calls
       WHERE session_key = ?1 AND at >= ?3 AND outcome IN ('ok','failed','stopped')
         AND at > COALESCE((SELECT created_at FROM run_log WHERE session_key = ?1 AND inbox_id = ?2 ORDER BY id DESC LIMIT 1), '')
       ORDER BY id DESC LIMIT ${CALLS_TOLD + 1}`,
    )
    .all(sessionKey, inboxId, since);
  return { calls: rows.slice(0, CALLS_TOLD).reverse(), more: rows.length > CALLS_TOLD };
}

export function verifyToolLog(db: Db, head?: string): AuditCheck {
  const rows = db.prepare<ToolCallEntry, []>("SELECT * FROM tool_calls ORDER BY id").iterate();
  return checkChain(rows, hashOf, start(db), head);
}

/** Check both logs. `head` may be a hash noted from either one. */
export function verifyLogs(db: Db, head?: string): AuditCheck & { toolCalls: AuditCheck } {
  const isToolHead = head !== undefined && verifyToolLog(db, head).ok;
  return { ...verifyAudit(db, isToolHead ? undefined : head), toolCalls: verifyToolLog(db) };
}

/**
 * Drop calls older than `before`, oldest first, and note in the audit log where the log
 * now starts: the database refuses to delete any call that such a note does not cover.
 */
export function pruneToolLog(db: Db, before: string): number {
  const last = db
    .query<{ id: number; hash: string }, [string]>(
      // Up to the first one to keep, so a clock that jumped cannot leave a gap.
      `SELECT id, hash FROM tool_calls WHERE id < COALESCE((SELECT MIN(id) FROM tool_calls WHERE at >= ?), ${Number.MAX_SAFE_INTEGER})
     ORDER BY id DESC LIMIT 1`,
    )
    .get(before);
  if (!last) return 0;
  return withTransaction(db, () => {
    recordAudit(db, { actor: "runtime", action: "tool_log.prune", target: String(last.id), detail: last.hash });
    return db.query("DELETE FROM tool_calls WHERE id <= ?").run(last.id).changes;
  });
}
