import type { Attributes, ObservableResult } from "@opentelemetry/api";
import { errorMessage } from "../../util/errors.js";
import { log } from "../log.js";
import { SAFE_LABEL } from "./content.js";
import { currentState } from "./state.js";

export function recordRunMetric(
  attrs: { outcome: string; agent: string; engine: string },
  durationMs: number,
  costUsd: number,
): void {
  const instruments = currentState()?.instruments;
  if (!instruments) return;
  try {
    const labels = { outcome: attrs.outcome, agent: attrs.agent, engine: attrs.engine };
    instruments.runs.add(1, labels);
    instruments.runDuration.record(durationMs / 1000, labels);
    if (costUsd > 0) instruments.runCost.add(costUsd, labels);
  } catch {
    // ignored
  }
}

export function recordModelMetric(
  attrs: { operation: string; provider: string; model: string; errorType?: string },
  durationMs: number,
  usage: { inputTokens: number; outputTokens: number } | undefined,
): void {
  const instruments = currentState()?.instruments;
  if (!instruments) return;
  try {
    const labels: Attributes = {
      "gen_ai.operation.name": attrs.operation,
      "gen_ai.provider.name": attrs.provider,
      "gen_ai.request.model": attrs.model,
      ...(attrs.errorType ? { "error.type": attrs.errorType } : {}),
    };
    instruments.operationDuration.record(durationMs / 1000, labels);
    if (usage) {
      instruments.tokenUsage.record(usage.inputTokens, { ...labels, "gen_ai.token.type": "input" });
      instruments.tokenUsage.record(usage.outputTokens, { ...labels, "gen_ai.token.type": "output" });
    }
  } catch {
    // ignored
  }
}

export function recordToolMetric(attrs: { tool: string; outcome: string }, durationMs: number): void {
  const instruments = currentState()?.instruments;
  if (!instruments) return;
  try {
    // MCP tool names embed a server name; keep them, they are operator-configured and few.
    // A name the model made up (it is model output) collapses to one label.
    const labels = { tool: SAFE_LABEL.test(attrs.tool) ? attrs.tool : "unknown", outcome: attrs.outcome };
    instruments.toolCalls.add(1, labels);
    instruments.toolDuration.record(durationMs / 1000, labels);
  } catch {
    // ignored
  }
}

export type CounterName =
  | "nightporter.lease.lost"
  | "nightporter.brain.fallbacks"
  | "nightporter.delivery.failures"
  | "nightporter.events.dead_lettered"
  | "nightporter.runs.stalled"
  | "nightporter.http.rate_limited"
  | "nightporter.http.funnel_refused";

/** Count a runtime incident. Labels must be low-cardinality (tool, provider, channel, route). */
export function countIncident(name: CounterName, labels: Record<string, string> = {}): void {
  const instruments = currentState()?.instruments;
  if (!instruments) return;
  try {
    let counter = instruments.counters.get(name);
    if (!counter) {
      counter = instruments.meter.createCounter(name, { unit: "1" });
      instruments.counters.set(name, counter);
    }
    counter.add(1, labels);
  } catch {
    // ignored
  }
}

/** Values the gauges read from SQLite at collection time. */
export type RuntimeGauges = {
  eventsByStatus: Record<string, number>;
  oldestPendingAgeSeconds: number;
  outbox: Record<string, number>;
  approvalsPending: number;
  timersActive: number;
  runsToday: number;
  runsLimit: number;
  tokensToday: number;
  tokensLimit: number;
  walletAvailableUsd: number;
};

/** Register observable gauges; read is called once per collection and may throw. */
export function observeRuntime(read: () => RuntimeGauges): void {
  const instruments = currentState()?.instruments;
  if (!instruments) return;
  const { meter } = instruments;
  let cached: { at: number; value: RuntimeGauges | undefined } = { at: 0, value: undefined };
  const snapshot = (): RuntimeGauges | undefined => {
    if (Date.now() - cached.at > 1_000) {
      let value: RuntimeGauges | undefined;
      try {
        value = read();
      } catch {
        value = undefined;
      }
      cached = { at: Date.now(), value };
    }
    return cached.value;
  };
  const gauge = (
    name: string,
    unit: string,
    description: string,
    observe: (g: RuntimeGauges, result: ObservableResult) => void,
  ) => {
    meter.createObservableGauge(name, { unit, description }).addCallback((result) => {
      const value = snapshot();
      if (value) observe(value, result);
    });
  };
  try {
    gauge("nightporter.inbox.events", "{event}", "Inbox events by status", (g, r) => {
      for (const status of ["pending", "running", "failed", "dead", "done"])
        r.observe(g.eventsByStatus[status] ?? 0, { status });
    });
    gauge("nightporter.inbox.oldest_pending_age", "s", "Age of the oldest pending event", (g, r) =>
      r.observe(g.oldestPendingAgeSeconds),
    );
    gauge("nightporter.outbox.messages", "{message}", "Outbox messages by status", (g, r) => {
      for (const status of ["pending", "sending", "failed"]) r.observe(g.outbox[status] ?? 0, { status });
    });
    gauge("nightporter.approvals.pending", "{approval}", "Approvals waiting for the operator", (g, r) =>
      r.observe(g.approvalsPending),
    );
    gauge("nightporter.timers.active", "{timer}", "Active follow-ups and schedules", (g, r) =>
      r.observe(g.timersActive),
    );
    gauge("nightporter.budget.runs", "{run}", "Runs today and the daily cap", (g, r) => {
      r.observe(g.runsToday, { kind: "used" });
      r.observe(g.runsLimit, { kind: "limit" });
    });
    gauge("nightporter.budget.tokens", "{token}", "Tokens today and the daily cap", (g, r) => {
      r.observe(g.tokensToday, { kind: "used" });
      r.observe(g.tokensLimit, { kind: "limit" });
    });
    gauge("nightporter.wallet.available", "USD", "Spend wallet balance available", (g, r) =>
      r.observe(g.walletAvailableUsd),
    );
  } catch (error) {
    log.warn("telemetry.gauges_failed", { error: errorMessage(error) });
  }
}
