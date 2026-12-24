import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { countedThisHour, countThisHour } from "./ratelimit.js";

function dayKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export function getRunsToday(db: Db, inboxId: string): number {
  const row = db
    .query<{ runs: number }, [string, string]>(`SELECT runs FROM daily_budget WHERE day = ? AND inbox_id = ?`)
    .get(dayKey(), inboxId);
  return row?.runs ?? 0;
}

export function getTokensToday(db: Db, inboxId: string): number {
  const row = db
    .query<{ tokens: number }, [string, string]>(`SELECT tokens FROM daily_budget WHERE day = ? AND inbox_id = ?`)
    .get(dayKey(), inboxId);
  return row?.tokens ?? 0;
}

export function incrementRunsToday(db: Db, inboxId: string): number {
  const day = dayKey();
  db.query(
    `INSERT INTO daily_budget (day, inbox_id, runs, tokens) VALUES (?, ?, 1, 0)
     ON CONFLICT(day, inbox_id) DO UPDATE SET runs = runs + 1`,
  ).run(day, inboxId);
  return getRunsToday(db, inboxId);
}

/** Give back a run that never reached the model, so an outage does not use up the day. */
export function refundRunToday(db: Db, inboxId: string): void {
  db.query("UPDATE daily_budget SET runs = MAX(0, runs - 1) WHERE day = ? AND inbox_id = ?").run(dayKey(), inboxId);
}

export function addTokensToday(db: Db, inboxId: string, tokens: number): number {
  const day = dayKey();
  db.query(
    `INSERT INTO daily_budget (day, inbox_id, runs, tokens) VALUES (?, ?, 0, ?)
     ON CONFLICT(day, inbox_id) DO UPDATE SET tokens = tokens + excluded.tokens`,
  ).run(day, inboxId, tokens);
  return getTokensToday(db, inboxId);
}

type DailyLimits = Pick<Config, "maxRunsPerDay" | "maxTokensPerDay" | "operatorReservePercent">;

export function underDailyBudget(db: Db, inboxId: string, limits: DailyLimits): boolean {
  return getRunsToday(db, inboxId) < limits.maxRunsPerDay && getTokensToday(db, inboxId) < limits.maxTokensPerDay;
}

/**
 * Whether work the operator is not waiting for may still start. It stops short of the daily limits,
 * so that a busy webhook cannot leave the operator without an answer until tomorrow.
 */
export function underBackgroundBudget(db: Db, inboxId: string, limits: DailyLimits): boolean {
  // Rounded up: a limit of one run is still a limit of one run.
  const share = (limit: number) => Math.ceil((limit * (100 - limits.operatorReservePercent)) / 100);
  return underDailyBudget(db, inboxId, {
    ...limits,
    maxRunsPerDay: share(limits.maxRunsPerDay),
    maxTokensPerDay: share(limits.maxTokensPerDay),
  });
}

const hourlyBucket = (inboxId: string) => `background-tokens:${inboxId}`;

/** Count what a run used that the operator was not waiting for. addTokensToday counts it for the day. */
export function addBackgroundTokens(db: Db, inboxId: string, tokens: number): void {
  countThisHour(db, hourlyBucket(inboxId), tokens);
}

/** Whether background work used its tokens for this hour, so that a loop cannot use up the day before anyone looks. */
export function hourlyLimitReached(
  db: Db,
  inboxId: string,
  { maxBackgroundTokensPerHour: limit }: Pick<Config, "maxBackgroundTokensPerHour">,
): boolean {
  return limit > 0 && countedThisHour(db, hourlyBucket(inboxId)) >= limit;
}

/** Why work the operator is not waiting for may not start now, or undefined when it may. */
export function backgroundPause(
  db: Db,
  inboxId: string,
  limits: DailyLimits & Pick<Config, "maxBackgroundTokensPerHour">,
): "background share" | "hourly limit" | undefined {
  if (!underBackgroundBudget(db, inboxId, limits)) return "background share";
  return hourlyLimitReached(db, inboxId, limits) ? "hourly limit" : undefined;
}
