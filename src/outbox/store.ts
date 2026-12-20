import type { Db } from "../core/db.js";
import { nowIso, withTransaction } from "../core/db.js";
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
    .prepare(
      `INSERT INTO outbox (inbox_id, channel, body, meta, idempotency_key)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(inbox_id, idempotency_key) DO NOTHING`,
    )
    .run(
      inboxId,
      opts.channel ?? "log",
      opts.body,
      JSON.stringify(opts.meta ?? {}),
      key,
    );
  const row = result.changes === 0
    ? db.query<OutboxMessage, [string, string | null]>(
      "SELECT * FROM outbox WHERE inbox_id = ? AND idempotency_key = ?",
    ).get(inboxId, key)
    : db
      .prepare<OutboxMessage, [number]>(`SELECT * FROM outbox WHERE id = ?`)
      .get(Number(result.lastInsertRowid));
  if (!row) throw new Error("outbox message missing after insert");
  return row;
}

/** Atomically claim pending messages by moving them to `sending`. */
export function claimPendingOutbox(db: Db, limit = 20): OutboxMessage[] {
  return withTransaction(db, () => {
    const pending = db
      .prepare<OutboxMessage, [number]>(
        `SELECT * FROM outbox WHERE status = 'pending'
         AND (attempts = 0 OR julianday(updated_at) + (1 << MIN(attempts, 8)) / 86400.0 <= julianday('now'))
         ORDER BY id ASC LIMIT ?`,
      )
      .all(limit);
    if (pending.length === 0) return [];

    const ids = pending.map((m) => m.id);
    const placeholders = ids.map(() => "?").join(",");
    const now = nowIso();
    db.prepare(
      `UPDATE outbox
       SET status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE id IN (${placeholders})`,
    ).run(now, ...ids);

    return db
      .prepare<OutboxMessage, number[]>(`SELECT * FROM outbox WHERE id IN (${placeholders})`)
      .all(...ids);
  });
}

/** Reclaim stuck sending rows (dispatcher crash). */
export function reclaimStaleSending(db: Db, olderThanMs = 60_000): number {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const result = db
    .prepare(
      `UPDATE outbox
       SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END, updated_at = ?
       WHERE status = 'sending' AND updated_at < ?`,
    )
    .run(nowIso(), cutoff);
  return Number(result.changes);
}

export function finishOutboxAttempt(
  db: Db,
  row: OutboxMessage,
  result: { type: "sent" } | { type: "suppressed"; reason: string } | { type: "failed"; reason: string },
): boolean {
  const now = nowIso();
  const status = result.type === "failed" && row.attempts < 5 ? "pending" : result.type;
  const meta = recordOrEmpty(tryParseJson(row.meta));
  const updated = db.prepare(
    `UPDATE outbox SET status = ?, updated_at = ?, sent_at = ?, meta = ?
     WHERE id = ? AND status = 'sending' AND attempts = ? AND updated_at = ?`,
  ).run(status, now, result.type === "sent" ? now : null,
    result.type === "sent" ? row.meta : JSON.stringify({ ...meta, error: result.reason }),
    row.id, row.attempts, row.updated_at);
  return updated.changes === 1;
}

/**
 * Rows left `sending` when a backup was taken may or may not have been
 * delivered. After a restore they become `failed` with `meta.uncertain`, so the
 * dispatcher never re-sends them on its own; `always-on outbox retry <id>`
 * queues one again once the operator has checked the receiver.
 */
export function markSendingUncertain(db: Db, reason: string): number {
  return withTransaction(db, () => {
    const rows = db.query<Pick<OutboxMessage, "id" | "meta">, []>(
      "SELECT id, meta FROM outbox WHERE status = 'sending'",
    ).all();
    const now = nowIso();
    const update = db.prepare("UPDATE outbox SET status = 'failed', updated_at = ?, meta = ? WHERE id = ? AND status = 'sending'");
    for (const row of rows) {
      const meta = recordOrEmpty(tryParseJson(row.meta));
      update.run(now, JSON.stringify({ ...meta, uncertain: true, error: reason, uncertainAt: now }), row.id);
    }
    return rows.length;
  });
}

/** Queue a failed message again (operator action). Returns false when the row is not `failed`. */
export function retryOutbox(db: Db, id: number): boolean {
  return withTransaction(db, () => {
    const row = db.query<Pick<OutboxMessage, "meta">, [number]>("SELECT meta FROM outbox WHERE id = ? AND status = 'failed'").get(id);
    if (!row) return false;
    const { uncertain: _uncertain, uncertainAt: _at, error: _error, ...meta } = recordOrEmpty(tryParseJson(row.meta));
    db.prepare("UPDATE outbox SET status = 'pending', attempts = 0, updated_at = ?, meta = ? WHERE id = ? AND status = 'failed'")
      .run(nowIso(), JSON.stringify({ ...meta, retriedAt: nowIso() }), id);
    return true;
  });
}
