import type { Db } from "./db.js";

export function dayKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export function getRunsToday(db: Db, inboxId: string): number {
  const row = db
    .prepare<{ runs: number }, [string, string]>(`SELECT runs FROM daily_budget WHERE day = ? AND inbox_id = ?`)
    .get(dayKey(), inboxId);
  return row?.runs ?? 0;
}

export function getTokensToday(db: Db, inboxId: string): number {
  const row = db
    .prepare<{ tokens: number }, [string, string]>(`SELECT tokens FROM daily_budget WHERE day = ? AND inbox_id = ?`)
    .get(dayKey(), inboxId);
  return row?.tokens ?? 0;
}

export function incrementRunsToday(db: Db, inboxId: string): number {
  const day = dayKey();
  db.prepare(
    `INSERT INTO daily_budget (day, inbox_id, runs, tokens) VALUES (?, ?, 1, 0)
     ON CONFLICT(day, inbox_id) DO UPDATE SET runs = runs + 1`,
  ).run(day, inboxId);
  return getRunsToday(db, inboxId);
}

/** Give back a run that never reached the model, so an outage does not use up the day. */
export function refundRunToday(db: Db, inboxId: string): void {
  db.prepare("UPDATE daily_budget SET runs = MAX(0, runs - 1) WHERE day = ? AND inbox_id = ?").run(dayKey(), inboxId);
}

export function addTokensToday(db: Db, inboxId: string, tokens: number): number {
  const day = dayKey();
  db.prepare(
    `INSERT INTO daily_budget (day, inbox_id, runs, tokens) VALUES (?, ?, 0, ?)
     ON CONFLICT(day, inbox_id) DO UPDATE SET tokens = tokens + excluded.tokens`,
  ).run(day, inboxId, tokens);
  return getTokensToday(db, inboxId);
}

export function underDailyBudget(
  db: Db,
  inboxId: string,
  maxRunsPerDay: number,
  maxTokensPerDay: number,
): boolean {
  return (
    getRunsToday(db, inboxId) < maxRunsPerDay &&
    getTokensToday(db, inboxId) < maxTokensPerDay
  );
}
