import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { isStopped } from "../core/stop.js";

/** The background loops whose progress /ready checks. */
export type LoopName = "worker" | "scheduler" | "dispatcher";

export type ReadyCheck = { ok: boolean; ageMs?: number; detail?: string };
export type ReadyReport = { ok: boolean; checks: Record<string, ReadyCheck & Record<string, unknown>> };

/**
 * In-memory heartbeats from the worker, scheduler and dispatcher. Each loop
 * beats when it makes progress (the worker when it renews its lease), and
 * /ready fails when a loop that should be running has gone quiet.
 */
export class Health {
  private readonly beats = new Map<LoopName, number>();
  private readonly expected = new Set<LoopName>();
  private readonly idle = new Map<LoopName, string>();

  /** Called by startAll for the loops this process runs. */
  expect(...loops: LoopName[]): void {
    for (const loop of loops) this.expected.add(loop);
  }

  beat(loop: LoopName): void {
    this.beats.set(loop, Date.now());
  }

  /** A loop that is deliberately not running, such as a dispatcher with no receiver. */
  markIdle(loop: LoopName, reason: string): void {
    this.idle.set(loop, reason);
  }

  /** Why a loop is deliberately not running, or undefined. */
  idleReason(loop: LoopName): string | undefined {
    return this.idle.get(loop);
  }

  report(db: Db, config: Config, inboxId = "default"): ReadyReport {
    const checks = new Map<string, ReadyCheck & Record<string, unknown>>();
    try {
      const row = db.query<{ one: number }, []>("SELECT 1 AS one").get();
      checks.set("database", { ok: row?.one === 1 });
    } catch {
      checks.set("database", { ok: false, detail: "query failed" });
    }
    const now = Date.now();
    const limits: Record<LoopName, number> = {
      worker: config.leaseTtlMs,
      scheduler: Math.max(config.schedulerIntervalMs * 3, 15_000),
      dispatcher: Math.max(config.dispatcherIntervalMs * 3, config.deliveryTimeoutMs * 2, 15_000),
    };
    for (const loop of this.expected) {
      const idle = this.idle.get(loop);
      if (idle) {
        checks.set(loop, { ok: true, detail: idle });
        continue;
      }
      const at = this.beats.get(loop);
      const ageMs = at === undefined ? undefined : now - at;
      const fresh = ageMs !== undefined && ageMs <= limits[loop];
      checks.set(loop, { ok: fresh, ...(ageMs !== undefined ? { ageMs } : { detail: "not started" }) });
    }
    const worker = checks.get("worker");
    if (worker) {
      try {
        const lease = db
          .query<{ expires_at: string }, [string]>("SELECT expires_at FROM leases WHERE inbox_id = ?")
          .get(inboxId);
        const held = lease !== null && new Date(lease.expires_at).getTime() > now;
        checks.set("worker", { ...worker, ok: worker.ok && held, lease: held ? "held" : "expired" });
      } catch {
        checks.set("worker", { ...worker, ok: false, lease: "unknown" });
      }
    }
    // STOP is an operator choice, not a fault: report it without failing readiness.
    checks.set("stop", { ok: true, stopped: isStopped(config) });
    return { ok: [...checks.values()].every((check) => check.ok), checks: Object.fromEntries(checks) };
  }
}
