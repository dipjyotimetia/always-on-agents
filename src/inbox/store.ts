import type { Db } from "../core/db.js";
import { nowIso, withTransaction } from "../core/db.js";
import { asRecord, stringField, tryParseJson } from "../util/json.js";
import { countIncident, currentTraceParent } from "../ops/telemetry.js";

export type EventStatus = "pending" | "running" | "done" | "failed" | "dead";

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
  next_attempt_at: string | null;
  last_error: string | null;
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

export function insertEvent(
  db: Db,
  input: InsertEventInput,
): { inserted: boolean; event: InboxEvent | null } {
  const inboxId = input.inboxId ?? "default";
  const payload =
    typeof input.payload === "string" ? input.payload : JSON.stringify(input.payload);

  const result = db
    .prepare(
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
      input.traceParent === undefined ? currentTraceParent() ?? null : input.traceParent,
    );

  if (result.changes === 0) {
    const existing = db
      .prepare<InboxEvent, [string, string, string]>(
        `SELECT * FROM events WHERE inbox_id = ? AND source = ? AND source_id = ?`,
      )
      .get(inboxId, input.source, input.sourceId);
    return { inserted: false, event: existing };
  }

  const event = db
    .prepare<InboxEvent, [string, string, string]>(
      `SELECT * FROM events WHERE inbox_id = ? AND source = ? AND source_id = ?`,
    )
    .get(inboxId, input.source, input.sourceId);
  return { inserted: true, event };
}

/** Reclaim stale running events into pending with backoff, or dead-letter. */
export function reclaimStaleRunning(db: Db, inboxId: string): number {
  return withTransaction(db, () => {
    const now = nowIso();
    const stale = db
      .prepare<InboxEvent, [string]>(
        `SELECT * FROM events WHERE inbox_id = ? AND status = 'running'`,
      )
      .all(inboxId);

    let n = 0;
    for (const event of stale) {
      if (event.attempts >= event.max_attempts) {
        db.prepare(
          `UPDATE events
           SET status = 'dead',
               last_error = COALESCE(last_error, 'exceeded max attempts'),
               updated_at = ?
           WHERE id = ?`,
        ).run(now, event.id);
        reportDeadTask(db, event, "exceeded max attempts");
        countIncident("aoa.events.dead_lettered", { source: event.source });
      } else {
        // Crash reclaim is immediate; soft-fail backoff is applied in markEventsFailed.
        db.prepare(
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
export function claimPendingBatch(
  db: Db,
  inboxId: string,
  limit = 50,
): InboxEvent[] {
  return withTransaction(db, () => {
    const now = nowIso();
    const pending = db
      .prepare<InboxEvent, [string, string, number]>(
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
    db.prepare(
      `UPDATE events
       SET status = 'running',
           attempts = attempts + 1,
           updated_at = ?
       WHERE id IN (${placeholders})`,
    ).run(now, ...ids);

    return db
      .prepare<InboxEvent, number[]>(`SELECT * FROM events WHERE id IN (${placeholders}) ORDER BY created_at ASC, id ASC`)
      .all(...ids);
  });
}

export function markEventsDone(db: Db, ids: number[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  db.prepare(
    `UPDATE events SET status = 'done', updated_at = ?, next_attempt_at = NULL
     WHERE id IN (${placeholders})`,
  ).run(nowIso(), ...ids);
}

/** Soft-fail with backoff; dead-letter after max attempts. */
export function markEventsFailed(db: Db, ids: number[], error: string): void {
  if (ids.length === 0) return;
  const now = nowIso();
  for (const id of ids) {
    const row = db.prepare<InboxEvent, [number]>(`SELECT * FROM events WHERE id = ?`).get(id);
    if (!row) continue;
    if (row.attempts >= row.max_attempts) {
      db.prepare(
        `UPDATE events
         SET status = 'dead', last_error = ?, updated_at = ?, next_attempt_at = NULL
         WHERE id = ?`,
      ).run(error, now, id);
      reportDeadTask(db, row, error);
      countIncident("aoa.events.dead_lettered", { source: row.source });
    } else {
      const backoffSec = Math.min(300, 2 ** row.attempts);
      const next = new Date(Date.now() + backoffSec * 1000).toISOString();
      db.prepare(
        `UPDATE events
         SET status = 'pending',
             last_error = ?,
             next_attempt_at = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(error, next, now, id);
    }
  }
}

export function reopenDead(db: Db, id: number): boolean {
  return db.prepare(
    `UPDATE events
     SET status = 'pending', attempts = 0, next_attempt_at = NULL,
         last_error = NULL, updated_at = ?
     WHERE id = ? AND status = 'dead'`,
  ).run(nowIso(), id).changes > 0;
}

export function countByStatus(db: Db, inboxId: string): Record<string, number> {
  const rows = db
    .prepare<{ status: string; c: number }, [string]>(
      `SELECT status, COUNT(*) AS c FROM events WHERE inbox_id = ? GROUP BY status`,
    )
    .all(inboxId);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.status] = Number(r.c);
  return out;
}

export function groupBySessionKey(events: InboxEvent[]): Map<string, InboxEvent[]> {
  const groups = new Map<string, InboxEvent[]>();
  for (const event of events) {
    const key = event.session_key ?? `ephemeral:${event.id}`;
    const list = groups.get(key) ?? [];
    list.push(event);
    groups.set(key, list);
  }
  return groups;
}

/**
 * When a background task's event dies, tell the parent session so it does not
 * wait forever for a report.
 */
function reportDeadTask(db: Db, event: InboxEvent, error: string): void {
  if (event.source !== "task") return;
  const payload = asRecord(tryParseJson(event.payload));
  if (!payload) return;
  const parentSessionKey = stringField(payload, "parentSessionKey");
  if (parentSessionKey === undefined) return;
  const { taskId, agent, goal, tainted } = payload;
  insertEvent(db, {
    inboxId: event.inbox_id,
    source: "task_result",
    sourceId: String(taskId ?? event.id),
    sessionKey: parentSessionKey,
    payload: {
      type: "task_result", taskId, agent: agent ?? "general", goal,
      outcome: "error", report: `the task failed and was dead-lettered: ${error.slice(0, 2000)}`,
      tainted: tainted === true,
    },
  });
}

/** The event that started a background task session, for runs resumed after an approval. */
export function findTaskEvent(db: Db, inboxId: string, sessionKey: string): InboxEvent | undefined {
  if (!sessionKey.startsWith("task:")) return undefined;
  return db.query<InboxEvent, [string, string]>(
    "SELECT * FROM events WHERE inbox_id = ? AND session_key = ? AND source = 'task' ORDER BY id LIMIT 1",
  ).get(inboxId, sessionKey) ?? undefined;
}

/**
 * Claim the ready events of one session that no worker slot is running. A
 * session with an event waiting out a retry backoff is skipped, so its later
 * events never overtake the failed one.
 */
export function claimSessionBatch(
  db: Db, inboxId: string, busy: ReadonlySet<string>, limit = 50,
): { sessionKey: string; events: InboxEvent[] } | undefined {
  return withTransaction(db, () => {
    const now = nowIso();
    // Busy sessions are excluded in SQL: filtering them after the LIMIT let one
    // session with a long backlog hide every other session from the claim.
    const candidates = db.query<InboxEvent, [string, string, string]>(
      `SELECT * FROM events e
       WHERE inbox_id = ?1 AND status = 'pending'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?2)
         AND (session_key IS NULL OR session_key NOT IN (SELECT value FROM json_each(?3)))
         AND (session_key IS NULL OR NOT EXISTS (
           SELECT 1 FROM events b WHERE b.inbox_id = e.inbox_id AND b.session_key = e.session_key
             AND b.status = 'pending' AND b.next_attempt_at > ?2 AND b.id < e.id))
       ORDER BY created_at ASC, id ASC LIMIT 200`,
    ).all(inboxId, now, JSON.stringify([...busy]));
    const first = candidates.find((event) => !busy.has(event.session_key ?? `ephemeral:${event.id}`));
    if (!first) return undefined;
    const sessionKey = first.session_key ?? `ephemeral:${first.id}`;
    const events = first.session_key === null ? [first] : db.query<InboxEvent, [string, string, string, number]>(
      `SELECT * FROM events WHERE inbox_id = ? AND session_key = ? AND status = 'pending'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(inboxId, first.session_key, now, limit);
    const mark = db.prepare("UPDATE events SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?");
    for (const event of events) mark.run(now, event.id);
    return {
      sessionKey,
      events: events.map((event) => ({ ...event, status: "running" as const, attempts: event.attempts + 1 })),
    };
  });
}
