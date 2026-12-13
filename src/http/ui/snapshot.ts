import { brainLabel } from "../../agent/brains/factory.js";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { getBacklogMetrics } from "../../ops/metrics.js";
import { listSilences, silenceStats } from "../../ops/silence.js";
import type { LiveBus } from "../../ops/live.js";
import { getUsage } from "./api.js";
import { listMcpServers, listPendingElicitations } from "../../mcp/store.js";

type SnapshotEventRow = {
  id: number; source: string; source_id: string; session_key: string | null; status: string;
  attempts: number; last_error: string | null; created_at: string;
};
type SnapshotRunRow = {
  id: number; session_key: string | null; outcome: string; silence_reason: string | null;
  tokens_in: number | null; tokens_out: number | null; created_at: string;
};
type SnapshotDeferredRow = {
  id: string; tool_name: string; status: string; session_key: string; arguments_json: string;
  expires_at: string; created_at: string;
};
type SnapshotOutboxRow = {
  id: number; channel: string; status: string; body: string; created_at: string; sent_at: string | null;
};
type SnapshotTimerRow = {
  id: number; kind: string; due_at: string; status: string; session_key: string | null; payload: string;
};

export function getDashboardSnapshot(db: Db, config: Config, live?: LiveBus) {
  const metrics = getBacklogMetrics(db, config);
  const events = db
    .prepare<SnapshotEventRow, []>(
      `SELECT id, source, source_id, session_key, status, attempts, last_error, created_at
       FROM events ORDER BY id DESC LIMIT 25`,
    )
    .all();
  const runs = db
    .prepare<SnapshotRunRow, []>(
      `SELECT id, session_key, outcome, silence_reason, tokens_in, tokens_out, created_at
       FROM run_log ORDER BY id DESC LIMIT 25`,
    )
    .all();
  const deferred = db
    .prepare<SnapshotDeferredRow, []>(
      `SELECT id, tool_name, status, session_key, arguments_json, expires_at, created_at
       FROM deferred_calls
       WHERE status IN ('pending','approved','executed','failed','denied','expired')
       ORDER BY created_at DESC LIMIT 20`,
    )
    .all();
  const outbox = db
    .prepare<SnapshotOutboxRow, []>(
      `SELECT id, channel, status, substr(body, 1, 160) AS body, created_at, sent_at
       FROM outbox ORDER BY id DESC LIMIT 20`,
    )
    .all();
  const timers = db
    .prepare<SnapshotTimerRow, []>(
      `SELECT id, kind, due_at, status, session_key, payload
       FROM timers WHERE status = 'active' ORDER BY due_at ASC LIMIT 15`,
    )
    .all();

  return {
    at: new Date().toISOString(),
    ...brainLabel(config),
    metrics,
    silence: silenceStats(db),
    recentSilences: listSilences(db, { limit: 10 }),
    events,
    runs,
    deferred,
    outbox,
    timers,
    active: live?.active() ?? [],
    usage: getUsage(db, 14),
    engine: config.engine,
    agentName: config.agentName,
    tailscale: config.tailscaleUsers.length > 0,
    mcp: { servers: listMcpServers(db), elicitations: listPendingElicitations(db) },
  };
}
