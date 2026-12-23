import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";
import { underDailyBudget, incrementRunsToday, refundRunToday, addTokensToday } from "../core/budgets.js";
import {
  claimSessionBatch,
  markEventsDone,
  markEventsFailed,
  reclaimStaleRunning,
  reportBudgetStop,
  type InboxEvent,
} from "../inbox/store.js";
import { isTaskStopped } from "../inbox/tasks.js";
import { isStopped } from "../core/stop.js";
import type { Brain } from "../agent/types.js";
import { runAgent } from "../agent/loop.js";
import { type RunServices } from "../agent/run.js";
import { NO_MODEL_ANSWERED } from "../agent/injection.js";
import { acquireLease, assertFence, heartbeatLease, releaseLease } from "./lease.js";
import type { WakeBus } from "./wake.js";
import { errorMessage } from "../util/errors.js";
import { failureKind, type FailureKind } from "../util/failures.js";
import { log } from "../ops/log.js";
import { countIncident, recordRunMetric } from "../ops/telemetry/metrics.js";
import { genAiProvider } from "../ops/telemetry/genai.js";
import { span } from "../ops/telemetry/spans.js";
import type { Health } from "../ops/health.js";
import { PLUGIN_SOURCE } from "../plugins/host.js";
import { stringField } from "../util/json.js";
import {
  holdMicros,
  inboxAccount,
  LedgerError,
  placeHold,
  releaseExpiredHolds,
  settleHold,
  costMicros,
  walletCanCoverRun,
  walletIsOpen,
} from "../wallet/ledger.js";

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
      countIncident("aoa.lease.lost");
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
 * one that arrives later. Returns once nothing is claimable and nothing runs.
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
  const underLimits = () => underDailyBudget(db, inboxId, config.maxRunsPerDay, config.maxTokensPerDay);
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
  const busy = new Set<string>();
  const running = new Set<Promise<void>>();
  /** A lost lease or a stop ends the whole pass; any other failure stays with its session. */
  let fatal: { error: unknown } | undefined;
  let did = false;

  const start = async (sessionKey: string, events: InboxEvent[], services: RunServices | undefined): Promise<void> => {
    busy.add(sessionKey);
    try {
      await runSession(sessionKey, events, services);
    } catch (error) {
      if (runSignal.aborted || (error instanceof Error && /lease/.test(error.message))) fatal ??= { error };
      else log.error("worker.session_failed", { sessionKey, error: errorMessage(error) });
    } finally {
      busy.delete(sessionKey);
    }
  };

  const runSession = async (
    sessionKey: string,
    events: InboxEvent[],
    services: RunServices | undefined,
  ): Promise<void> => {
    const unprocessed = new Set(events.map((event) => event.id));
    /** Events whose run began, so its steps may have taken effect when it is cut off. */
    const begun = new Set<number>();
    const taskStop = sessionKey.startsWith("task:") ? new AbortController() : undefined;
    if (taskStop) taskStops.set(sessionKey, taskStop);
    const sessionSignal = taskStop ? AbortSignal.any([runSignal, taskStop.signal]) : runSignal;
    /** Read in the caller's transaction, so nothing a stopped task does can commit after the stop. */
    const checkTask = () => {
      if (taskStop && !taskStop.signal.aborted && isTaskStopped(db, inboxId, sessionKey))
        taskStop.abort(new Error("task stopped"));
      return taskStop?.signal.aborted === true;
    };
    try {
      for (const batch of splitControlEvents(events)) {
        if (!canRun() || !withinBudget()) return;
        const ids = batch.map((event) => event.id);
        let failed = false;
        const guard = <T>(work: () => T) =>
          fenced(() => {
            runSignal.throwIfAborted();
            if (isStopped(config)) {
              stop.abort(new Error("runtime stopped"));
              runSignal.throwIfAborted();
            }
            if (checkTask()) sessionSignal.throwIfAborted();
            return work();
          });
        const engine = config.engine;
        const sources = [...new Set(batch.map((event) => event.source))];
        const started = Date.now();
        // One root span per run. Events carry the traceparent of whatever queued them (an
        // ingest request, the run that deferred an approval, a parent task); the run links to each.
        const ran = await span(
          "invoke_agent main",
          {
            root: true,
            links: batch.map((event) => event.trace_parent),
            inherit: {
              "gen_ai.conversation.id": sessionKey,
              "langfuse.session.id": sessionKey,
              "langfuse.trace.name": runName(sessionKey, sources),
              "aoa.inbox.id": inboxId,
            },
            attributes: {
              "gen_ai.operation.name": "invoke_agent",
              "gen_ai.agent.name": "main",
              "gen_ai.provider.name": genAiProvider(opts.brain.label?.provider),
              ...(opts.brain.label ? { "gen_ai.request.model": opts.brain.label.model } : {}),
              "aoa.engine": engine,
              "aoa.event.ids": batch.map((event) => String(event.id)),
              "aoa.event.sources": sources,
              "aoa.event.count": batch.length,
              "langfuse.observation.type": "agent",
              "langfuse.trace.tags": sources,
            },
          },
          async (runSpan) => {
            const liveRun = services?.live?.begin({ sessionKey, events: batch });
            let committed: { type: string; [key: string]: unknown } | undefined;
            let holdId: number | undefined;
            let tokensIn = 0;
            let tokensOut = 0;
            // Summed per model call at the price of the model that answered (or the SDK's own total).
            let costUsd = 0;
            let runError: string | undefined;
            let agentName = "main";
            const settleFailure = (error: string, kind: FailureKind) => {
              const unanswered = kind === "outage" && tokensIn + tokensOut === 0;
              // An error from an attempt that did run must stay: the next run is warned because of it.
              const neverRan =
                unanswered &&
                batch.every((event) => !event.last_error || event.last_error.startsWith(NO_MODEL_ANSWERED));
              markEventsFailed(db, ids, neverRan ? NO_MODEL_ANSWERED + error : error, kind);
              if (unanswered) refundRunToday(db, inboxId);
            };
            try {
              if (walletIsOpen(db, account)) {
                try {
                  const hold = guard(() =>
                    placeHold(db, {
                      accountId: account,
                      amount: reservation,
                      idempotencyKey: randomUUID(),
                      reason: `run ${ids.join(",")}`,
                      actor: "runtime",
                      ttlMs: Math.max(config.maxWallMsPerRun * 2, 60_000),
                    }),
                  );
                  holdId = hold.id;
                  runSpan.event("aoa.wallet.hold", {
                    "aoa.wallet.hold_id": hold.id,
                    "aoa.wallet.amount_usd": hold.amount / 1_000_000,
                  });
                } catch (error) {
                  if (error instanceof LedgerError && error.code === "insufficient") {
                    runSpan.event("aoa.wallet.insufficient");
                    return;
                  }
                  throw error;
                }
              }
              guard(() => incrementRunsToday(db, inboxId));
              for (const id of ids) begun.add(id);
              await (opts.runner ?? runAgent)({
                db,
                config,
                brain: opts.brain,
                inboxId,
                sessionKey,
                events: batch,
                signal: sessionSignal,
                guard,
                ...(services ? { services } : {}),
                ...(liveRun ? { liveRun } : {}),
                runSpan,
                onAgent: (name) => {
                  agentName = name;
                  runSpan.rename(`invoke_agent ${name}`);
                  runSpan.set({ "gen_ai.agent.name": name });
                },
                onCommit: (outcome) => {
                  committed = outcome;
                  if (outcome.type === "error") {
                    failed = true;
                    settleFailure(outcome.error, failureKind(outcome.error));
                  } else {
                    markEventsDone(db, ids);
                  }
                },
                onUsage: (usage) => {
                  // Counted before the fence: the wallet pays for it even if the lease is gone.
                  tokensIn += usage.inputTokens;
                  tokensOut += usage.outputTokens;
                  costUsd += usage.costUsd;
                  fenced(() => addTokensToday(db, inboxId, usage.inputTokens + usage.outputTokens));
                },
              });
              liveRun?.end(committed ?? { type: "error", error: "run ended without an outcome" });
            } catch (error) {
              // The run can fail before it notices the stop; a stopped task is never retried.
              const taskStopped = !runSignal.aborted && fenced(checkTask);
              liveRun?.end(
                sessionSignal.aborted
                  ? {
                      type: "aborted",
                      reason: taskStopped ? "task stopped" : isStopped(config) ? "runtime stopped" : "shutdown",
                    }
                  : { type: "error", error: errorMessage(error) },
              );
              if (sessionSignal.aborted) return;
              failed = true;
              runError = errorMessage(error);
              fenced(() => settleFailure(errorMessage(error), failureKind(error)));
            } finally {
              const settledId = holdId;
              if (settledId !== undefined) {
                // Whatever the models already billed is charged, also when the run was cut short or
                // the lease was lost: the hold is this run's own, so no other worker settles it.
                const amount = costMicros(costUsd);
                try {
                  settleHold(db, settledId, amount);
                  runSpan.event("aoa.wallet.settle", {
                    "aoa.wallet.hold_id": settledId,
                    "aoa.wallet.amount_usd": amount / 1_000_000,
                  });
                } catch (error) {
                  log.error("worker.wallet_settle_failed", { error: errorMessage(error) });
                }
              }
            }
            const outcome = committed?.type ?? (sessionSignal.aborted ? "aborted" : failed ? "error" : "unknown");
            const cost = costMicros(costUsd) / 1_000_000;
            runSpan.set({
              "aoa.outcome": outcome,
              "aoa.tokens.total": tokensIn + tokensOut,
              "gen_ai.usage.input_tokens": tokensIn,
              "gen_ai.usage.output_tokens": tokensOut,
              "aoa.cost.estimated_usd": cost,
              "aoa.deferred_id": committed ? stringField(committed, "deferredId") : undefined,
            });
            // Written by the model (record_silence), so it goes through the content rules.
            runSpan.note("aoa.silence_reason", committed ? stringField(committed, "reason") : undefined);
            if (outcome === "error") {
              runSpan.fail(
                runError ?? (committed ? stringField(committed, "error") : undefined) ?? "run failed",
                "run_error",
              );
            }
            recordRunMetric({ outcome, agent: agentName, engine }, Date.now() - started, cost);
            return true;
          },
        );
        if (!ran) return;
        for (const id of ids) unprocessed.delete(id);
        // Later events wait for the failed one's retry, so they never run out of order.
        if (failed) return;
      }
    } finally {
      taskStops.delete(sessionKey);
      if (unprocessed.size > 0) {
        fenced(() => {
          // Whatever reached a stopped task in the meantime is dropped, not queued again.
          if (checkTask()) return markEventsDone(db, [...unprocessed]);
          const reset = db.query(
            "UPDATE events SET status = 'pending', attempts = attempts - 1, last_error = COALESCE(?, last_error) WHERE id = ? AND status = 'running'",
          );
          for (const id of unprocessed) reset.run(begun.has(id) ? "stopped before the run finished" : null, id);
        });
      }
    }
  };

  try {
    for (;;) {
      while (!fatal && running.size < config.workerConcurrency && canRun() && withinBudget()) {
        const services = opts.services?.();
        const claim = fenced(() => claimSessionBatch(db, inboxId, busy));
        if (!claim) break;
        did = true;
        const run: Promise<void> = start(claim.sessionKey, claim.events, services).finally(() => running.delete(run));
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

/** A low-cardinality trace name: the routine, or what kind of event started the run. */
function runName(sessionKey: string, sources: string[]): string {
  if (sessionKey.startsWith("routine:")) return sessionKey;
  return `run ${sources.join("+") || "event"}`;
}

function splitControlEvents(events: InboxEvent[]): InboxEvent[][] {
  const batches: InboxEvent[][] = [];
  let regular: InboxEvent[] = [];
  for (const event of events) {
    // A plugin event can fill the prompt on its own, so each gets a run.
    // One that started a routine has its own instruction.
    if (event.routine !== null || ["approval", "routine", "task", PLUGIN_SOURCE].includes(event.source)) {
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

async function idle(opts: WorkerOptions, signal: AbortSignal): Promise<void> {
  if (opts.wake) {
    await opts.wake.wait(opts.config.workerIdleMs, signal);
    return;
  }
  await delay(opts.config.workerIdleMs, undefined, { signal }).catch((error: unknown) => {
    if (!signal.aborted) throw error;
  });
}
