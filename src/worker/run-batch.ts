import { randomUUID } from "node:crypto";
import { recordStoppedRun } from "../agent/cut-off.js";
import type { RunServices, RunSoFar } from "../agent/run.js";
import { NO_MODEL_ANSWERED } from "../agent/injection.js";
import { runAgent } from "../agent/loop.js";
import type { Brain } from "../agent/types.js";
import { addBackgroundTokens, addTokensToday, incrementRunsToday, refundRunToday } from "../core/budgets.js";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { isStopped } from "../core/stop.js";
import { type InboxEvent, markEventsDone, markEventsFailed } from "../inbox/store.js";
import { log } from "../ops/log.js";
import { genAiProvider } from "../ops/telemetry/genai.js";
import { recordRunMetric } from "../ops/telemetry/metrics.js";
import { span, type SpanHandle } from "../ops/telemetry/spans.js";
import { errorMessage } from "../util/errors.js";
import { type FailureKind, failureKind, ranOutOfTime } from "../util/failures.js";
import { stringField } from "../util/json.js";
import {
  costMicros,
  holdMicros,
  inboxAccount,
  LedgerError,
  placeHold,
  settleHold,
  walletIsOpen,
} from "../wallet/ledger.js";

export type BatchRun = {
  db: Db;
  config: Config;
  brain: Brain;
  /** The run engine; defaults to the native loop. */
  runner?: typeof runAgent | undefined;
  services: RunServices | undefined;
  inboxId: string;
  sessionKey: string;
  batch: InboxEvent[];
  /** Whether the operator waits for it. What other runs use counts toward the hourly limit. */
  urgent: boolean;
  /** Aborts with the worker, a stop or a lost lease. */
  runSignal: AbortSignal;
  /** runSignal, and the stop of this run or background task alone. */
  sessionSignal: AbortSignal;
  /** A transaction that still holds the lease. */
  fenced: <T>(work: () => T) => T;
  /** A fenced transaction that also refuses once the run has to stop. */
  guard: <T>(work: () => T) => T;
  /** Whether this session is a task that was stopped. Call it in a transaction. */
  taskStopped: () => boolean;
  /** Whether the operator stopped this run, and not the agent or a task. */
  runStopped: () => boolean;
  /** The run has committed, so it is too late to stop it. */
  onSettled: () => void;
  /** The run is about to start, so its steps may take effect from here on. */
  onBegin: () => void;
};

/** `released` leaves the events for another run; the other two have settled them. */
export type BatchResult = "done" | "failed" | "released";

type Outcome = { type: string; [key: string]: unknown };

/** What a run used and how it ended, filled in while it runs. */
type Tally = {
  committed: Outcome | undefined;
  failed: boolean;
  error: string | undefined;
  agent: string;
  tokensIn: number;
  tokensOut: number;
  /** Summed per model call at the price of the model that answered (or the SDK's own total). */
  costUsd: number;
  /** The hold on the wallet that pays for this run. */
  holdId: number | undefined;
};

/**
 * Run one batch of a session's events in a root span. Events carry the traceparent of
 * whatever queued them (an ingest request, the run that deferred an approval, a parent
 * task); the run links to each.
 */
export async function runBatch(run: BatchRun): Promise<BatchResult> {
  const { config, brain, inboxId, sessionKey, batch } = run;
  const engine = config.engine;
  const sources = [...new Set(batch.map((event) => event.source))];
  const started = Date.now();
  return await span(
    "invoke_agent main",
    {
      root: true,
      links: batch.map((event) => event.trace_parent),
      inherit: {
        "gen_ai.conversation.id": sessionKey,
        "langfuse.session.id": sessionKey,
        "langfuse.trace.name": runName(sessionKey, sources),
        "nightporter.inbox.id": inboxId,
      },
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "main",
        "gen_ai.provider.name": genAiProvider(brain.label?.provider),
        ...(brain.label ? { "gen_ai.request.model": brain.label.model } : {}),
        "nightporter.engine": engine,
        "nightporter.event.ids": batch.map((event) => String(event.id)),
        "nightporter.event.sources": sources,
        "nightporter.event.count": batch.length,
        "langfuse.observation.type": "agent",
        "langfuse.trace.tags": sources,
      },
    },
    async (runSpan) => {
      const tally: Tally = {
        committed: undefined,
        failed: false,
        error: undefined,
        agent: "main",
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        holdId: undefined,
      };
      if (!(await runEngine(run, runSpan, tally))) return "released";
      const outcome = tally.committed?.type ?? endedAs(run, tally);
      const cost = costMicros(tally.costUsd) / 1_000_000;
      describeRun(runSpan, tally, outcome, cost);
      const ms = Date.now() - started;
      recordRunMetric({ outcome, agent: tally.agent, engine }, ms, cost);
      logRun(run, tally, outcome, ms, cost);
      return tally.failed ? "failed" : "done";
    },
  );
}

/** One line for each run, without anything it read or wrote. */
function logRun(run: BatchRun, tally: Tally, outcome: string, ms: number, cost: number): void {
  const { committed, tokensIn, tokensOut } = tally;
  const error = tally.error ?? (committed ? stringField(committed, "error") : undefined);
  log[tally.failed ? "warn" : "info"](tally.failed ? "run.failed" : "run.finished", {
    sessionKey: run.sessionKey,
    events: run.batch.map((event) => event.id),
    sources: [...new Set(run.batch.map((event) => event.source))],
    agent: tally.agent,
    outcome,
    ms,
    tokensIn,
    tokensOut,
    costUsd: cost,
    ...(tally.failed && error ? { error: error.slice(0, 300) } : {}),
  });
}

/** How a run that committed no outcome ended. */
function endedAs(run: BatchRun, tally: Tally): string {
  if (run.sessionSignal.aborted) return "aborted";
  return tally.failed ? "error" : "unknown";
}

function describeRun(runSpan: SpanHandle, tally: Tally, outcome: string, cost: number): void {
  const { committed, tokensIn, tokensOut } = tally;
  runSpan.set({
    "nightporter.outcome": outcome,
    "nightporter.tokens.total": tokensIn + tokensOut,
    "gen_ai.usage.input_tokens": tokensIn,
    "gen_ai.usage.output_tokens": tokensOut,
    "nightporter.cost.estimated_usd": cost,
    "nightporter.deferred_id": committed ? stringField(committed, "deferredId") : undefined,
  });
  // Written by the model (record_silence), so it goes through the content rules.
  runSpan.note("nightporter.silence_reason", committed ? stringField(committed, "reason") : undefined);
  if (outcome === "error") {
    runSpan.fail(tally.error ?? (committed ? stringField(committed, "error") : undefined) ?? "run failed", "run_error");
  }
}

/** Reserve the run's budget when this inbox has a wallet. False when there is not enough in it. */
function reserve(run: BatchRun, runSpan: SpanHandle, tally: Tally): boolean {
  const { db, config, batch, guard } = run;
  const account = inboxAccount(run.inboxId);
  if (!walletIsOpen(db, account)) return true;
  try {
    const hold = guard(() =>
      placeHold(db, {
        accountId: account,
        amount: holdMicros(config),
        idempotencyKey: randomUUID(),
        reason: `run ${batch.map((event) => event.id).join(",")}`,
        actor: "runtime",
        ttlMs: Math.max(config.maxWallMsPerRun * 2, 60_000),
      }),
    );
    tally.holdId = hold.id;
    runSpan.event("nightporter.wallet.hold", {
      "nightporter.wallet.hold_id": hold.id,
      "nightporter.wallet.amount_usd": hold.amount / 1_000_000,
    });
    return true;
  } catch (error) {
    if (!(error instanceof LedgerError) || error.code !== "insufficient") throw error;
    runSpan.event("nightporter.wallet.insufficient");
    return false;
  }
}

/**
 * Whatever the models already billed is charged, also when the run was cut short or
 * the lease was lost: the hold is this run's own, so no other worker settles it.
 */
function charge(db: Db, holdId: number, costUsd: number, runSpan: SpanHandle): void {
  const amount = costMicros(costUsd);
  try {
    settleHold(db, holdId, amount);
    runSpan.event("nightporter.wallet.settle", {
      "nightporter.wallet.hold_id": holdId,
      "nightporter.wallet.amount_usd": amount / 1_000_000,
    });
  } catch (error) {
    log.error("worker.wallet_settle_failed", { error: errorMessage(error) });
  }
}

/**
 * Run the engine, settle the events and charge the wallet. False when the run was cut off
 * or there is no money for it, which leaves the events to the worker.
 */
async function runEngine(run: BatchRun, runSpan: SpanHandle, tally: Tally): Promise<boolean> {
  const { db, config, brain, services, inboxId, sessionKey, batch, sessionSignal, fenced, guard } = run;
  const ids = batch.map((event) => event.id);
  const liveRun = services?.live?.begin({ sessionKey, events: batch });
  let soFar: (() => RunSoFar) | undefined;
  try {
    if (!reserve(run, runSpan, tally)) {
      liveRun?.end({ type: "aborted", reason: "not enough in the wallet" });
      return false;
    }
    guard(() => incrementRunsToday(db, inboxId));
    run.onBegin();
    await (run.runner ?? runAgent)({
      db,
      config,
      brain,
      inboxId,
      sessionKey,
      events: batch,
      signal: sessionSignal,
      guard,
      ...(services ? { services } : {}),
      ...(liveRun ? { liveRun } : {}),
      runSpan,
      onConversation: (read) => {
        soFar = read;
      },
      onAgent: (name) => {
        tally.agent = name;
        runSpan.rename(`invoke_agent ${name}`);
        runSpan.set({ "gen_ai.agent.name": name });
      },
      onCommit: (outcome) => {
        tally.committed = outcome;
        if (outcome.type === "error") {
          tally.failed = true;
          const kind = failureKind(outcome.error);
          // A model that did not answer until the time was up may do so later.
          const silent = tally.tokensIn + tally.tokensOut === 0 && ranOutOfTime(outcome.error);
          settleFailure(run, tally, outcome.error, silent ? "error" : kind);
        } else {
          markEventsDone(db, ids);
        }
        run.onSettled();
      },
      onUsage: (usage) => {
        // Counted before the fence: the wallet pays for it even if the lease is gone.
        tally.tokensIn += usage.inputTokens;
        tally.tokensOut += usage.outputTokens;
        tally.costUsd += usage.costUsd;
        const tokens = usage.inputTokens + usage.outputTokens;
        fenced(() => {
          addTokensToday(db, inboxId, tokens);
          if (!run.urgent) addBackgroundTokens(db, inboxId, tokens);
        });
      },
    });
    liveRun?.end(tally.committed ?? { type: "error", error: "run ended without an outcome" });
  } catch (error) {
    // The run can fail before it notices the stop; a stopped task is never retried.
    const taskStopped = !run.runSignal.aborted && fenced(run.taskStopped);
    if (run.runStopped()) {
      try {
        settleStopped(run, tally, soFar?.());
      } finally {
        liveRun?.end({ type: "stopped" });
      }
      return true;
    }
    if (sessionSignal.aborted) {
      const reason = taskStopped ? "task stopped" : isStopped(config) ? "runtime stopped" : "shutdown";
      liveRun?.end({ type: "aborted", reason });
      return false;
    }
    const message = errorMessage(error);
    liveRun?.end({ type: "error", error: message });
    tally.failed = true;
    tally.error = message;
    fenced(() => settleFailure(run, tally, message, failureKind(error)));
  } finally {
    if (tally.holdId !== undefined) charge(db, tally.holdId, tally.costUsd, runSpan);
  }
  return true;
}

/** The operator stopped this run: its events are done with, and the conversation says how far it got. */
function settleStopped(run: BatchRun, tally: Tally, soFar: RunSoFar | undefined): void {
  const { db, inboxId, sessionKey, batch } = run;
  run.fenced(() => {
    recordStoppedRun(db, {
      inboxId,
      sessionKey,
      events: batch,
      soFar,
      usage: { inputTokens: tally.tokensIn, outputTokens: tally.tokensOut, costUsd: tally.costUsd },
      agent: tally.agent === "main" ? undefined : tally.agent,
    });
    markEventsDone(
      db,
      batch.map((event) => event.id),
    );
  });
  tally.committed = { type: "stopped" };
}

/** Record a failed run on its events. One that no model answered gives back its place in the day's budget. */
function settleFailure({ db, inboxId, batch }: BatchRun, tally: Tally, error: string, kind: FailureKind): void {
  const unanswered = kind === "outage" && tally.tokensIn + tally.tokensOut === 0;
  // An error from an attempt that did run must stay: the next run is warned because of it.
  const neverRan =
    unanswered && batch.every((event) => !event.last_error || event.last_error.startsWith(NO_MODEL_ANSWERED));
  markEventsFailed(
    db,
    batch.map((event) => event.id),
    neverRan ? NO_MODEL_ANSWERED + error : error,
    kind,
  );
  if (unanswered) refundRunToday(db, inboxId);
}

/** A low-cardinality trace name: the routine, or what kind of event started the run. */
function runName(sessionKey: string, sources: string[]): string {
  if (sessionKey.startsWith("routine:")) return sessionKey;
  return `run ${sources.join("+") || "event"}`;
}
