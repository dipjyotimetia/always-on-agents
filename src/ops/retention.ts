import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { pruneToolLog } from "./tool-log.js";
import type { Config } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";

/** How long a tool replay entry is kept: long enough for any retry of the same run. */
export const TOOL_REPLAY_TTL_DAYS = 7;

export type PruneResult = {
  toolReplays: number;
  events: number;
  outbox: number;
  transcriptIndex: number;
  transcriptFiles: number;
  sessions: number;
  approvals: number;
  toolCalls: number;
};

function cutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/**
 * Drop history that only grows. Tool replay entries always expire. The rest is
 * pruned only when RETENTION_DAYS is set, and only finished rows: done events,
 * sent or suppressed messages, old search index rows and per-run transcript
 * files. One-off sessions (background tasks and events without a session) and
 * closed ones go too once nothing is waiting in them, as do approvals that are
 * settled, and logged tool calls; conversations you can return to stay, and so does the
 * event that started a background task while anything is open in the task. Pending, failed, dead-lettered and uncertain rows, run_log (usage and
 * budgets), the audit log and the secret audit stay. A pruned event no longer dedupes a source
 * that redelivers the same id after the retention window.
 */
export function pruneHistory(db: Db, config: Config, now = new Date()): PruneResult {
  const result: PruneResult = { toolReplays: 0, events: 0, outbox: 0, transcriptIndex: 0, transcriptFiles: 0, sessions: 0, approvals: 0, toolCalls: 0 };
  withTransaction(db, () => {
    result.toolReplays = db.prepare("DELETE FROM tool_idempotency WHERE created_at < ?")
      .run(cutoff(now, TOOL_REPLAY_TTL_DAYS)).changes;
    if (config.retentionDays <= 0) return;
    const before = cutoff(now, config.retentionDays);
    // A task that waits is known only by its first event: its goal, its parent and whether it was
    // stopped. A dead event counts as open, since the operator can retry it.
    result.events = db.prepare(
      `DELETE FROM events WHERE status = 'done' AND updated_at < ?
         AND NOT (source = 'task' AND session_key IS NOT NULL AND (
           EXISTS (SELECT 1 FROM events e WHERE e.session_key = events.session_key AND e.status <> 'done')
           OR EXISTS (SELECT 1 FROM deferred_calls d WHERE d.session_key = events.session_key AND d.status IN ('pending','approved'))
           OR EXISTS (SELECT 1 FROM timers t WHERE t.session_key = events.session_key AND t.status = 'active')))`,
    ).run(before).changes;
    result.outbox = db.prepare("DELETE FROM outbox WHERE status IN ('sent','suppressed') AND updated_at < ?")
      .run(before).changes;
    result.sessions = db.prepare(
      `DELETE FROM sessions WHERE updated_at < ?
         AND (status = 'closed' OR session_key LIKE 'task:%' OR session_key LIKE 'ephemeral:%')
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_key = sessions.session_key AND e.status IN ('pending','running'))
         AND NOT EXISTS (SELECT 1 FROM deferred_calls d WHERE d.session_key = sessions.session_key AND d.status IN ('pending','approved'))
         AND NOT EXISTS (SELECT 1 FROM timers t WHERE t.session_key = sessions.session_key AND t.status = 'active')`,
    ).run(before).changes;
    const settled = `status IN ('denied','expired','executed','failed') AND COALESCE(executed_at, resolved_at, created_at) < ?`;
    db.prepare(`DELETE FROM deferred_execution_attempts WHERE deferred_id IN (SELECT id FROM deferred_calls WHERE ${settled})`).run(before);
    result.approvals = db.prepare(`DELETE FROM deferred_calls WHERE ${settled}`).run(before).changes;
    // At most once a day: each cut leaves an entry in the audit log.
    if (db.query("SELECT 1 FROM tool_calls WHERE at < ? LIMIT 1").get(cutoff(now, config.retentionDays + 1))) {
      result.toolCalls = pruneToolLog(db, before);
    }
    result.transcriptIndex = db.prepare("DELETE FROM transcript_fts WHERE at < ?").run(before).changes;
  });
  if (config.retentionDays > 0) result.transcriptFiles = pruneFiles(config.transcriptsDir, now.getTime() - config.retentionDays * 86_400_000);
  return result;
}

function pruneFiles(dir: string, olderThanMs: number): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const stat = statSync(file);
      if (stat.isFile() && stat.mtimeMs < olderThanMs) {
        rmSync(file, { force: true });
        removed++;
      }
    } catch {
      // Removed meanwhile; nothing to do.
    }
  }
  return removed;
}
