import { type Db, nowIso, withTransaction } from "../core/db.js";
import { recordOrEmpty, tryParseJson } from "../util/json.js";

export type OutboxMessage = {
  id: number;
  inbox_id: string;
  channel: string;
  body: string;
  meta: string;
  idempotency_key: string | null;
  status: "pending" | "sending" | "sent" | "failed" | "suppressed";
  attempts: number;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
};

export function enqueueOutbox(
  db: Db,
  opts: {
    inboxId?: string;
    channel?: string;
    body: string;
    meta?: Record<string, unknown>;
    idempotencyKey?: string;
  },
): OutboxMessage {
  const inboxId = opts.inboxId ?? "default";
  const key = opts.idempotencyKey ?? null;
  const result = db
    .query(
      `INSERT INTO outbox (inbox_id, channel, body, meta, idempotency_key)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(inbox_id, idempotency_key) DO NOTHING`,
    )
    .run(inboxId, opts.channel ?? "log", opts.body, JSON.stringify(opts.meta ?? {}), key);
  const row =
    result.changes === 0
      ? db
          .query<OutboxMessage, [string, string | null]>(
            "SELECT * FROM outbox WHERE inbox_id = ? AND idempotency_key = ?",
          )
          .get(inboxId, key)
      : db.query<OutboxMessage, [number]>(`SELECT * FROM outbox WHERE id = ?`).get(Number(result.lastInsertRowid));
  if (!row) throw new Error("outbox message missing after insert");
  return row;
}

/**
 * Pending messages with their conversation, and for each conversation its `head`: the oldest message whose
 * receiver could not be reached at the last try. A refused message holds back no other, and an email holds
 * back only later ones to the same people.
 */
const WAITING = `WITH waiting AS (
    SELECT id, attempts, updated_at, created_at,
      json_array(inbox_id, channel = 'external', json_extract(meta, '$.sessionKey'),
        json_extract(meta, '$.external.to')) AS conversation,
      attempts > 0 AND json_extract(meta, '$.refusals') IS NULL AS unreached
    FROM outbox WHERE status = 'pending'),
  heads AS (
    SELECT conversation, MIN(CASE WHEN unreached THEN id END) AS head, MAX(created_at) AS newest
    FROM waiting GROUP BY conversation)`;

/**
 * Atomically claim pending messages by moving them to `sending`. A conversation keeps its order: while
 * its receiver cannot be reached, later messages wait behind the oldest one. That one is tried again
 * when its pause is over, or once as soon as a newer message waits for it.
 */
export function claimPendingOutbox(db: Db, limit = 20): OutboxMessage[] {
  return withTransaction(db, () => {
    const pending = db
      .query<OutboxMessage, [number]>(
        `${WAITING}
         SELECT outbox.* FROM waiting JOIN heads USING (conversation) JOIN outbox USING (id)
         WHERE (head IS NULL OR id <= head)
           AND (waiting.attempts = 0
             OR julianday(waiting.updated_at) + (1 << MIN(waiting.attempts, 8)) / 86400.0 <= julianday('now')
             OR (id = head AND julianday(newest) > julianday(waiting.updated_at)))
         ORDER BY id ASC LIMIT ?`,
      )
      .all(limit);
    if (pending.length === 0) return [];

    const ids = pending.map((m) => m.id);
    const placeholders = ids.map(() => "?").join(",");
    const now = nowIso();
    db.query(
      `UPDATE outbox
       SET status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE id IN (${placeholders})`,
    ).run(now, ...ids);

    return db.query<OutboxMessage, number[]>(`SELECT * FROM outbox WHERE id IN (${placeholders})`).all(...ids);
  });
}

/** Reclaim stuck sending rows (dispatcher crash). */
export function reclaimStaleSending(db: Db, olderThanMs = 60_000): number {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  return markSendingUncertain(db, "Dispatcher stopped before delivery was recorded", cutoff);
}

export function finishOutboxAttempt(
  db: Db,
  row: OutboxMessage,
  result:
    | { type: "uncertain"; reason: string }
    | { type: "sent" }
    | { type: "suppressed"; reason: string }
    | { type: "failed"; reason: string; retry: boolean; refusals: number },
): boolean {
  const now = nowIso();
  const status =
    result.type === "uncertain" ? "failed" : result.type === "failed" && result.retry ? "pending" : result.type;
  // What went wrong at an earlier try is over.
  const { error: _error, refusals: _refusals, ...meta } = recordOrEmpty(tryParseJson(row.meta));
  if (result.type === "uncertain") Object.assign(meta, { uncertain: true, uncertainAt: now });
  if (result.type === "failed" && result.refusals > 0) Object.assign(meta, { refusals: result.refusals });
  const updated = db
    .query(
      `UPDATE outbox SET status = ?, updated_at = ?, sent_at = ?, meta = ?
     WHERE id = ? AND status = 'sending' AND attempts = ? AND updated_at = ?`,
    )
    .run(
      status,
      now,
      result.type === "sent" ? now : null,
      JSON.stringify(result.type === "sent" ? meta : { ...meta, error: result.reason }),
      row.id,
      row.attempts,
      row.updated_at,
    );
  return updated.changes === 1;
}

/** A lost acknowledgement needs reconciliation, both after a crash and on restore. */
export function markSendingUncertain(db: Db, reason: string, cutoff?: string): number {
  return withTransaction(db, () => {
    const rows = db
      .query<Pick<OutboxMessage, "id" | "meta">, [string | null, string | null]>(
        "SELECT id, meta FROM outbox WHERE status = 'sending' AND (? IS NULL OR updated_at < ?)",
      )
      .all(cutoff ?? null, cutoff ?? null);
    const now = nowIso();
    const update = db.query(
      "UPDATE outbox SET status = 'failed', updated_at = ?, meta = ? WHERE id = ? AND status = 'sending'",
    );
    for (const row of rows) {
      const meta = recordOrEmpty(tryParseJson(row.meta));
      update.run(now, JSON.stringify({ ...meta, uncertain: true, error: reason, uncertainAt: now }), row.id);
    }
    return rows.length;
  });
}

/** Settle a failed message. A plain retry cannot override an unknown delivery outcome. */
export function resolveDelivery(db: Db, id: number, decision: "retry" | "sent" | "missing"): boolean {
  return withTransaction(db, () => {
    const row = db
      .query<Pick<OutboxMessage, "meta">, [number]>("SELECT meta FROM outbox WHERE id = ? AND status = 'failed'")
      .get(id);
    if (!row) return false;
    const {
      uncertain,
      uncertainAt: _at,
      error: _error,
      refusals: _refusals,
      ...meta
    } = recordOrEmpty(tryParseJson(row.meta));
    if (Boolean(uncertain) !== (decision !== "retry")) return false;
    const now = nowIso();
    if (uncertain) Object.assign(meta, { reconciledAt: now, outcome: decision });
    if (decision === "sent") {
      db.run("UPDATE outbox SET status = 'sent', updated_at = ?, sent_at = ?, meta = ? WHERE id = ?", [
        now,
        now,
        JSON.stringify(meta),
        id,
      ]);
    } else {
      db.run("UPDATE outbox SET status = 'pending', attempts = 0, updated_at = ?, meta = ? WHERE id = ?", [
        now,
        JSON.stringify({ ...meta, retriedAt: now }),
        id,
      ]);
    }
    return true;
  });
}
