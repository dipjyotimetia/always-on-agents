import { loadConfig } from "../core/config.js";
import { openDb, type Db } from "../core/db.js";
import { getBacklogMetrics } from "../ops/metrics.js";
import { resolveDelivery } from "../outbox/store.js";
import { getDeferredCall, submitApproval } from "../permissions/defer.js";
import { recordAudit } from "../ops/audit.js";
import { errorMessage } from "../util/errors.js";
import { parseJson } from "../util/json.js";
import { clearTaint, setStopped } from "./control.js";

/**
 * Commands that work on DATA_DIR directly, without starting the runtime, so
 * they also work while `serve` holds the worker lease. Each prints JSON.
 */
function withDb<T>(fn: (db: Db) => T): void {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  try {
    console.log(JSON.stringify(fn(db), null, 2));
  } finally {
    db.close();
  }
}

export function setStopCommand(stop: boolean): void {
  const config = loadConfig();
  console.log(JSON.stringify(setStopped(config, stop, "local operator"), null, 2));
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

export function approvalListCommand(): void {
  withDb((db) => db.query(
    "SELECT id, session_key, tool_name, created_at, expires_at FROM deferred_calls WHERE status = 'pending' ORDER BY created_at",
  ).all());
}

export function approvalShowCommand(id: string): void {
  withDb((db) => {
    const row = getDeferredCall(db, id);
    if (!row) throw new Error(`no deferred call ${id}`);
    return { ...row, arguments: parseJson(row.arguments_json) };
  });
}

export function approvalDecideCommand(id: string, decision: "approved" | "denied"): void {
  withDb((db) => submitApproval(db, id, decision, "cli"));
}

export function outboxListCommand(uncertain: boolean): void {
  withDb((db) => db.query(`SELECT id, channel, status, attempts, created_at, updated_at, json_extract(meta, '$.error') AS error,
      json_extract(meta, '$.uncertain') AS uncertain,
      'aoa:' || (SELECT value FROM schema_meta WHERE key='instance_id') || ':' || id AS delivery_key
      FROM outbox ${uncertain ? "WHERE status='failed' AND json_extract(meta, '$.uncertain')=1" : ""}
      ORDER BY id DESC LIMIT ?`).all(uncertain ? -1 : 50));
}

export function outboxResolveCommand(id: number, decision: "retry" | "sent" | "missing"): void {
  withDb((db) => {
    if (!resolveDelivery(db, id, decision)) throw new Error("Row missing or wrong state. Check outbox uncertain before retrying.");
    recordAudit(db, { actor: "cli", action: `delivery.${decision}`, target: `message ${id}` });
    return { id, queued: decision !== "sent", decision };
  });
}
