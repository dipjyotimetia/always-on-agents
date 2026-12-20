import { brainLabel } from "../../agent/brains/factory.js";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { getBacklogMetrics } from "../../ops/metrics.js";
import { listSilences, silenceStats } from "../../ops/silence.js";
import type { LiveBus } from "../../ops/live.js";
import { getUsage } from "./api.js";
import { listMcpServers, listPendingElicitations } from "../../mcp/store.js";
import { listGoals } from "../../memory/goals.js";
import type {
  DashboardSnapshot, SnapshotDeferredRow, SnapshotEventRow, SnapshotOutboxRow, SnapshotRunRow, SnapshotTimerRow,
} from "./types.js";


export function getDashboardSnapshot(db: Db, config: Config, live?: LiveBus): DashboardSnapshot {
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
  const goals = goalCounts(config.memoryDir);
  const openOffers = db
    .prepare<{ c: number }, []>(`SELECT COUNT(*) AS c FROM offers WHERE inbox_id = 'default' AND status = 'sent'`)
    .get()?.c ?? 0;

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
    goals,
    offers: { open: openOffers },
  };
}

/** Goal counts for the dashboard; a goals directory that cannot be listed counts as none. */
function goalCounts(memoryDir: string): { active: number; total: number } {
  try {
    const goals = listGoals(memoryDir);
    return { active: goals.filter((goal) => goal.status === "active").length, total: goals.length };
  } catch {
    return { active: 0, total: 0 };
  }
}
