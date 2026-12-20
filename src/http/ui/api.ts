import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { loadAgents } from "../../agent/custom-agents.js";
import { listSkills } from "../../memory/skills.js";
import { readMemoryFile } from "../../memory/store.js";
import { getUsageReport } from "../../ops/metrics.js";
import { loadPolicy } from "../../policy/policy.js";
import { listSecretAccess, type SecretBroker } from "../../secrets/broker.js";
import { listVault } from "../../vault/store.js";
import { inboxAccount, walletView } from "../../wallet/ledger.js";
import { loadSecretCatalog } from "../../secrets/catalog.js";
import { listRoutines } from "../../timers/routines.js";
import { errorMessage } from "../../util/errors.js";
import { traceUrl } from "../../ops/telemetry.js";
import { asRecord, stringField, tryParseJson, type JsonObject } from "../../util/json.js";
import { HEARTBEAT_ROUTINE } from "../../agent/heartbeat.js";
import { listGoals, MAX_ACTIVE_GOALS } from "../../memory/goals.js";
import { listOffers, outreachState } from "../../outbox/offers.js";
import type {
  ApprovalRow, CatalogResponse, EventRow, GoalsResponse, MemoryFileResponse, MemoryFileRow, OutboxRow, OutreachResponse,
  PolicyView, RoutineWithLastRun, SchedulesResponse, SecretsView, SessionDetail, SessionEventRow, SessionListRow,
  SessionRunRow, TimerRow, TranscriptEntry, UsageResponse, WalletView,
} from "./types.js";

export type {
  ApprovalRow, EventRow, OutboxRow, SessionEventRow, SessionListRow, SessionRunRow, TimerRow, TranscriptEntry,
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

export function listSessions(db: Db, limit = 200): SessionListRow[] {
  return db.query<SessionListRow, [number]>(
    `SELECT s.session_key AS sessionKey, s.inbox_id AS inboxId, s.status, s.tainted, s.updated_at AS updatedAt,
            substr(COALESCE(s.compact_summary, ''), 1, 240) AS summary,
            CASE WHEN json_valid(s.transcript_json) THEN json_array_length(s.transcript_json) ELSE 0 END AS messages,
            (SELECT COUNT(*) FROM run_log r WHERE r.session_key = s.session_key AND r.inbox_id = s.inbox_id) AS runs,
            (SELECT ROUND(COALESCE(SUM(cost_usd), 0), 4) FROM run_log r
              WHERE r.session_key = s.session_key AND r.inbox_id = s.inbox_id) AS costUsd,
            (SELECT outcome FROM run_log r WHERE r.session_key = s.session_key AND r.inbox_id = s.inbox_id
              ORDER BY r.id DESC LIMIT 1) AS lastOutcome,
            (SELECT COUNT(*) FROM deferred_calls d WHERE d.session_key = s.session_key AND d.status = 'pending') AS pendingApprovals
     FROM sessions s ORDER BY s.updated_at DESC LIMIT ?`,
  ).all(limit);
}

export function getSessionDetail(
  db: Db, sessionKey: string, traceUrlTemplate?: string,
): SessionDetail | undefined {
  const row = db.query<SessionRow, [string]>(
    `SELECT session_key, inbox_id, status, tainted, updated_at, compact_summary, transcript_json, sdk_session_id
     FROM sessions WHERE session_key = ? ORDER BY updated_at DESC LIMIT 1`,
  ).get(sessionKey);
  const runs: SessionRunRow[] = db.query<Omit<SessionRunRow, "traceUrl">, [string]>(
    `SELECT id, outcome, silence_reason AS silenceReason, tokens_in AS tokensIn, tokens_out AS tokensOut,
            cost_usd AS costUsd, agent, created_at AS createdAt, trace_id AS traceId
     FROM run_log WHERE session_key = ? ORDER BY id DESC LIMIT 30`,
  ).all(sessionKey).map((run) => ({ ...run, traceUrl: traceUrl(traceUrlTemplate, run.traceId) }));
  const events = db.query<SessionEventRow, [string]>(
    `SELECT id, source, status, attempts, last_error AS lastError, created_at AS createdAt,
            substr(payload, 1, 2000) AS payload
     FROM events WHERE session_key = ? ORDER BY id DESC LIMIT 30`,
  ).all(sessionKey);
  if (!row && runs.length === 0 && events.length === 0) return undefined;
  return {
    sessionKey,
    inboxId: row?.inbox_id ?? "default",
    status: row?.status ?? "open",
    tainted: Boolean(row?.tainted),
    updatedAt: row?.updated_at ?? null,
    summary: row?.compact_summary ?? null,
    engine: row?.sdk_session_id ? "claude-agent-sdk" : "native",
    // The system prompt is rebuilt every run and is long; the UI does not need it.
    transcript: row ? readTranscript(row.transcript_json) : [],
    runs,
    events,
  };
}

export function listApprovals(db: Db, limit = 100, pendingOnly = false): ApprovalRow[] {
  return db.query<ApprovalRow, [number]>(
    `SELECT id, session_key AS sessionKey, tool_name AS toolName, arguments_json AS arguments, status,
            created_at AS createdAt, expires_at AS expiresAt, resolved_at AS resolvedAt,
            executed_at AS executedAt, substr(COALESCE(result_json, ''), 1, 2000) AS result
     FROM deferred_calls ${pendingOnly ? "WHERE status = 'pending'" : ""}
     ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT ?`,
  ).all(pendingOnly ? -1 : limit);
}

export function listSchedules(db: Db): SchedulesResponse {
  const timers = db.query<TimerRow, []>(
    `SELECT t.id, t.kind, t.due_at AS dueAt, t.every_s AS everySeconds, t.cron, t.status,
            t.session_key AS sessionKey, substr(t.payload, 1, 600) AS payload, t.updated_at AS updatedAt
     FROM timers t LEFT JOIN routines r ON r.timer_id = t.id
     WHERE r.name IS NULL AND t.status = 'active'
     ORDER BY t.due_at ASC LIMIT 100`,
  ).all();
  const routines = listRoutines(db).map((routine) => withLastRun(db, routine));
  return { routines, timers };
}

function withLastRun(db: Db, routine: ReturnType<typeof listRoutines>[number]): RoutineWithLastRun {
  return {
    ...routine,
    lastRun: db.query<{ outcome: string; created_at: string }, [string]>(
      `SELECT outcome, created_at FROM run_log WHERE session_key = ? ORDER BY id DESC LIMIT 1`,
    ).get(`routine:${routine.name}`) ?? null,
  };
}

export function listCatalog(config: Config): CatalogResponse {
  const agents = [...loadAgents(config.agentsDir).values()].map((agent) => ({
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
  const skills = listSkills(config.skillsDir).map((skill) => ({
    name: skill.name, description: skill.description, content: readSkillFile(skill.dir),
  }));
  const pendingSkills = listSkills(config.skillsPendingDir).map((skill) => ({
    name: skill.name, description: skill.description, content: readSkillFile(skill.dir),
  }));
  return { agents, skills, pendingSkills };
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
  return { path: relPath, content: clip(readMemoryFile(memoryDir, relPath), 200_000) };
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
    catalog = [...loadSecretCatalog(config.secretsPath).values()].map((spec) => ({
      name: spec.name, ref: spec.ref, description: spec.description, approval: spec.approval,
      trustOutput: spec.trustOutput,
      http: spec.http ? { urls: spec.http.urls, methods: spec.http.methods, header: spec.http.header, returnBody: spec.http.returnBody } : null,
      command: spec.command ?? null,
    }));
  } catch (err) {
    error = errorMessage(err);
  }
  return {
    path: config.secretsPath,
    onePassword: broker?.onePassword ?? false,
    catalog,
    error,
    audit: listSecretAccess(db, 100),
    vault: listVault(db).map((entry) => ({
      name: entry.name, kind: entry.kind, label: entry.label, version: entry.version,
      status: entry.status, expiresAt: entry.expiresAt, keyId: entry.keyId,
    })),
  };
}

export function getWalletView(db: Db, account = inboxAccount("default")): WalletView {
  return walletView(db, account);
}

export function listEvents(db: Db, status: string | undefined, limit = 100): EventRow[] {
  const statuses: readonly string[] = ["pending", "running", "done", "failed", "dead"];
  const filter = status && statuses.includes(status) ? status : undefined;
  return db.query<EventRow, (string | number)[]>(
    `SELECT id, source, source_id AS sourceId, session_key AS sessionKey, status, attempts,
            max_attempts AS maxAttempts, last_error AS lastError, created_at AS createdAt,
            updated_at AS updatedAt, substr(payload, 1, 1200) AS payload
     FROM events ${filter ? "WHERE status = ?" : ""} ORDER BY id DESC LIMIT ?`,
  ).all(...(filter ? [filter, limit] : [limit]));
}

export function listOutbox(db: Db, limit = 100): OutboxRow[] {
  return db.query<OutboxRow, [number]>(
    `SELECT id, channel, CASE WHEN json_extract(meta, '$.uncertain') THEN 'uncertain' ELSE status END AS status,
            attempts, substr(body, 1, 2000) AS body, created_at AS createdAt, sent_at AS sentAt
     FROM outbox ORDER BY id DESC LIMIT ?`,
  ).all(limit);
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
  const sentLast24h = db.query<{ c: number }, [string, string]>(
    "SELECT COUNT(*) AS c FROM offers WHERE inbox_id = ? AND created_at > ?",
  ).get(inboxId, dayAgo)?.c ?? 0;
  return {
    state: outreachState(db, config, now, { inboxId }),
    config: {
      maxPerDay: config.outreachMaxPerDay,
      hours: { start: config.outreachHours.start, end: config.outreachHours.end },
      backoffDays: config.outreachBackoffDays,
    },
    sentLast24h,
    offers: listOffers(db, 50, inboxId),
  };
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value;
}
