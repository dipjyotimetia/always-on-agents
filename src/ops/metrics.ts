import type { Config } from "../core/config.js";
import { hourlyLimitReached, underBackgroundBudget } from "../core/budgets.js";
import type { Db } from "../core/db.js";
import { countByStatus } from "../inbox/store.js";
import { isStopped } from "../core/stop.js";
import { holdMicros, inboxAccount, microsToUsd, walletTotals } from "../wallet/ledger.js";
import type { RuntimeGauges } from "./telemetry/metrics.js";

export type BacklogMetrics = {
  stopped: boolean;
  stopPath: string;
  events: Record<string, number>;
  /** Pending events that failed before and wait for their next try. */
  eventsRetrying: number;
  outboxPending: number;
  outboxSending: number;
  /** Deliveries that gave up or whose outcome is unknown; both wait for the operator. */
  outboxFailed: number;
  deferredPending: number;
  deferredExpired: number;
  activeFollowups: number;
  runsToday: number;
  tokensToday: number;
  runsLimit: number;
  tokensLimit: number;
  /** No run starts until midnight UTC: a daily limit is used up. */
  budgetReached: boolean;
  /** Work the operator is not waiting for has used its part of a daily limit; their messages are still answered. */
  backgroundPaused: boolean;
  /** That work has used its tokens for this hour and goes on in the next. */
  hourlyLimitReached: boolean;
  /** False until the operator funds a wallet. Daily caps still apply either way. */
  walletOpen: boolean;
  walletAvailableUsd: number;
  walletHeldUsd: number;
  /** What a run reserves from the wallet before it starts; with less than this left, none does. */
  walletPerRunUsd: number;
  /** Tool calls in the last 24 hours that stood out as suspicious (src/ops/tool-log.ts). */
  suspiciousCalls: number;
};

/** Run a parameterless `SELECT COUNT(*) AS c` query. */
function count(db: Db, sql: string): number {
  return db.query<{ c: number }, []>(sql).get()?.c ?? 0;
}

export function getBacklogMetrics(db: Db, config: Config, inboxId = "default"): BacklogMetrics {
  const events = countByStatus(db, inboxId);
  const outboxPending = count(db, `SELECT COUNT(*) AS c FROM outbox WHERE status = 'pending'`);
  const outboxSending = count(db, `SELECT COUNT(*) AS c FROM outbox WHERE status = 'sending'`);
  const deferredPending = count(db, `SELECT COUNT(*) AS c FROM deferred_calls WHERE status = 'pending'`);
  const deferredExpired = count(db, `SELECT COUNT(*) AS c FROM deferred_calls WHERE status = 'expired'`);
  const activeFollowups = count(db, `SELECT COUNT(*) AS c FROM timers WHERE kind = 'followup' AND status = 'active'`);
  const day = new Date().toISOString().slice(0, 10);
  const budget = db
    .query<{ runs: number; tokens: number }, [string, string]>(
      `SELECT runs, tokens FROM daily_budget WHERE day = ? AND inbox_id = ?`,
    )
    .get(day, inboxId);
  const runsToday = budget?.runs ?? 0;
  const tokensToday = budget?.tokens ?? 0;
  const wallet = walletTotals(db, inboxAccount(inboxId));

  return {
    stopped: isStopped(config),
    stopPath: config.stopPath,
    events,
    eventsRetrying: count(db, `SELECT COUNT(*) AS c FROM events WHERE status = 'pending' AND last_error IS NOT NULL`),
    outboxPending,
    outboxSending,
    outboxFailed: count(db, `SELECT COUNT(*) AS c FROM outbox WHERE status = 'failed'`),
    deferredPending,
    deferredExpired,
    activeFollowups,
    runsToday,
    tokensToday,
    runsLimit: config.maxRunsPerDay,
    tokensLimit: config.maxTokensPerDay,
    budgetReached: runsToday >= config.maxRunsPerDay || tokensToday >= config.maxTokensPerDay,
    backgroundPaused: !underBackgroundBudget(db, inboxId, config),
    hourlyLimitReached: hourlyLimitReached(db, inboxId, config),
    walletOpen: wallet.open,
    walletAvailableUsd: microsToUsd(wallet.availableMicros),
    walletHeldUsd: microsToUsd(wallet.heldMicros),
    walletPerRunUsd: microsToUsd(holdMicros(config)),
    // Planted text on its own is common in mail and pages, so it does not count here.
    // Spelled as flags <> '' so SQLite can use the partial index tool_calls_flagged.
    suspiciousCalls:
      db
        .query<{ c: number }, [string]>(
          "SELECT COUNT(*) AS c FROM tool_calls WHERE flags <> '' AND flags <> 'planted_text' AND at > ?",
        )
        .get(new Date(Date.now() - 86_400_000).toISOString())?.c ?? 0,
  };
}

export type UsageRow = {
  day: string;
  agent: string;
  runs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
};

/** Midnight UTC `days - 1` days ago, so that a window is whole days, today included, and its total is the sum of its bars. */
function firstDay(days: number): string {
  return `${new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/**
 * Tokens and estimated cost per day and agent (routines count under routine:<name>).
 * Grouped by position: the name `agent` would mean the column, and put every run without one in a single row.
 */
export function getUsageReport(db: Db, days = 7, inboxId = "default"): UsageRow[] {
  return db
    .query<UsageRow, [string, string]>(
      `SELECT substr(created_at, 1, 10) AS day,
            COALESCE(agent, CASE WHEN session_key LIKE 'routine:%' THEN session_key
                                 WHEN session_key LIKE 'task:%' THEN 'task'
                                 WHEN session_key LIKE 'chat:%' THEN 'chat' ELSE 'main' END) AS agent,
            COUNT(*) AS runs,
            COALESCE(SUM(tokens_in), 0) AS tokensIn,
            COALESCE(SUM(tokens_out), 0) AS tokensOut,
            ROUND(COALESCE(SUM(cost_usd), 0), 4) AS costUsd
     FROM run_log WHERE inbox_id = ? AND created_at >= ?
     GROUP BY 1, 2 ORDER BY day DESC, costUsd DESC`,
    )
    .all(inboxId, firstDay(days));
}

/** The same sums over every agent and day. Reads only an index (read_run_log_day), so a dashboard can ask often. */
export function getUsageTotals(db: Db, days = 7, inboxId = "default"): Omit<UsageRow, "day" | "agent"> {
  return (
    db
      .query<Omit<UsageRow, "day" | "agent">, [string, string]>(
        `SELECT COUNT(*) AS runs, COALESCE(SUM(tokens_in), 0) AS tokensIn, COALESCE(SUM(tokens_out), 0) AS tokensOut,
            ROUND(COALESCE(SUM(cost_usd), 0), 4) AS costUsd
     FROM run_log WHERE inbox_id = ? AND created_at >= ?`,
      )
      .get(inboxId, firstDay(days)) ?? { runs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 }
  );
}

/** Values for the OpenTelemetry observable gauges; see observeRuntime in ops/telemetry.ts. */
export function readRuntimeGauges(db: Db, config: Config, inboxId = "default"): RuntimeGauges {
  const backlog = getBacklogMetrics(db, config, inboxId);
  const oldest = db
    .query<{ created_at: string | null }, [string]>(
      `SELECT MIN(created_at) AS created_at FROM events WHERE inbox_id = ? AND status = 'pending'`,
    )
    .get(inboxId)?.created_at;
  const oldestMs = oldest ? Date.parse(oldest) : Number.NaN;
  return {
    eventsByStatus: backlog.events,
    oldestPendingAgeSeconds: Number.isFinite(oldestMs) ? Math.max(0, (Date.now() - oldestMs) / 1000) : 0,
    outbox: {
      pending: backlog.outboxPending,
      sending: backlog.outboxSending,
      failed: count(db, `SELECT COUNT(*) AS c FROM outbox WHERE status = 'failed'`),
    },
    approvalsPending: backlog.deferredPending,
    timersActive: count(db, `SELECT COUNT(*) AS c FROM timers WHERE status = 'active'`),
    runsToday: backlog.runsToday,
    runsLimit: config.maxRunsPerDay,
    tokensToday: backlog.tokensToday,
    tokensLimit: config.maxTokensPerDay,
    walletAvailableUsd: backlog.walletAvailableUsd,
  };
}
