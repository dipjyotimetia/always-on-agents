import type { Db } from "../core/db.js";

type RateLimitRow = { window_start: number; count: number };

/** Whether a bucket has nothing left this minute, without counting a request. */
export function rateLimitExhausted(db: Db, bucket: string, limitPerMinute: number): boolean {
  const row = db
    .prepare<RateLimitRow, [string]>(`SELECT window_start, count FROM rate_limits WHERE bucket = ?`)
    .get(bucket);
  return row?.window_start === Math.floor(Date.now() / 60_000) && row.count >= limitPerMinute;
}

/** Fixed-window rate limiter stored in SQLite. */
export function checkRateLimit(
  db: Db,
  bucket: string,
  limitPerMinute: number,
): { allowed: boolean; remaining: number } {
  const window = Math.floor(Date.now() / 60_000);
  const row = db
    .prepare<RateLimitRow, [string]>(`SELECT window_start, count FROM rate_limits WHERE bucket = ?`)
    .get(bucket);

  if (!row || row.window_start !== window) {
    db.prepare(
      `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start, count = 1`,
    ).run(bucket, window);
    return { allowed: true, remaining: limitPerMinute - 1 };
  }

  if (row.count >= limitPerMinute) {
    return { allowed: false, remaining: 0 };
  }

  db.prepare(
    `UPDATE rate_limits SET count = count + 1 WHERE bucket = ? AND window_start = ?`,
  ).run(bucket, window);
  return { allowed: true, remaining: limitPerMinute - row.count - 1 };
}
