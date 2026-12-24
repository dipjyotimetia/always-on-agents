import { setTimeout as delay } from "node:timers/promises";
import { ActiveRuns } from "../core/active-runs.js";
import type { Config } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";
import { underBackgroundBudget, underDailyBudget } from "../core/budgets.js";
import { claimSessionBatch, reclaimStaleRunning, reportBudgetStop, type SessionClaim } from "../inbox/store.js";
import { isTaskStopped } from "../inbox/tasks.js";
import { isStopped } from "../core/stop.js";
import type { Brain } from "../agent/types.js";
import type { runAgent } from "../agent/loop.js";
import type { RunServices } from "../agent/run.js";
import { acquireLease, assertFence, heartbeatLease, releaseLease } from "./lease.js";
import { type PassContext, runSession } from "./run-session.js";
import type { WakeBus } from "./wake.js";
import { errorMessage } from "../util/errors.js";
import { log } from "../ops/log.js";
import { countIncident } from "../ops/telemetry/metrics.js";
import type { Health } from "../ops/health.js";
import { holdMicros, inboxAccount, releaseExpiredHolds, walletCanCoverRun } from "../wallet/ledger.js";

export type WorkerOptions = {
  db: Db;
  config: Config;
  brain: Brain;
  inboxId?: string;
  once?: boolean;
  signal?: AbortSignal;
  wake?: WakeBus;
  /** Called before each claim so policy and agent files can change without a restart. */
  services?: () => RunServices;
  /** The run engine; defaults to the native loop. */
  runner?: typeof runAgent;
  /** Where the runs are entered that the operator can stop one at a time. */
  activeRuns?: ActiveRuns;
  /** Readiness heartbeats: the worker beats each time it renews its lease. */
  health?: Health;
};

export async function runWorker(opts: WorkerOptions): Promise<{ batches: number }> {
  const inboxId = opts.inboxId ?? "default";
  let acquired = acquireLease(opts.db, inboxId, { ttlMs: opts.config.leaseTtlMs });
  // After a crash the old lease stays live until its TTL runs out. A long-running
  // worker waits for it rather than exiting into a supervisor restart loop; a
  // one-shot run still fails fast.
  if (!acquired && !opts.once) {
    const deadline = Date.now() + opts.config.leaseTtlMs + 1_000;
    log.warn("worker.lease_wait", { inboxId, waitMs: deadline - Date.now() });
    while (!acquired && Date.now() < deadline && !opts.signal?.aborted) {
      await delay(Math.min(1_000, Math.max(50, Math.floor(opts.config.leaseTtlMs / 10))));
      acquired = acquireLease(opts.db, inboxId, { ttlMs: opts.config.leaseTtlMs });
    }
  }
  if (!acquired) {
    throw new Error(`inbox ${inboxId} already leased by another worker`);
  }

  const lease = acquired;
  opts.health?.beat("worker");
  const ownership = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, ownership.signal]) : ownership.signal;
  const heartbeat = () => {
    try {
      if (!heartbeatLease(opts.db, lease, opts.config.leaseTtlMs)) {
        throw new Error("lost lease fence");
      }
      opts.health?.beat("worker");
    } catch (error) {
      countIncident("nightporter.lease.lost");
      log.error("worker.lease_lost", { inboxId, error: errorMessage(error) });
      ownership.abort(error);
    }
  };
  const renewal = setInterval(heartbeat, Math.max(1, Math.floor(opts.config.leaseTtlMs / 3)));
  let batches = 0;
  try {
    fenced(() => reclaimStaleRunning(opts.db, inboxId));
    do {
      if (signal.aborted) break;
      const did = await processOnce({ ...opts, signal }, inboxId, fenced);
      if (did) batches += 1;
      else if (!opts.once) await idle(opts, signal);
    } while (!opts.once);
    ownership.signal.throwIfAborted();
  } finally {
    clearInterval(renewal);
    releaseLease(opts.db, lease);
  }

  function fenced<T>(work: () => T): T {
    return withTransaction(opts.db, () => {
      assertFence(opts.db, lease);
      return work();
    });
  }

  return { batches };
}

/**
 * Run up to WORKER_CONCURRENCY sessions at once. Each takes the ready events of
 * one session that is not running, so events within a session stay in order. While
 * any runs, a free place keeps looking for work, so a slow session never holds up
 * one that arrives later. With more than one place, the last is kept for sessions the
 * operator waits for, so long background runs cannot hold up an answer either.
 * Returns once nothing is claimable and nothing runs.
 */
async function processOnce(
  opts: WorkerOptions & { signal: AbortSignal },
  inboxId: string,
  fenced: <T>(work: () => T) => T,
): Promise<boolean> {
  const { db, config, signal } = opts;
  const stop = new AbortController();
  const runSignal = AbortSignal.any([signal, stop.signal]);
  // Once stopped, this pass claims nothing more, also when the operator resumes before its runs have
  // ended: each new run would be cut off at once and claimed again, without end.
  const canRun = () => !runSignal.aborted && !isStopped(config);
  const account = inboxAccount(inboxId);
  const reservation = holdMicros(config);
  releaseExpiredHolds(db);
  const underLimits = () => underDailyBudget(db, inboxId, config);
  const withinBudget = () => underLimits() && walletCanCoverRun(db, account, reservation);
  if (!canRun()) return false;
  if (!withinBudget()) {
    fenced(() => reportBudgetStop(db, inboxId, underLimits() ? "wallet" : "daily limit"));
    return false;
  }

  /** Task sessions running now. A stop is a mark in the database, so another process can set it. */
  const taskStops = new Map<string, AbortController>();
  const watchStop = setInterval(() => {
    if (isStopped(config)) stop.abort(new Error("runtime stopped"));
    for (const [sessionKey, task] of taskStops) {
      if (!task.signal.aborted && isTaskStopped(db, inboxId, sessionKey)) task.abort(new Error("task stopped"));
    }
  }, 100);
  const pass: PassContext = {
    db,
    config,
    brain: opts.brain,
    runner: opts.runner,
    inboxId,
    fenced,
    runSignal,
    stop,
    taskStops,
    activeRuns: opts.activeRuns ?? new ActiveRuns(),
    mayRun: (urgent) => canRun() && withinBudget() && (urgent || underBackgroundBudget(db, inboxId, config)),
  };
  if (!underBackgroundBudget(db, inboxId, config)) fenced(() => reportBudgetStop(db, inboxId, "background share"));
  const busy = new Set<string>();
  /** Running sessions that nobody waits for, and how many of those there may be. */
  let background = 0;
  const backgroundPlaces = Math.max(1, config.workerConcurrency - 1);
  const running = new Set<Promise<void>>();
  /** A lost lease or a stop ends the whole pass; any other failure stays with its session. */
  let fatal: { error: unknown } | undefined;
  let did = false;

  const start = async (claim: SessionClaim, services: RunServices | undefined): Promise<void> => {
    const { sessionKey, urgent } = claim;
    busy.add(sessionKey);
    if (!urgent) background += 1;
    try {
      await runSession(pass, claim, services);
    } catch (error) {
      if (runSignal.aborted || (error instanceof Error && /lease/.test(error.message))) fatal ??= { error };
      else log.error("worker.session_failed", { sessionKey, error: errorMessage(error) });
    } finally {
      if (!urgent) background -= 1;
      busy.delete(sessionKey);
    }
  };

  try {
    for (;;) {
      while (!fatal && running.size < config.workerConcurrency && pass.mayRun(true)) {
        const services = opts.services?.();
        const urgentOnly = background >= backgroundPlaces || !pass.mayRun(false);
        const claim = fenced(() => claimSessionBatch(db, inboxId, busy, { urgentOnly }));
        if (!claim) break;
        did = true;
        const run: Promise<void> = start(claim, services).finally(() => running.delete(run));
        running.add(run);
      }
      if (fatal) throw fatal.error;
      if (running.size === 0) return did;
      const waiting = new AbortController();
      try {
        // Once the worker is stopping, only the runs are left to wait for.
        const free = running.size < config.workerConcurrency && canRun();
        await Promise.race(free ? [...running, idle(opts, waiting.signal)] : running);
      } finally {
        waiting.abort();
      }
    }
  } finally {
    clearInterval(watchStop);
  }
}

async function idle(opts: WorkerOptions, signal: AbortSignal): Promise<void> {
  if (opts.wake) {
    await opts.wake.wait(opts.config.workerIdleMs, signal);
    return;
  }
  await delay(opts.config.workerIdleMs, undefined, { signal }).catch((error: unknown) => {
    if (!signal.aborted) throw error;
  });
}
