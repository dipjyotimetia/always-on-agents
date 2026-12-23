import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { expireDeferredCalls } from "../permissions/defer.js";
import { pruneHistory } from "../ops/retention.js";
import path from "node:path";
import { sweepAbandonedJobs } from "../tools/workspace.js";
import { enqueueOutbox } from "../outbox/store.js";
import { releaseExpiredHolds } from "../wallet/ledger.js";
import { errorMessage } from "../util/errors.js";
import { ensureRoutine } from "../timers/routines.js";
import { HEARTBEAT_INSTRUCTION, HEARTBEAT_ROUTINE } from "../timers/heartbeat.js";
import { DREAM_INSTRUCTION } from "../memory/dream.js";
import { log } from "../ops/log.js";

/**
 * Create or update the routines that code owns from HEARTBEAT_CRON and
 * DREAM_CRON. An unset variable leaves an existing routine alone, since the
 * operator may have enabled it with the CLI. Safe to call on every start.
 */
export function provisionRoutines(db: Db, config: Config): Array<{ name: string; cron: string; change: string }> {
  const wanted = [
    { name: HEARTBEAT_ROUTINE, cron: config.heartbeatCron, instruction: HEARTBEAT_INSTRUCTION },
    { name: "dream", cron: config.dreamCron, instruction: DREAM_INSTRUCTION },
  ];
  return wanted.flatMap(({ name, cron, instruction }) => {
    if (!cron) return [];
    const { change } = ensureRoutine(db, { name, cron, instruction });
    return [{ name, cron, change }];
  });
}

function reportAbandonedJobs(db: Db, config: Config): void {
  try {
    for (const dir of sweepAbandonedJobs(config)) {
      enqueueOutbox(db, {
        channel: "notification",
        body:
          "I was cut off while putting a background job's files into the workspace, so it may hold only some of them. " +
          `The files it replaced or removed are in ${path.join(dir, "old")}. Delete ${dir} once you have checked.`,
        idempotencyKey: `promote-cut-off:${dir}`,
      });
    }
  } catch (error) {
    log.warn("workspace.sweep_failed", { error: errorMessage(error) });
  }
}

/** Expires approvals and wallet holds, prunes history, and reports jobs that were cut off, until the signal aborts. */
export async function keepHouse(db: Db, config: Config, signal: AbortSignal): Promise<void> {
  let lastPrune = 0;
  while (!signal.aborted) {
    expireDeferredCalls(db);
    releaseExpiredHolds(db);
    if (Date.now() - lastPrune >= 3_600_000) {
      lastPrune = Date.now();
      try {
        const pruned = pruneHistory(db, config);
        if (Object.values(pruned).some((count) => Number(count) > 0)) log.info("retention.pruned", pruned);
        // The rest at the next pass, so runs and requests get their turn in between.
        if (pruned.more) lastPrune = 0;
      } catch (error) {
        log.warn("retention.failed", { error: errorMessage(error) });
      }
      reportAbandonedJobs(db, config);
    }
    await delay(Math.max(config.schedulerIntervalMs, 5_000), undefined, { signal }).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  }
}
