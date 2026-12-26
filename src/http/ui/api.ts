import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { loadAgents } from "../../agent/custom-agents.js";
import { listSkills, readSkill, scanSkills, skillExists, skillFromUntrusted } from "../../memory/skills.js";
import { conversationsSaying, matchingPart } from "../../memory/search.js";
import { memoryVersion, readMemoryFile } from "../../memory/store.js";
import { getUsageReport } from "../../ops/metrics.js";
import { loadPolicy, type Policy } from "../../policy/policy.js";
import { describeRule, standingRuleFor, type RuleDraft, type StandingRule } from "../../policy/rules.js";
import { resolveSandbox } from "../../tools/sandbox.js";
import { listAudit } from "../../ops/audit.js";
import {
  SUSPICION_FLAGS,
  type ToolCallRow,
  type ApprovalContext,
  type ApprovalRow,
  type AuditRow,
  type CatalogResponse,
  type EventRow,
  type GoalsResponse,
  MAX_MEMORY_FILE,
  type MemoryFileResponse,
  type MemoryFileRow,
  type OutboxRow,
  type OutreachResponse,
  type PolicyView,
  type RoutineRow,
  type RoutineRunRow,
  type RoutineWithLastRun,
  type SchedulesResponse,
  type StandingRuleRow,
  type SecretsView,
  type SessionDetail,
  type SessionEventRow,
  type SessionListRow,
  type SessionRunRow,
  type TranscriptEntry,
  type UsageResponse,
  type WalletView,
} from "./types.js";
import { listToolCalls, type ToolCallFilter } from "../../ops/tool-log.js";
import { canTrigger, readTrigger } from "../../timers/triggers.js";
import { listSecretAccess, type SecretBroker } from "../../secrets/broker.js";
import { managedRoutines } from "../../timers/managed.js";
import { loadWebhooks } from "../../webhooks/config.js";
import { listVault } from "../../vault/store.js";
import { inboxAccount, walletView } from "../../wallet/ledger.js";
import { loadSecretCatalog } from "../../secrets/catalog.js";
import { findRoutine, listRoutineHistory, listRoutines, type Routine } from "../../timers/routines.js";
import { listTimers } from "../../timers/store.js";
import { errorMessage, InputError } from "../../util/errors.js";
import { traceUrl } from "../../ops/telemetry/spans.js";
import { asRecord, recordOrEmpty, stringField, tryParseJson, type JsonObject } from "../../util/json.js";
import { HEARTBEAT_ROUTINE } from "../../timers/heartbeat.js";
import { listGoals, MAX_ACTIVE_GOALS } from "../../memory/goals.js";
import { listOffers, outreachState } from "../../outbox/offers.js";

export type {
  ApprovalRow,
  EventRow,
  OutboxRow,
  SessionEventRow,
  SessionListRow,
  SessionRunRow,
  TimerRow,
  TranscriptEntry,
} from "./types.js";

/** Read models for the control UI. Everything here is a query; nothing writes. */

type SessionRow = {
  session_key: string;
  inbox_id: string;
  status: string;
  tainted: number;
  updated_at: string;
  compact_summary: string | null;
  transcript_json: string;
  sdk_session_id: string | null;
};

/** The stored transcript without system prompts; entries that are not messages are skipped. */
function readTranscript(json: string): TranscriptEntry[] {
  const parsed = tryParseJson(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item: unknown): TranscriptEntry[] => {
    const message = asRecord(item);
    const content = message ? stringField(message, "content") : undefined;
    if (!message || content === undefined) return [];
    const { role } = message;
    return role === "system" ? [] : [{ ...message, content: clip(content, 20_000) }];
  });
}

/** A page of a list, newest first, and the cursor of the next page (null on the last). */
export type Page<T> = { rows: T[]; nextCursor: string | null };

function page<T>(rows: T[], limit: number, cursorOf: (row: T) => string): Page<T> {
  const more = rows.length > limit;
  const kept = more ? rows.slice(0, limit) : rows;
  const last = kept.at(-1);
  return { rows: kept, nextCursor: more && last !== undefined ? cursorOf(last) : null };
}

/** Sessions cursor: "<updatedAt>|<sessionKey>" of the last row (neither can hold "|"). */
function sessionCursor(cursor: string | undefined): [string, string] | undefined {
  if (!cursor) return undefined;
  const at = cursor.indexOf("|");
  return at > 0 ? [cursor.slice(0, at), cursor.slice(at + 1)] : undefined;
}

/** TEXT as a LIKE pattern that finds it anywhere, with its own % and _ taken literally (ESCAPE '\'). */
const anywhere = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
/** The same for text inside a JSON column, where quotes and line breaks are written as escapes. */
const anywhereInJson = (text: string) => anywhere(JSON.stringify(text).slice(1, -1));

/** The conversations whose messages, first request, summary or key have QUERY, with the message that has it. */
function sessionsMatching(db: Db, query: string): Map<string, number | null> {
  const found = new Map<string, number | null>(conversationsSaying(db, "default", query));
  const named = db
    .query<{ key: string }, [string, string]>(
      `SELECT session_key AS key FROM sessions WHERE session_key LIKE ?1 ESCAPE '\\' OR compact_summary LIKE ?1 ESCAPE '\\'
     UNION SELECT session_key FROM events WHERE session_key IS NOT NULL AND payload LIKE ?2 ESCAPE '\\'
       -- Of a message only what it says: each one also holds the words "operator" and "message".
       AND CASE WHEN json_valid(payload) AND payload ->> '$.type' = 'operator_message'
         THEN payload ->> '$.text' LIKE ?1 ESCAPE '\\' ELSE 1 END`,
    )
    .all(anywhere(query), anywhereInJson(query));
  for (const { key } of named) if (!found.has(key)) found.set(key, null);
  return found;
}

/** Conversations whose first message still waits, is being worked on or could not be handled: no run has saved them yet. */
const UNANSWERED = `(SELECT session_key, inbox_id, 0 AS tainted, MAX(created_at) AS updated_at, NULL AS compact_summary
     FROM events e WHERE status IN ('pending','running','dead') AND session_key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sessions WHERE session_key = e.session_key)
     GROUP BY session_key)`;

/** Conversations, newest first. With SEARCH, only those that say it, looked for in all of them. */
export function listSessions(db: Db, limit = 100, cursor?: string, search?: string): Page<SessionListRow> {
  const after = sessionCursor(cursor);
  const found = search === undefined ? undefined : sessionsMatching(db, search);
  const where = [
    ...(after ? ["(s.updated_at, s.session_key) < (?, ?)"] : []),
    ...(found ? ["s.session_key IN (SELECT value FROM json_each(?))"] : []),
  ];
  const listed = (sessions: string) =>
    db
      .query<Omit<SessionListRow, "title" | "match">, (string | number)[]>(
        `SELECT s.session_key AS sessionKey, s.tainted, s.updated_at AS updatedAt,
            substr(COALESCE(s.compact_summary, ''), 1, 240) AS summary,
            (SELECT ROUND(COALESCE(SUM(cost_usd), 0), 4) FROM run_log r
              WHERE r.session_key = s.session_key AND r.inbox_id = s.inbox_id) AS costUsd,
            (SELECT outcome FROM run_log r WHERE r.session_key = s.session_key AND r.inbox_id = s.inbox_id
              ORDER BY r.id DESC LIMIT 1) AS lastOutcome,
            (SELECT COUNT(*) FROM deferred_calls d WHERE d.session_key = s.session_key AND d.status = 'pending') AS pendingApprovals
     FROM ${sessions} s
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY s.updated_at DESC, s.session_key DESC LIMIT ?`,
      )
      .all(...(after ?? []), ...(found ? [JSON.stringify([...found.keys()])] : []), limit + 1);
  // updated_at sits behind the transcript in each row, so the order comes from an index (READ_INDEXES in core/db.ts).
  // The conversations without a finished run are asked for apart, or it could not be used.
  const rows = [...listed("sessions"), ...listed(UNANSWERED)].sort((a, b) =>
    a.updatedAt === b.updatedAt ? (a.sessionKey < b.sessionKey ? 1 : -1) : a.updatedAt < b.updatedAt ? 1 : -1,
  );
  const { rows: kept, nextCursor } = page(rows, limit, (row) => `${row.updatedAt}|${row.sessionKey}`);
  return {
    rows: kept.map((row) => {
      const message = found?.get(row.sessionKey) ?? null;
      return {
        ...row,
        title: sessionTitle(db, row.sessionKey),
        match: message === null || search === undefined ? null : matchingPart(db, search, message),
      };
    }),
    nextCursor,
  };
}

const TITLE_CHARS = 100;

/** What the first event of a session asked or brought. Runs on a schedule are named after their routine already. */
function sessionTitle(db: Db, sessionKey: string): string | null {
  if (sessionKey.startsWith("routine:")) return null;
  // An event without a session of its own runs in "ephemeral:<event id>". The sender chose the payload, so a title may be a number.
  const ephemeral = /^ephemeral:(\d{1,15})$/.exec(sessionKey)?.[1];
  const first = db
    .query<{ title: string | null; webhook: string | null; event: string | null }, [string | number]>(
      `SELECT CAST(COALESCE(payload ->> '$.text', payload ->> '$.goal', payload ->> '$.subject', payload ->> '$.title', payload ->> '$.body.note') AS TEXT) AS title,
            payload ->> '$.webhook' AS webhook, payload ->> '$.event' AS event
     FROM events WHERE id = ${ephemeral ? "?" : "(SELECT MIN(id) FROM events WHERE session_key = ?)"} AND json_valid(payload)`,
    )
    .get(ephemeral ? Number(ephemeral) : sessionKey);
  const title = (first?.title ?? [first?.webhook, first?.event].filter(Boolean).join(" ")).replace(/\s+/g, " ").trim();
  return title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS)}…` : title || null;
}

/** ROWS with what their conversations are about. A page often holds many rows of one, so each is looked up once. */
export function withTitles<T extends { sessionKey: string | null }>(
  db: Db,
  rows: readonly T[],
): (T & { title: string | null })[] {
  const known = new Map<string, string | null>();
  return rows.map((row) => {
    if (row.sessionKey === null) return { ...row, title: null };
    const title = known.has(row.sessionKey) ? (known.get(row.sessionKey) ?? null) : sessionTitle(db, row.sessionKey);
    known.set(row.sessionKey, title);
    return { ...row, title };
  });
}

/** Id cursor: the last row's id; rows after it have smaller ids. */
function idCursor(cursor: string | undefined): number | undefined {
  const id = cursor && /^\d{1,15}$/.test(cursor) ? Number.parseInt(cursor, 10) : undefined;
  return id;
}

export function getSessionDetail(db: Db, sessionKey: string, traceUrlTemplate?: string): SessionDetail | undefined {
  const row = db
    .query<SessionRow, [string]>(
      `SELECT session_key, inbox_id, status, tainted, updated_at, compact_summary, transcript_json, sdk_session_id
     FROM sessions WHERE session_key = ? ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(sessionKey);
  const runs: SessionRunRow[] = db
    .query<Omit<SessionRunRow, "traceUrl">, [string]>(
      `SELECT id, outcome, silence_reason AS silenceReason, tokens_in AS tokensIn, tokens_out AS tokensOut,
            cost_usd AS costUsd, agent, created_at AS createdAt, trace_id AS traceId
     FROM run_log WHERE session_key = ? ORDER BY id DESC LIMIT 30`,
    )
    .all(sessionKey)
    .map((run) => ({ ...run, traceUrl: traceUrl(traceUrlTemplate, run.traceId) }));
  const events = db
    .query<SessionEventRow, [string]>(
      `SELECT id, source, status, attempts, last_error AS lastError, created_at AS createdAt,
            substr(payload, 1, 2000) AS payload
     FROM events WHERE session_key = ? ORDER BY id DESC LIMIT 30`,
    )
    .all(sessionKey);
  if (!row && runs.length === 0 && events.length === 0) return undefined;
  const countIn = (table: "run_log" | "events") =>
    db.query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM ${table} WHERE session_key = ?`).get(sessionKey)?.c ??
    0;
  return {
    sessionKey,
    title: sessionTitle(db, sessionKey),
    inboxId: row?.inbox_id ?? "default",
    status: row?.status ?? "open",
    tainted: Boolean(row?.tainted),
    updatedAt: row?.updated_at ?? null,
    summary: row?.compact_summary ?? null,
    engine: row?.sdk_session_id ? "claude-agent-sdk" : "native",
    // The system prompt is rebuilt every run and is long; the UI does not need it.
    transcript: row ? readTranscript(row.transcript_json) : [],
    runs,
    runCount: countIn("run_log"),
    events,
    eventCount: countIn("events"),
  };
}

type PendingCall = { status: string; sessionKey: string; toolName: string; arguments: string };

/** Adds what the operator should know before deciding to each row; decided calls only keep the origin. */
function withApprovalContext<T extends PendingCall>(db: Db, config: Config, rows: T[]): (T & ApprovalContext)[] {
  const policy = rows.some((row) => row.status === "pending") ? getPolicyView(config).policy : null;
  const taintOf = db.query<{ tainted: number }, [string]>("SELECT tainted FROM sessions WHERE session_key = ?");
  return rows.map((row) => {
    const tainted = taintOf.get(row.sessionKey)?.tainted === 1;
    const rule =
      row.status === "pending" && policy ? rememberedRule(db, config, policy, { ...row, tainted }) : undefined;
    const args = recordOrEmpty(tryParseJson(row.arguments));
    const replaced =
      row.status === "pending" &&
      /^(sdk:)?save_routine$/.test(row.toolName) &&
      findRoutine(db, stringField(args, "name")?.trim() ?? "");
    return {
      ...row,
      title: sessionTitle(db, row.sessionKey),
      tainted,
      note: replaced
        ? `This replaces the routine ${replaced.name} you have now: ${clip(replaced.instruction, 300)}`
        : null,
      remember: rule ? `${describeRule(rule)}${rule.command ? "" : ", with any arguments"}` : null,
    };
  });
}

/** The rule "Always allow" adds for a waiting call, if one could answer it. */
export function rememberedRule(
  db: Db,
  config: Config,
  policy: Policy,
  call: { toolName: string; arguments: string; tainted: boolean },
): RuleDraft | undefined {
  // Without a sandbox every command asks, whatever the rules say.
  if (/^(sdk:)?(run_command|Bash)$/.test(call.toolName) && !commandsSandboxed(config)) return undefined;
  return standingRuleFor(db, policy, config.workspaceDir, {
    toolName: call.toolName,
    args: recordOrEmpty(tryParseJson(call.arguments)),
    tainted: call.tainted,
  });
}

export function commandsSandboxed(config: Config): boolean {
  try {
    return resolveSandbox(config) !== "none";
  } catch {
    return false;
  }
}

export function ruleView(rule: StandingRule): StandingRuleRow {
  return {
    id: rule.id,
    tool: rule.tool,
    command: rule.command,
    cwd: rule.cwd,
    path: rule.path,
    host: rule.host,
    decision: rule.decision,
    note: rule.note,
    createdBy: rule.created_by,
    createdAt: rule.created_at,
    expiresAt: rule.expires_at,
    lastUsedAt: rule.last_used_at,
    uses: rule.uses,
  };
}

export function getAuditPage(db: Db, limit: number, cursor?: string): Page<AuditRow> {
  const rows = listAudit(db, limit + 1, idCursor(cursor)).map(({ prev_hash: _previous, ...entry }) => entry);
  return page(rows, limit, (row) => String(row.id));
}

export function getToolCallPage(db: Db, limit: number, filter: ToolCallFilter, cursor?: string): Page<ToolCallRow> {
  const rows = listToolCalls(db, limit + 1, idCursor(cursor), filter).map((row) => ({
    id: row.id,
    at: row.at,
    sessionKey: row.session_key,
    agent: row.agent,
    tool: row.tool,
    target: row.target,
    outcome: row.outcome,
    reason: row.reason,
    tainted: row.tainted === 1,
    flags: SUSPICION_FLAGS.filter((flag) => row.flags.split(" ").includes(flag)),
    durationMs: row.duration_ms,
  }));
  return page(withTitles(db, rows), limit, (row) => String(row.id));
}

export function listApprovals(db: Db, config: Config, limit = 100, pendingOnly = false): ApprovalRow[] {
  return withApprovalContext(
    db,
    config,
    db
      .query<Omit<ApprovalRow, keyof ApprovalContext>, [number]>(
        `SELECT id, session_key AS sessionKey, tool_name AS toolName, arguments_json AS arguments, status,
            created_at AS createdAt, expires_at AS expiresAt, resolved_at AS resolvedAt, resolved_by AS resolvedBy,
            executed_at AS executedAt, CASE WHEN status = 'denied' THEN '' ELSE substr(COALESCE(result_json, ''), 1, 2000) END AS result,
            CASE WHEN status = 'denied' THEN result_json ->> '$.reason' END AS reason
     FROM deferred_calls ${pendingOnly ? "WHERE status = 'pending'" : ""}
     ORDER BY ${pendingOnly ? "" : "CASE status WHEN 'pending' THEN 0 ELSE 1 END,"} created_at DESC LIMIT ?`,
      )
      .all(limit),
  );
}

export function listSchedules(db: Db, config: Config): SchedulesResponse {
  const timers = listTimers(db, 100).map((timer) => ({
    id: timer.id,
    kind: timer.kind,
    dueAt: timer.due_at,
    everySeconds: timer.every_s,
    cron: timer.cron ?? null,
    status: timer.status,
    sessionKey: timer.session_key,
    payload: timer.payload.slice(0, 600),
    updatedAt: timer.updated_at,
  }));
  const routines = listRoutines(db).map((routine) => withLastRun(db, routine));
  // Steps from one source to the next in the events index; DISTINCT would read every event.
  const seen = db
    .query<{ source: string }, []>(
      `WITH RECURSIVE seen(source) AS (
       SELECT MIN(source) FROM events WHERE inbox_id = 'default'
       UNION ALL
       SELECT (SELECT MIN(source) FROM events WHERE inbox_id = 'default' AND source > seen.source) FROM seen WHERE seen.source IS NOT NULL
     ) SELECT source FROM seen WHERE source IS NOT NULL LIMIT 200`,
    )
    .all()
    .map((row) => row.source);
  const webhooks = loadWebhooks(config.webhooksConfigPath).webhooks.keys();
  return {
    managed: managedRoutines(config),
    routines,
    timers: withTitles(db, timers),
    eventSources: [...new Set(["email", "plugin", ...webhooks, ...seen])].filter(canTrigger),
  };
}

export function getRoutineHistory(db: Db, name: string): RoutineRunRow[] {
  return listRoutineHistory(db, name).map((row) => ({
    eventId: row.event_id,
    sessionKey: row.session_key,
    status: row.status,
    attempts: row.attempts,
    error: row.last_error,
    outcome: row.outcome,
    createdAt: row.created_at,
  }));
}

/** A routine as the UI reads it. */
export function routineView(routine: Routine): RoutineRow {
  return {
    name: routine.name,
    instruction: routine.instruction,
    timerId: routine.timer_id,
    dueAt: routine.due_at,
    trigger: readTrigger(routine.trigger_json),
    everySeconds: routine.every_s,
    cron: routine.cron,
    agent: routine.agent,
    skill: routine.skill,
    status: routine.status,
  };
}

function withLastRun(db: Db, routine: Routine): RoutineWithLastRun {
  if (routine.trigger_json !== null) {
    const last = listRoutineHistory(db, routine.name).find((run) => run.outcome !== null);
    return {
      ...routineView(routine),
      lastRun: last?.outcome ? { outcome: last.outcome, createdAt: last.created_at } : null,
    };
  }
  return {
    ...routineView(routine),
    lastRun:
      db
        .query<{ outcome: string; createdAt: string }, [string]>(
          `SELECT outcome, created_at AS createdAt FROM run_log WHERE session_key = ? ORDER BY id DESC LIMIT 1`,
        )
        .get(`routine:${routine.name}`) ?? null,
  };
}

/** Which text waits under a pending skill's name: approval goes by name, and the agent can propose another once one is rejected. */
export function pendingSkillVersion(config: Config, name: string): string {
  return createHash("sha256").update(readSkill(config.skillsPendingDir, name)).digest("hex");
}

export function listCatalog(config: Config): CatalogResponse {
  const problems: string[] = [];
  // One unreadable file must not hide every other agent.
  const onError = (file: string, error: unknown) => {
    problems.push(`${file}: ${errorMessage(error)}`);
  };
  const agents = [...loadAgents(config.agentsDir, onError).values()].map((agent) => ({
    name: agent.name,
    description: agent.description,
    tools: agent.tools ?? null,
    model: agent.model ?? null,
    maxTurns: agent.maxTurns ?? null,
    prompt: clip(agent.prompt, 4_000),
  }));
  const readSkillFile = (dir: string) => {
    try {
      return clip(readFileSync(path.join(dir, "SKILL.md"), "utf8"), 40_000);
    } catch {
      return "";
    }
  };
  const installed = scanSkills(config.skillsDir);
  problems.push(...installed.problems.map((item) => `skill ${item.name}: ${item.problem}`));
  const skills = installed.skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    content: readSkillFile(skill.dir),
  }));
  const pendingSkills = listSkills(config.skillsPendingDir).map((skill) => ({
    name: skill.name,
    description: skill.description,
    content: readSkillFile(skill.dir),
    untrusted: skillFromUntrusted(skill.dir),
    replaces: skillExists(config.skillsDir, skill.name),
    version: pendingSkillVersion(config, skill.name),
  }));
  return { agents, skills, pendingSkills, problems };
}

export function listMemoryFiles(memoryDir: string): MemoryFileRow[] {
  const root = path.resolve(memoryDir);
  const files: MemoryFileRow[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile()) {
        const stat = statSync(full);
        files.push({
          path: path.relative(root, full).split(path.sep).join("/"),
          bytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
        });
      }
    }
  };
  if (existsSync(root)) walk(root, 0);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function readMemory(memoryDir: string, relPath: string): MemoryFileResponse {
  try {
    const content = readMemoryFile(memoryDir, relPath);
    const editable = content.length <= MAX_MEMORY_FILE && !/^goals\//i.test(path.posix.normalize(relPath));
    return {
      path: relPath,
      content: clip(content, MAX_MEMORY_FILE),
      version: editable ? memoryVersion(content) : null,
    };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EISDIR")
      throw new InputError(`not a memory file: ${relPath}`);
    throw error;
  }
}

export function getUsage(db: Db, days: number): UsageResponse {
  const rows = getUsageReport(db, days);
  const totals = rows.reduce(
    (sum, row) => ({
      runs: sum.runs + row.runs,
      tokensIn: sum.tokensIn + row.tokensIn,
      tokensOut: sum.tokensOut + row.tokensOut,
      costUsd: Math.round((sum.costUsd + row.costUsd) * 10_000) / 10_000,
    }),
    { runs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 },
  );
  return { days, rows, totals };
}

export function getPolicyView(config: Config): PolicyView {
  const custom = existsSync(config.policyPath);
  try {
    return { path: config.policyPath, custom, policy: loadPolicy(config.policyPath), error: null };
  } catch (error) {
    return { path: config.policyPath, custom, policy: null, error: errorMessage(error) };
  }
}

export function getSecretsView(config: Config, db: Db, broker?: SecretBroker): SecretsView {
  let error: string | null = null;
  let catalog: JsonObject[] = [];
  try {
    const loaded = loadSecretCatalog(config.secretsPath);
    if (loaded.problems.length > 0) error = loaded.problems.join("\n");
    catalog = [...loaded.catalog.values()].map((spec) => ({
      name: spec.name,
      ref: spec.ref,
      description: spec.description,
      approval: spec.approval,
      trustOutput: spec.trustOutput,
      http: spec.http
        ? {
            urls: spec.http.urls,
            methods: spec.http.methods,
            header: spec.http.header,
            returnBody: spec.http.returnBody,
          }
        : null,
      command: spec.command ?? null,
      browser: spec.browser ?? null,
    }));
  } catch (err) {
    error = errorMessage(err);
  }
  return {
    path: config.secretsPath,
    onePassword: broker?.onePassword ?? false,
    catalog,
    error,
    audit: withTitles(db, listSecretAccess(db, 100)),
    vault: listVault(db).map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      label: entry.label,
      version: entry.version,
      status: entry.status,
      expiresAt: entry.expiresAt,
      keyId: entry.keyId,
    })),
  };
}

export function getWalletView(db: Db, account = inboxAccount("default")): WalletView {
  return walletView(db, account);
}

export function listEvents(
  db: Db,
  { status, q }: { status?: string | undefined; q?: string | undefined },
  limit = 100,
  cursor?: string,
): Page<EventRow> {
  const statuses: readonly string[] = ["pending", "running", "done", "failed", "dead"];
  const filter = status && statuses.includes(status) ? status : undefined;
  // Between tries an event is pending again, with the error of the last one.
  const shown = "CASE WHEN status = 'pending' AND last_error IS NOT NULL THEN 'failed' ELSE status END";
  const before = idCursor(cursor);
  const text = q === undefined ? undefined : anywhere(q);
  const where = [
    ...(filter ? [`${shown} = ?`] : []),
    ...(before !== undefined ? ["id < ?"] : []),
    ...(text !== undefined
      ? [
          `(${["payload", "source", "session_key", "last_error"].map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`,
        ]
      : []),
  ];
  const rows = db
    .query<Omit<EventRow, "title">, (string | number)[]>(
      `SELECT id, source, source_id AS sourceId, session_key AS sessionKey, ${shown} AS status, attempts,
            max_attempts AS maxAttempts, last_error AS lastError, created_at AS createdAt,
            updated_at AS updatedAt, substr(payload, 1, 1200) AS payload
     FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
    )
    .all(
      ...(filter ? [filter] : []),
      ...(before !== undefined ? [before] : []),
      ...(q !== undefined && text !== undefined ? [anywhereInJson(q), text, text, text] : []),
      limit + 1,
    );
  return page(withTitles(db, rows), limit, (row) => String(row.id));
}

export function listOutbox(db: Db, limit = 100, cursor?: string, search?: string): Page<OutboxRow> {
  const before = idCursor(cursor);
  const text = search === undefined ? undefined : anywhere(search);
  const where = [
    ...(before !== undefined ? ["id < ?"] : []),
    ...(text !== undefined
      ? ["(body LIKE ? ESCAPE '\\' OR channel LIKE ? ESCAPE '\\' OR json_extract(meta, '$.error') LIKE ? ESCAPE '\\')"]
      : []),
  ];
  const rows = db
    .query<OutboxRow, (string | number)[]>(
      `SELECT id, channel, CASE WHEN json_extract(meta, '$.uncertain') THEN 'uncertain' ELSE status END AS status,
            attempts, substr(body, 1, 2000) AS body,
            CASE WHEN status = 'sent' THEN NULL ELSE substr(json_extract(meta, '$.error'), 1, 500) END AS error, created_at AS createdAt, sent_at AS sentAt
     FROM outbox ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
    )
    .all(...(before !== undefined ? [before] : []), ...(text !== undefined ? [text, text, text] : []), limit + 1);
  return page(rows, limit, (row) => String(row.id));
}

/** Goals for the Goals view, with the heartbeat routine that advances them. */
export function getGoalsView(db: Db, config: Config): GoalsResponse {
  const routine = listRoutines(db).find((item) => item.name === HEARTBEAT_ROUTINE);
  return {
    goals: listGoals(config.memoryDir),
    maxActive: MAX_ACTIVE_GOALS,
    heartbeat: { cron: config.heartbeatCron ?? null, routine: routine ? withLastRun(db, routine) : null },
  };
}

/** The outreach budget as offer_help sees it, and the offers made so far. */
export function getOutreachView(db: Db, config: Config, now: Date = new Date(), inboxId = "default"): OutreachResponse {
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const sentLast24h =
    db
      .query<{ c: number }, [string, string]>("SELECT COUNT(*) AS c FROM offers WHERE inbox_id = ? AND created_at > ?")
      .get(inboxId, dayAgo)?.c ?? 0;
  return {
    state: outreachState(db, config, now, { inboxId }),
    config: {
      maxPerDay: config.outreachMaxPerDay,
      hours: { start: config.outreachHours.start, end: config.outreachHours.end },
      backoffDays: config.outreachBackoffDays,
    },
    sentLast24h,
    offers: listOffers(db, 50, inboxId).map((offer) => ({
      id: offer.id,
      topic: offer.topic,
      message: offer.message,
      status: offer.status,
      createdAt: offer.created_at,
      resolvedAt: offer.resolved_at,
    })),
  };
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value;
}
