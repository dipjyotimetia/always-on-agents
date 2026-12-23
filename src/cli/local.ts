import { existsSync } from "node:fs";
import { loadConfig } from "../core/config.js";
import { openDb, type Db } from "../core/db.js";
import { getBacklogMetrics } from "../ops/metrics.js";
import { resolveDelivery } from "../outbox/store.js";
import { getDeferredCall, submitApproval } from "../permissions/defer.js";
import { recordAudit } from "../ops/audit.js";
import { errorMessage } from "../util/errors.js";
import { parseJson } from "../util/json.js";
import { print, printRows, when, type OutputOptions } from "./output.js";
import { clearTaint, setStopped } from "../operator/control.js";

/**
 * Commands that work on DATA_DIR directly, without starting the runtime, so
 * they also work while `serve` holds the worker lease. Lists are a table on a
 * terminal; everything else is JSON.
 */
function withDb<T>(fn: (db: Db) => T, show: (result: T) => void = (result) => print(result, true)): void {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  try {
    show(fn(db));
  } finally {
    db.close();
  }
}

export function setStopCommand(stop: boolean): void {
  const config = loadConfig();
  console.log(JSON.stringify(setStopped(config, stop, "local operator"), null, 2));
  if (!existsSync(config.dbPath)) {
    // Another user, folder or settings file than the agent's: it would go on while this says stopped.
    console.error(
      `No agent has run with its data in ${config.dataDir}. If yours keeps it elsewhere, this did not reach it: run this as the agent's user, with the same DATA_DIR or NIGHTPORTER_ENV_FILE.`,
    );
    process.exitCode = 1;
    return;
  }
  try {
    const db = openDb(config.dbPath);
    try {
      recordAudit(db, { actor: "cli", action: stop ? "agent.stop" : "agent.resume" });
    } finally {
      db.close();
    }
  } catch (error) {
    // The kill switch must work when the database does not.
    console.error(`not written to the audit log: ${errorMessage(error)}`);
  }
}

export function metricsCommand(): void {
  const config = loadConfig();
  withDb((db) => getBacklogMetrics(db, config));
}

export function untaintCommand(sessionKey: string): void {
  withDb((db) => {
    const cleared = clearTaint(db, sessionKey);
    if (cleared) recordAudit(db, { actor: "cli", action: "session.untaint", target: sessionKey });
    return { sessionKey, cleared };
  });
}

type WaitingRow = { id: string; session_key: string; tool_name: string; created_at: string; expires_at: string };

export function approvalListCommand(options: OutputOptions): void {
  withDb(
    (db) =>
      db
        .query<WaitingRow, []>(
          "SELECT id, session_key, tool_name, created_at, expires_at FROM deferred_calls WHERE status = 'pending' ORDER BY created_at",
        )
        .all(),
    (rows) =>
      printRows(
        rows,
        [
          { header: "ID", value: (row) => row.id },
          { header: "TOOL", value: (row) => row.tool_name },
          { header: "ASKED", value: (row) => when(row.created_at) },
          { header: "EXPIRES", value: (row) => when(row.expires_at) },
          { header: "SESSION", value: (row) => row.session_key, fill: true },
        ],
        { ...options, empty: "nothing waits for approval" },
      ),
  );
}

export function approvalShowCommand(id: string): void {
  withDb((db) => {
    const row = getDeferredCall(db, id);
    if (!row) throw new Error(`no deferred call ${id}`);
    return { ...row, arguments: parseJson(row.arguments_json) };
  });
}

export function approvalDecideCommand(id: string, decision: "approved" | "denied", reason?: string): void {
  withDb((db) => submitApproval(db, id, decision, "cli", reason));
}

type DeliveryRow = {
  id: number;
  channel: string;
  status: string;
  attempts: number;
  created_at: string;
  updated_at: string;
  error: string | null;
  uncertain: number | null;
  delivery_key: string;
};

export function outboxListCommand(uncertain: boolean, options: OutputOptions): void {
  withDb(
    (db) =>
      db
        .query<DeliveryRow, [number]>(
          `SELECT id, channel, status, attempts, created_at, updated_at, json_extract(meta, '$.error') AS error,
      json_extract(meta, '$.uncertain') AS uncertain,
      'nightporter:' || (SELECT value FROM schema_meta WHERE key='instance_id') || ':' || id AS delivery_key
      FROM outbox ${uncertain ? "WHERE status='failed' AND json_extract(meta, '$.uncertain')=1" : ""}
      ORDER BY id DESC LIMIT ?`,
        )
        .all(uncertain ? -1 : 50),
    (rows) =>
      printRows(
        rows,
        [
          { header: "ID", value: (row) => row.id, right: true },
          { header: "WHEN", value: (row) => when(row.created_at) },
          { header: "CHANNEL", value: (row) => row.channel },
          { header: "STATUS", value: (row) => (row.uncertain ? `${row.status}, may have arrived` : row.status) },
          { header: "TRIES", value: (row) => row.attempts, right: true },
          { header: "ERROR", value: (row) => row.error, fill: true },
        ],
        { ...options, empty: uncertain ? "no uncertain deliveries" : "nothing sent yet" },
      ),
  );
}

export function outboxResolveCommand(id: number, decision: "retry" | "sent" | "missing"): void {
  withDb((db) => {
    if (!resolveDelivery(db, id, decision))
      throw new Error("Row missing or wrong state. Check outbox uncertain before retrying.");
    recordAudit(db, { actor: "cli", action: `delivery.${decision}`, target: `message ${id}` });
    return { id, queued: decision !== "sent", decision };
  });
}
