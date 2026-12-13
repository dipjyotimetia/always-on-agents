import { brainLabel } from "../../agent/brains/factory.js";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { getBacklogMetrics } from "../../ops/metrics.js";
import { listSilences, silenceStats } from "../../ops/silence.js";
import type { LiveBus } from "../../ops/live.js";
import { getUsage } from "./api.js";

export function getDashboardSnapshot(db: Db, config: Config, live?: LiveBus) {
  const metrics = getBacklogMetrics(db, config);
  const events = db
    .prepare(
      `SELECT id, source, source_id, session_key, status, attempts, last_error, created_at
       FROM events ORDER BY id DESC LIMIT 25`,
    )
    .all();
  const runs = db
    .prepare(
      `SELECT id, session_key, outcome, silence_reason, tokens_in, tokens_out, created_at
       FROM run_log ORDER BY id DESC LIMIT 25`,
    )
    .all();
  const deferred = db
    .prepare(
      `SELECT id, tool_name, status, session_key, arguments_json, expires_at, created_at
       FROM deferred_calls
       WHERE status IN ('pending','approved','executed','failed','denied','expired')
       ORDER BY created_at DESC LIMIT 20`,
    )
    .all();
  const outbox = db
    .prepare(
      `SELECT id, channel, status, substr(body, 1, 160) AS body, created_at, sent_at
       FROM outbox ORDER BY id DESC LIMIT 20`,
    )
    .all();
  const timers = db
    .prepare(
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
  };
}
