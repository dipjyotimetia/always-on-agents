import type { Db } from "../core/db.js";

export type SilenceEvalRow = {
  id: number;
  session_key: string | null;
  silence_reason: string | null;
  created_at: string;
  /** Optional human label: good_silence | missed_notify | noisy */
  label?: string;
};

/**
 * Export recent silence outcomes for offline labeling / attention tuning.
 */
type OutcomeCountRow = { outcome: string; c: number };

export function listSilences(db: Db, opts: { limit?: number; inboxId?: string } = {}): SilenceEvalRow[] {
  return db
    .prepare<SilenceEvalRow, [string | null, string | null, number]>(
      `SELECT id, session_key, silence_reason, created_at
       FROM run_log
       WHERE outcome = 'silence'
         AND (? IS NULL OR inbox_id = ?)
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(opts.inboxId ?? null, opts.inboxId ?? null, opts.limit ?? 50);
}

export function silenceStats(
  db: Db,
  inboxId = "default",
): {
  totalRuns: number;
  silences: number;
  notifies: number;
  deferred: number;
  silenceRate: number;
} {
  const rows = db
    .prepare<OutcomeCountRow, [string]>(
      `SELECT outcome, COUNT(*) AS c FROM run_log WHERE inbox_id = ? GROUP BY outcome`,
    )
    .all(inboxId);
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.outcome, Number(r.c));
  const totalRuns = [...counts.values()].reduce((a, b) => a + b, 0);
  const silences = counts.get("silence") ?? 0;
  return {
    totalRuns,
    silences,
    notifies: counts.get("notified") ?? 0,
    deferred: counts.get("deferred") ?? 0,
    silenceRate: totalRuns === 0 ? 0 : silences / totalRuns,
  };
}
