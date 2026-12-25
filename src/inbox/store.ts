import { type Db, isSessionTainted, nowIso, withTransaction } from "../core/db.js";
import { enqueueOutbox } from "../outbox/store.js";
import type { FailureKind } from "../util/failures.js";
import { asRecord, stringField, tryParseJson, textOf } from "../util/json.js";
import { routineForEvent, type TriggeredRun } from "../timers/triggers.js";
import { log } from "../ops/log.js";
import { countIncident } from "../ops/telemetry/metrics.js";
import { currentTraceParent } from "../ops/telemetry/spans.js";

export type EventStatus = "pending" | "running" | "done" | "failed" | "dead";

/** Event sources that carry the operator's own words. */
export const OPERATOR_SOURCES = ["chat", "cli", "operator"] as const;

/** What somebody waits for: the operator's own words, and what follows their decision on an approval. */
const URGENT_SOURCES: readonly string[] = [...OPERATOR_SOURCES, "approval"];
const URGENT_SQL = `source IN (${URGENT_SOURCES.map((source) => `'${source}'`).join(", ")})`;

export type InboxEvent = {
  id: number;
  inbox_id: string;
  source: string;
  source_id: string;
  session_key: string | null;
  payload: string;
  status: EventStatus;
  attempts: number;
  max_attempts: number;
  /** Attempts lost to an outage; they do not count toward max_attempts. */
  outage_attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  /** The routine this event started, when one matches it (src/timers/triggers.ts). */
  routine: string | null;
  created_at: string;
  updated_at: string;
  /** W3C traceparent of the request or run that queued the event, when telemetry was on. */
  trace_parent?: string | null;
};

export type InsertEventInput = {
  inboxId?: string;
  source: string;
  sourceId: string;
  sessionKey?: string | null;
  payload: unknown;
  maxAttempts?: number;
  /** Defaults to the active span, so a run can link back to what queued its event. */
  traceParent?: string | null;
};

export function insertEvent(db: Db, input: InsertEventInput): { inserted: boolean; event: InboxEvent | null } {
  const inboxId = input.inboxId ?? "default";
  const payload = typeof input.payload === "string" ? input.payload : JSON.stringify(input.payload);
  return withTransaction(db, () => insertInboxEvent(db, input, inboxId, payload));
}

function insertInboxEvent(
  db: Db,
  input: InsertEventInput,
  inboxId: string,
  payload: string,
): { inserted: boolean; event: InboxEvent | null } {
  const result = db
    .query(
      `INSERT OR IGNORE INTO events
        (inbox_id, source, source_id, session_key, payload, max_attempts, trace_parent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      inboxId,
      input.source,
      input.sourceId,
      input.sessionKey ?? null,
      payload,
      input.maxAttempts ?? 3,
      input.traceParent === undefined ? (currentTraceParent() ?? null) : input.traceParent,
    );

  if (result.changes === 0) {
    const existing = db
      .query<InboxEvent, [string, string, string]>(
        `SELECT * FROM events WHERE inbox_id = ? AND source = ? AND source_id = ?`,
      )
      .get(inboxId, input.source, input.sourceId);
    return { inserted: false, event: existing };
  }

  const id = Number(result.lastInsertRowid);
  const started = routineForEvent(db, { source: input.source, payload: tryParseJson(payload) });
  if (started) startRoutine(db, inboxId, id, started);
  return { inserted: true, event: db.query<InboxEvent, [number]>("SELECT * FROM events WHERE id = ?").get(id) };
}

/** Hand a new event to the routine it started, now or when the routine's hourly limit allows. */
function startRoutine(db: Db, inboxId: string, id: number, run: TriggeredRun): void {
  if (run.accepted) {
    db.query("UPDATE events SET routine = ?, routine_at = ?, next_attempt_at = ? WHERE id = ?").run(
      run.routine,
      run.at,
      run.at > nowIso() ? run.at : null,
      id,
    );
    return;
  }
  // Without routine_at it does not count toward the limit. It can be retried from Logs.
  db.query("UPDATE events SET routine = ?, status = 'dead', last_error = ? WHERE id = ?").run(
    run.routine,
    `routine ${run.routine} already has a day of runs waiting for its hourly limit`,
    id,
  );
  enqueueOutbox(db, {
    inboxId,
    channel: "notification",
    body:
      `Routine ${run.routine} gets more events than its hourly limit allows, so I set new ones aside. ` +
      "They are under dead events in Logs. Narrow what starts it, or raise its limit.",
    idempotencyKey: `routine-flood:${run.routine}:${nowIso().slice(0, 10)}`,
  });
}

/** Reclaim stale running events into pending with backoff, or dead-letter. */
export function reclaimStaleRunning(db: Db, inboxId: string): number {
  return withTransaction(db, () => {
    const now = nowIso();
    const stale = db
      .query<InboxEvent, [string]>(`SELECT * FROM events WHERE inbox_id = ? AND status = 'running'`)
      .all(inboxId);

    let n = 0;
    for (const event of stale) {
      if (event.attempts >= event.max_attempts) {
        db.query(
          `UPDATE events
           SET status = 'dead',
               last_error = COALESCE(last_error, 'exceeded max attempts'),
               updated_at = ?
           WHERE id = ?`,
        ).run(now, event.id);
        reportDead(db, event, "the runtime stopped during every attempt");
        countIncident("nightporter.events.dead_lettered", { source: event.source });
      } else {
        // Crash reclaim is immediate; soft-fail backoff is applied in markEventsFailed.
        db.query(
          `UPDATE events
           SET status = 'pending',
               next_attempt_at = NULL,
               last_error = 'reclaimed after worker crash',
               updated_at = ?
           WHERE id = ?`,
        ).run(now, event.id);
      }
      n += 1;
    }
    return n;
  });
}

/**
 * Atomically claim a batch of ready pending events (BEGIN IMMEDIATE).
 * Increments attempts on claim.
 */
export function claimPendingBatch(db: Db, inboxId: string, limit = 50): InboxEvent[] {
  return withTransaction(db, () => {
    const now = nowIso();
    const pending = db
      .query<InboxEvent, [string, string, number]>(
        `SELECT * FROM events
         WHERE inbox_id = ?
           AND status = 'pending'
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .all(inboxId, now, limit);

    if (pending.length === 0) return [];

    const ids = pending.map((e) => e.id);
    const placeholders = ids.map(() => "?").join(",");
    db.query(
      `UPDATE events
       SET status = 'running',
           attempts = attempts + 1,
           updated_at = ?
       WHERE id IN (${placeholders})`,
    ).run(now, ...ids);

    return db
      .query<InboxEvent, number[]>(`SELECT * FROM events WHERE id IN (${placeholders}) ORDER BY created_at ASC, id ASC`)
      .all(...ids);
  });
}

/** Put a claimed event back in the queue as if this attempt had not been made. */
export function releaseEvent(db: Db, id: number, reason: string | null): void {
  db.query(
    "UPDATE events SET status = 'pending', attempts = attempts - 1, last_error = COALESCE(?, last_error) WHERE id = ? AND status = 'running'",
  ).run(reason, id);
}

export function markEventsDone(db: Db, ids: number[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  db.query(
    `UPDATE events SET status = 'done', updated_at = ?, next_attempt_at = NULL
     WHERE id IN (${placeholders})`,
  ).run(nowIso(), ...ids);
}

/** Retries during an outage: 15 s doubling to 15 minutes, for about six hours. */
const OUTAGE_ATTEMPTS = 30;
const outageBackoffSec = (attempt: number) => Math.min(900, 15 * 2 ** (attempt - 1));
/** Outage retries before the operator hears about it, about a minute in. */
const OUTAGE_NOTICE_AT = 3;

/**
 * Put failed events back with backoff, or dead-letter them. An outage has its
 * own long schedule and does not use up the event's attempts; a terminal
 * failure is not retried. Whoever waits for the event hears when it is dead.
 */
export function markEventsFailed(db: Db, ids: number[], error: string, kind: FailureKind = "error"): void {
  if (ids.length === 0) return;
  const now = nowIso();
  const retry = (row: InboxEvent, seconds: number, attempts: number, outages: number) =>
    db
      .query(
        `UPDATE events
     SET status = 'pending', last_error = ?, next_attempt_at = ?, attempts = ?, outage_attempts = ?, updated_at = ?
     WHERE id = ?`,
      )
      .run(error, new Date(Date.now() + seconds * 1000).toISOString(), attempts, outages, now, row.id);
  for (const id of ids) {
    const row = db.query<InboxEvent, [number]>(`SELECT * FROM events WHERE id = ?`).get(id);
    if (!row) continue;
    const outages = row.outage_attempts + 1;
    if (kind === "outage" && outages < OUTAGE_ATTEMPTS) {
      retry(row, outageBackoffSec(outages), Math.max(0, row.attempts - 1), outages);
      if (outages === OUTAGE_NOTICE_AT) reportOutage(db, row, error);
    } else if (kind === "error" && row.attempts < row.max_attempts) {
      retry(row, Math.min(300, 2 ** row.attempts), row.attempts, row.outage_attempts);
    } else {
      db.query(
        `UPDATE events
         SET status = 'dead', last_error = ?, updated_at = ?, next_attempt_at = NULL
         WHERE id = ?`,
      ).run(error, now, id);
      reportDead(db, row, error);
      log.error("event.dead", { event: id, source: row.source, attempts: row.attempts, error: error.slice(0, 300) });
      countIncident("nightporter.events.dead_lettered", { source: row.source });
    }
  }
}

export function reopenDead(db: Db, id: number): boolean {
  return (
    db
      .query(
        `UPDATE events
     SET status = 'pending', attempts = 0, outage_attempts = 0, next_attempt_at = NULL,
         last_error = NULL, updated_at = ?
     WHERE id = ? AND status = 'dead'`,
      )
      .run(nowIso(), id).changes > 0
  );
}

/** The operator changed how the agent reaches a model, so what waits out a failure of the old way can go now. */
export function retryOutages(db: Db): void {
  db.query(
    `UPDATE events SET next_attempt_at = NULL, updated_at = ?
     WHERE status = 'pending' AND outage_attempts > 0 AND next_attempt_at IS NOT NULL`,
  ).run(nowIso());
}

export function countByStatus(db: Db, inboxId: string): Record<string, number> {
  const rows = db
    .query<{ status: string; c: number }, [string]>(
      `SELECT status, COUNT(*) AS c FROM events WHERE inbox_id = ? GROUP BY status`,
    )
    .all(inboxId);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.status] = r.c;
  return out;
}

/** At most one notice a day that the model provider cannot be reached. */
function reportOutage(db: Db, event: InboxEvent, error: string): void {
  enqueueOutbox(db, {
    inboxId: event.inbox_id,
    channel: "notification",
    body: `I cannot reach the model provider right now (${error.slice(0, 200)}). Your messages are queued and I keep trying for about six hours.`,
    meta: { sessionKey: event.session_key },
    idempotencyKey: `outage:${nowIso().slice(0, 10)}`,
  });
}

const BUDGET_STOPS = {
  wallet: "New work is queued, but the spend wallet cannot cover another run. I start again once you add funds.",
  "daily limit":
    "New work is queued, but today's run or token limit is used up. I start again at midnight UTC, or sooner if you raise MAX_RUNS_PER_DAY or MAX_TOKENS_PER_DAY.",
  "background share":
    "Background work has used its share of today's run or token limit, so it waits until midnight UTC. The rest is kept for you: I still answer your messages. OPERATOR_RESERVE_PERCENT sets how much that is.",
  "hourly limit":
    "Background work has used its tokens for this hour, so it waits for up to an hour. I still answer your messages. If you did not expect this, something may be running in a loop: Usage and Sessions in the control UI show what ran. MAX_BACKGROUND_TOKENS_PER_HOUR sets the limit. I tell you this at most once a day.",
};

/** Tells the operator, once per UTC day, that queued work is waiting for the daily limits or the wallet. */
export function reportBudgetStop(db: Db, inboxId: string, reason: keyof typeof BUDGET_STOPS): void {
  const waiting = db
    .query<{ found: number }, [string]>(
      `SELECT 1 AS found FROM events WHERE inbox_id = ? AND status = 'pending'
       ${reason === "background share" || reason === "hourly limit" ? `AND NOT ${URGENT_SQL}` : ""} LIMIT 1`,
    )
    .get(inboxId);
  if (!waiting) return;
  enqueueOutbox(db, {
    inboxId,
    channel: "notification",
    body: BUDGET_STOPS[reason],
    idempotencyKey: `budget:${reason}:${nowIso().slice(0, 10)}`,
  });
}

/**
 * An event that will not be tried again must not end in silence. A background
 * task tells the session that started it; anything else tells the operator.
 */
function reportDead(db: Db, event: InboxEvent, error: string): void {
  // A task also dies on what resumes it, such as an approval or a follow-up.
  const task = event.source === "task" ? event : findTaskEvent(db, event.inbox_id, event.session_key ?? "");
  const payload = asRecord(tryParseJson(task?.payload ?? "")) ?? {};
  const parentSessionKey = stringField(payload, "parentSessionKey");
  if (parentSessionKey === undefined) {
    enqueueOutbox(db, {
      inboxId: event.inbox_id,
      channel: "notification",
      body:
        `I could not handle ${describeEvent(event)} and stopped trying: ${error.slice(0, 300)}\n` +
        `Retry it from Logs in the control UI (event ${event.id}).`,
      meta: { sessionKey: event.session_key, eventId: event.id },
      idempotencyKey: `dead:${event.id}:${nowIso()}`,
    });
    return;
  }
  const { taskId, agent, goal, tainted } = payload;
  insertEvent(db, {
    inboxId: event.inbox_id,
    source: "task_result",
    // Not the id of the report itself: a retried task that works must still deliver it.
    sourceId: `${textOf(taskId ?? event.id)}:dead:${nowIso()}`,
    sessionKey: parentSessionKey,
    payload: {
      type: "task_result",
      taskId,
      agent: agent ?? "general",
      goal,
      outcome: "error",
      report: `the task failed and was dead-lettered: ${error.slice(0, 2000)}`,
      // The task may have read untrusted content since it was started.
      tainted: tainted === true || isSessionTainted(db, event.inbox_id, event.session_key ?? ""),
    },
  });
}

function describeEvent(event: InboxEvent): string {
  switch (event.source) {
    case "chat":
    case "operator":
    case "cli":
      return "your message";
    case "email":
      return "an email";
    case "routine":
      return `a scheduled run (${event.session_key ?? "routine"})`;
    case "timer":
      return "a follow-up";
    case "approval":
      return "the result of an approval";
    case "task":
      return "a background task";
    case "task_result":
      return "a background task's report";
    default:
      return `an event from ${event.source.slice(0, 60)}`;
  }
}

/** The event that started a background task session, for runs resumed after an approval. */
export function findTaskEvent(db: Db, inboxId: string, sessionKey: string): InboxEvent | undefined {
  if (!sessionKey.startsWith("task:")) return undefined;
  return (
    db
      .query<InboxEvent, [string, string]>(
        "SELECT * FROM events WHERE inbox_id = ? AND session_key = ? AND source = 'task' ORDER BY id LIMIT 1",
      )
      .get(inboxId, sessionKey) ?? undefined
  );
}

export type SessionClaim = {
  sessionKey: string;
  events: InboxEvent[];
  /** The operator waits for something in it. */
  urgent: boolean;
};

/**
 * Claim the ready events of one session that no worker slot is running, up to the
 * first one that waits out a retry backoff, so later events never overtake it.
 * Sessions the operator waits for come first, and are the only ones with URGENT_ONLY.
 * Earlier events of such a session are claimed with it, since a session keeps its order.
 */
export function claimSessionBatch(
  db: Db,
  inboxId: string,
  busy: ReadonlySet<string>,
  { limit = 50, urgentOnly = false }: { limit?: number; urgentOnly?: boolean } = {},
): SessionClaim | undefined {
  return withTransaction(db, () => {
    const now = nowIso();
    // Busy sessions are excluded in SQL: filtering them after the LIMIT let one
    // session with a long backlog hide every other session from the claim.
    const candidates = db
      .query<InboxEvent & { held_id: number | null }, [string, string, string]>(
        // Each session's first event in backoff is found once, not again for every event after it.
        `WITH held AS MATERIALIZED (
         SELECT session_key AS held_key, MIN(id) AS held_id FROM events
         WHERE inbox_id = ?1 AND status = 'pending' AND next_attempt_at > ?2 AND session_key IS NOT NULL
           -- An event held back by its routine's hourly limit has not failed; the rest need not wait.
           AND NOT (routine IS NOT NULL AND attempts = 0 AND outage_attempts = 0)
         GROUP BY session_key)
       SELECT e.*, held_id FROM events e LEFT JOIN held ON held_key = e.session_key
       WHERE e.inbox_id = ?1 AND e.status = 'pending'
         AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= ?2)
         AND (e.session_key IS NULL OR e.session_key NOT IN (SELECT value FROM json_each(?3)))
         AND (held_id IS NULL OR held_id > e.id) ${urgentOnly ? `AND e.${URGENT_SQL}` : ""}
       ORDER BY e.${URGENT_SQL} DESC, e.created_at ASC, e.id ASC LIMIT 200`,
      )
      .all(inboxId, now, JSON.stringify([...busy]));
    const first = candidates.find((event) => !busy.has(event.session_key ?? `ephemeral:${event.id}`));
    if (!first) return undefined;
    const sessionKey = first.session_key ?? `ephemeral:${first.id}`;
    const ready =
      first.session_key === null
        ? [first]
        : db
            .query<InboxEvent, [string, string, string, number | null, number]>(
              `SELECT * FROM events WHERE inbox_id = ?1 AND session_key = ?2 AND status = 'pending'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?3) AND (?4 IS NULL OR id < ?4)
       ORDER BY created_at ASC, id ASC LIMIT ?5`,
            )
            .all(inboxId, first.session_key, now, first.held_id, limit);
    // What came after the operator's last message is not what they wait for.
    const last = urgentOnly ? ready.findLastIndex((event) => URGENT_SOURCES.includes(event.source)) : -1;
    const events = last === -1 ? ready : ready.slice(0, last + 1);
    const mark = db.query("UPDATE events SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?");
    for (const event of events) mark.run(now, event.id);
    return {
      sessionKey,
      urgent: URGENT_SOURCES.includes(first.source),
      events: events.map((event) => ({ ...event, status: "running" as const, attempts: event.attempts + 1 })),
    };
  });
}
