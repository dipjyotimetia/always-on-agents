import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../config.js";
import { withTransaction, type Db } from "../db.js";
import {
  underDailyBudget,
  incrementRunsToday,
  addTokensToday,
} from "../budgets.js";
import {
  claimSessionBatch,
  markEventsDone,
  markEventsFailed,
  reclaimStaleRunning,
  type InboxEvent,
} from "../inbox/store.js";
import { isStopped } from "../stop.js";
import type { Brain } from "../agent/types.js";
import { runAgent, type RunServices } from "../agent/loop.js";
import {
  acquireLease,
  assertFence,
  heartbeatLease,
  releaseLease,
} from "./lease.js";
import type { CredentialStore } from "../permissions/proxy.js";
import type { WakeBus } from "./wake.js";

export type WorkerOptions = {
  db: Db;
  config: Config;
  brain: Brain;
  credentials: CredentialStore;
  inboxId?: string;
  once?: boolean;
  signal?: AbortSignal;
  wake?: WakeBus;
  /** Called before each batch so policy and agent files can change without a restart. */
  services?: () => RunServices;
  /** The run engine; defaults to the native loop. */
  runner?: typeof runAgent;
};

export async function runWorker(opts: WorkerOptions): Promise<{ batches: number }> {
  const inboxId = opts.inboxId ?? "default";
  const acquired = acquireLease(opts.db, inboxId, {
    ttlMs: opts.config.leaseTtlMs,
  });
  if (!acquired) {
    throw new Error(`inbox ${inboxId} already leased by another worker`);
  }

  const lease = acquired;
  const ownership = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, ownership.signal])
    : ownership.signal;
  const heartbeat = () => {
    try {
      if (!heartbeatLease(opts.db, lease, opts.config.leaseTtlMs)) {
        throw new Error("lost lease fence");
      }
    } catch (error) {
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
      else if (!opts.once) await idle({ ...opts, signal });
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
 * Run sessions through a pool of WORKER_CONCURRENCY slots. Each slot claims the
 * ready events of one session no other slot holds, so a slow session never
 * holds up the rest, and events within a session stay in order. Returns once
 * nothing is claimable and every slot is idle.
 */
async function processOnce(
  opts: WorkerOptions & { signal: AbortSignal },
  inboxId: string,
  fenced: <T>(work: () => T) => T,
): Promise<boolean> {
  const { db, config, signal } = opts;
  const canRun = () => !signal.aborted && !isStopped(config);
  const withinBudget = () => underDailyBudget(
    db, inboxId, config.maxRunsPerDay, config.maxTokensPerDay,
  );
  if (!canRun() || !withinBudget()) return false;

  const stop = new AbortController();
  const runSignal = AbortSignal.any([signal, stop.signal]);
  const watchStop = setInterval(() => {
    if (isStopped(config)) stop.abort(new Error("runtime stopped"));
  }, 100);
  const busy = new Set<string>();
  const services = opts.services?.();
  let did = false;

  const slot = async (): Promise<void> => {
    while (canRun() && withinBudget()) {
      const claim = fenced(() => claimSessionBatch(db, inboxId, busy));
      if (!claim) return;
      did = true;
      busy.add(claim.sessionKey);
      try {
        await runSession(claim.sessionKey, claim.events);
      } catch (error) {
        // A lost lease or a stop ends the whole pass; any other failure stays with its session.
        if (runSignal.aborted || (error instanceof Error && /lease/.test(error.message))) throw error;
        console.error(`[worker] session ${claim.sessionKey}:`, error instanceof Error ? error.message : error);
      } finally {
        busy.delete(claim.sessionKey);
      }
    }
  };

  const runSession = async (sessionKey: string, events: InboxEvent[]): Promise<void> => {
    const unprocessed = new Set(events.map((event) => event.id));
    try {
      for (const batch of splitControlEvents(events)) {
        if (!canRun() || !withinBudget()) return;
        const ids = batch.map((event) => event.id);
        let failed = false;
        const guard = <T>(work: () => T) => fenced(() => {
          runSignal.throwIfAborted();
          if (isStopped(config)) {
            stop.abort(new Error("runtime stopped"));
            runSignal.throwIfAborted();
          }
          return work();
        });
        const liveRun = services?.live?.begin({ sessionKey, events: batch });
        let committed: { type: string; [key: string]: unknown } | undefined;
        try {
          guard(() => incrementRunsToday(db, inboxId));
          await (opts.runner ?? runAgent)({
            db, config, brain: opts.brain, credentials: opts.credentials,
            inboxId, sessionKey, events: batch, signal: runSignal, guard,
            ...(services ? { services } : {}),
            ...(liveRun ? { liveRun } : {}),
            onCommit: (outcome) => {
              committed = outcome;
              if (outcome.type === "error") {
                failed = true;
                markEventsFailed(db, ids, outcome.error);
              } else {
                markEventsDone(db, ids);
              }
            },
            onUsage: (usage) => fenced(() =>
              addTokensToday(db, inboxId, usage.inputTokens + usage.outputTokens)),
          });
          liveRun?.end(committed ?? { type: "error", error: "run ended without an outcome" });
        } catch (error) {
          liveRun?.end(runSignal.aborted
            ? { type: "aborted", reason: isStopped(config) ? "runtime stopped" : "shutdown" }
            : { type: "error", error: error instanceof Error ? error.message : String(error) });
          if (runSignal.aborted) return;
          failed = true;
          fenced(() => markEventsFailed(
            db, ids, error instanceof Error ? error.message : String(error),
          ));
        }
        for (const id of ids) unprocessed.delete(id);
        // Later events wait for the failed one's retry, so they never run out of order.
        if (failed) return;
      }
    } finally {
      if (unprocessed.size > 0) {
        fenced(() => {
          const reset = db.prepare(
            "UPDATE events SET status = 'pending', attempts = attempts - 1 WHERE id = ? AND status = 'running'",
          );
          for (const id of unprocessed) reset.run(id);
        });
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: config.workerConcurrency }, slot));
    return did;
  } finally {
    clearInterval(watchStop);
  }
}

function splitControlEvents(events: InboxEvent[]): InboxEvent[][] {
  const batches: InboxEvent[][] = [];
  let regular: InboxEvent[] = [];
  for (const event of events) {
    if (event.source === "approval" || event.source === "routine" || event.source === "task") {
      if (regular.length > 0) batches.push(regular);
      batches.push([event]);
      regular = [];
    } else {
      regular.push(event);
    }
  }
  if (regular.length > 0) batches.push(regular);
  return batches;
}

async function idle(opts: WorkerOptions): Promise<void> {
  if (opts.wake) {
    await opts.wake.wait(opts.config.workerIdleMs, opts.signal);
    return;
  }
  await delay(opts.config.workerIdleMs, undefined, { signal: opts.signal })
    .catch((error: unknown) => { if (!opts.signal?.aborted) throw error; });
}
