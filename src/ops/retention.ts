import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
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
};

function cutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/**
 * Drop history that only grows. Tool replay entries always expire. The rest is
 * pruned only when RETENTION_DAYS is set, and only finished rows: done events,
 * sent or suppressed messages, old search index rows and per-run transcript
 * files. Pending, failed, dead-lettered and uncertain rows, run_log (usage and
 * budgets) and the secret audit stay. A pruned event no longer dedupes a source
 * that redelivers the same id after the retention window.
 */
export function pruneHistory(db: Db, config: Config, now = new Date()): PruneResult {
  const result: PruneResult = { toolReplays: 0, events: 0, outbox: 0, transcriptIndex: 0, transcriptFiles: 0 };
  withTransaction(db, () => {
    result.toolReplays = db.prepare("DELETE FROM tool_idempotency WHERE created_at < ?")
      .run(cutoff(now, TOOL_REPLAY_TTL_DAYS)).changes;
    if (config.retentionDays <= 0) return;
    const before = cutoff(now, config.retentionDays);
    result.events = db.prepare("DELETE FROM events WHERE status = 'done' AND updated_at < ?").run(before).changes;
    result.outbox = db.prepare("DELETE FROM outbox WHERE status IN ('sent','suppressed') AND updated_at < ?")
      .run(before).changes;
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
