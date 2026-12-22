import { brainLabel } from "../../agent/brains/factory.js";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { getBacklogMetrics } from "../../ops/metrics.js";
import { listSilences, silenceStats } from "../../ops/silence.js";
import type { LiveBus } from "../../ops/live.js";
import { getUsage, withApprovalContext } from "./api.js";
import { listMcpServers, listPendingElicitations } from "../../mcp/store.js";
import { listGoals } from "../../memory/goals.js";
import type {
  ApprovalContext, DashboardSnapshot, SnapshotDeferredRow, SnapshotEventRow, SnapshotOutboxRow, SnapshotRunRow, SnapshotTimerRow,
} from "./types.js";


export function getDashboardSnapshot(db: Db, config: Config, live?: LiveBus): DashboardSnapshot {
  const metrics = getBacklogMetrics(db, config);
  const events = db
    .prepare<SnapshotEventRow, []>(
      `SELECT id, source, source_id AS sourceId, session_key AS sessionKey, status, attempts, last_error AS lastError,
              created_at AS createdAt
       FROM events ORDER BY id DESC LIMIT 25`,
    )
    .all();
  const runs = db
    .prepare<SnapshotRunRow, []>(
      `SELECT id, session_key AS sessionKey, outcome, silence_reason AS silenceReason, tokens_in AS tokensIn,
              tokens_out AS tokensOut, created_at AS createdAt
       FROM run_log ORDER BY id DESC LIMIT 25`,
    )
    .all();
  const deferred: SnapshotDeferredRow[] = withApprovalContext(db, config, db
    .prepare<Omit<SnapshotDeferredRow, keyof ApprovalContext | "argumentsJson"> & { arguments: string }, []>(
      `SELECT id, tool_name AS toolName, status, session_key AS sessionKey, arguments_json AS arguments,
              expires_at AS expiresAt, created_at AS createdAt
       FROM deferred_calls
       WHERE status IN ('pending','approved','executed','failed','denied','expired')
       ORDER BY created_at DESC LIMIT 20`,
    )
    .all()).map(({ arguments: argumentsJson, ...row }) => ({ ...row, argumentsJson }));
  const outbox = db
    .prepare<SnapshotOutboxRow, []>(
      `SELECT id, channel, status, substr(body, 1, 160) AS body, created_at AS createdAt, sent_at AS sentAt
       FROM outbox ORDER BY id DESC LIMIT 20`,
    )
    .all();
  const timers = db
    .prepare<SnapshotTimerRow, []>(
      `SELECT id, kind, due_at AS dueAt, status, session_key AS sessionKey, payload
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
    recentSilences: listSilences(db, { limit: 10 }).map((row) => ({
      id: row.id, sessionKey: row.session_key, silenceReason: row.silence_reason, createdAt: row.created_at,
    })),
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
