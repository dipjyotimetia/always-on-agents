import type { Db } from "./db.js";

const HOUR_MS = 3_600_000;

type RateLimitRow = { window_start: number; count: number };

/** Whether a bucket has nothing left this minute, without counting a request. */
export function rateLimitExhausted(db: Db, bucket: string, limitPerMinute: number): boolean {
  const row = db
    .query<RateLimitRow, [string]>(`SELECT window_start, count FROM rate_limits WHERE bucket = ?`)
    .get(bucket);
  return row?.window_start === Math.floor(Date.now() / 60_000) && row.count >= limitPerMinute;
}

/** Seconds until every bucket counts from zero again. */
export const secondsToNextMinute = (): number => 60 - (Math.floor(Date.now() / 1000) % 60);

/** Fixed-window rate limiter stored in SQLite. */
export function checkRateLimit(
  db: Db,
  bucket: string,
  limitPerMinute: number,
): { allowed: boolean; remaining: number } {
  const window = Math.floor(Date.now() / 60_000);
  const row = db
    .query<RateLimitRow, [string]>(`SELECT window_start, count FROM rate_limits WHERE bucket = ?`)
    .get(bucket);

  if (!row || row.window_start !== window) {
    db.query(
      `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start, count = 1`,
    ).run(bucket, window);
    return { allowed: true, remaining: limitPerMinute - 1 };
  }

  if (row.count >= limitPerMinute) {
    return { allowed: false, remaining: 0 };
  }

  db.query(`UPDATE rate_limits SET count = count + 1 WHERE bucket = ? AND window_start = ?`).run(bucket, window);
  return { allowed: true, remaining: limitPerMinute - row.count - 1 };
}

/** Adds AMOUNT to what a bucket counted in this clock hour (UTC). */
export function countThisHour(db: Db, bucket: string, amount: number, now = Date.now()): void {
  db.query(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN window_start = excluded.window_start THEN count + excluded.count ELSE excluded.count END,
       window_start = excluded.window_start`,
  ).run(bucket, Math.floor(now / HOUR_MS), amount);
}

/** What countThisHour added up for a bucket since the hour began. */
export function countedThisHour(db: Db, bucket: string, now = Date.now()): number {
  const row = db
    .query<RateLimitRow, [string]>(`SELECT window_start, count FROM rate_limits WHERE bucket = ?`)
    .get(bucket);
  return row?.window_start === Math.floor(now / HOUR_MS) ? row.count : 0;
}
