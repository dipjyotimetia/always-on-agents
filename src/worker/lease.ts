import { randomUUID } from "node:crypto";
import type { Db } from "../core/db.js";
import { nowIso, withTransaction } from "../core/db.js";

type LeaseRow = {
  inbox_id: string;
  owner: string;
  fence: number;
  heartbeat_at: string;
  expires_at: string;
};

export type Lease = {
  inboxId: string;
  owner: string;
  fence: number;
};

/** In the past on any clock, so a clock set back never makes a released lease look held. */
const RELEASED = new Date(0).toISOString();

/**
 * Acquire lease with compare-and-swap on expiry and a monotonically increasing fence.
 * All subsequent heartbeats must present the same fence.
 */
export function acquireLease(
  db: Db,
  inboxId: string,
  opts: { owner?: string; ttlMs?: number } = {},
): Lease | null {
  const owner = opts.owner ?? randomUUID();
  const ttlMs = opts.ttlMs ?? 30_000;

  return withTransaction(db, () => {
    const now = Date.now();
    const expires = new Date(now + ttlMs).toISOString();
    const nowIsoStr = new Date(now).toISOString();

    const existing = db
      .prepare<LeaseRow, [string]>(`SELECT * FROM leases WHERE inbox_id = ?`)
      .get(inboxId);

    if (!existing) {
      db.prepare(
        `INSERT INTO leases (inbox_id, owner, fence, heartbeat_at, expires_at)
         VALUES (?, ?, 1, ?, ?)`,
      ).run(inboxId, owner, nowIsoStr, expires);
      return { inboxId, owner, fence: 1 };
    }

    if (existing.owner === owner && existing.expires_at > nowIsoStr) {
      db.prepare(
        `UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE inbox_id = ? AND owner = ? AND fence = ? AND expires_at > ?`,
      ).run(nowIsoStr, expires, inboxId, owner, existing.fence, nowIsoStr);
      return { inboxId, owner, fence: existing.fence };
    }

    if (new Date(existing.expires_at).getTime() <= now) {
      const nextFence = existing.fence + 1;
      const result = db
        .prepare(
          `UPDATE leases
           SET owner = ?, fence = ?, heartbeat_at = ?, expires_at = ?
           WHERE inbox_id = ? AND fence = ? AND expires_at <= ?`,
        )
        .run(
          owner,
          nextFence,
          nowIsoStr,
          expires,
          inboxId,
          existing.fence,
          nowIsoStr,
        );
      if (Number(result.changes) !== 1) return null;
      return { inboxId, owner, fence: nextFence };
    }

    return null;
  });
}

/**
 * Renew the lease, also one that ran out: after the machine slept it is still this
 * worker's own until another takes it, and taking it raises the fence.
 */
export function heartbeatLease(
  db: Db,
  lease: Lease,
  ttlMs = 30_000,
): boolean {
  const expires = new Date(Date.now() + ttlMs).toISOString();
  const result = db
    .prepare(
      `UPDATE leases
       SET heartbeat_at = ?, expires_at = ?
       WHERE inbox_id = ? AND owner = ? AND fence = ?`,
    )
    .run(nowIso(), expires, lease.inboxId, lease.owner, lease.fence);
  return Number(result.changes) === 1;
}

export function releaseLease(db: Db, lease: Lease): void {
  db.prepare(
    `UPDATE leases SET expires_at = ? WHERE inbox_id = ? AND owner = ? AND fence = ?`,
  ).run(RELEASED, lease.inboxId, lease.owner, lease.fence);
}

/** Owner and fence decide, not the clock: nobody else can have taken the lease without raising the fence. */
export function assertFence(db: Db, lease: Lease): void {
  const row = db
    .prepare<Pick<LeaseRow, "owner" | "fence">, [string]>(
      `SELECT owner, fence FROM leases WHERE inbox_id = ?`,
    )
    .get(lease.inboxId);
  if (!row || row.owner !== lease.owner || row.fence !== lease.fence) {
    throw new Error(`stale lease fence for inbox ${lease.inboxId}`);
  }
}
