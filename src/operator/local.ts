import { loadConfig } from "../core/config.js";
import { openDb, type Db } from "../core/db.js";
import { getBacklogMetrics } from "../ops/metrics.js";
import { resolveDelivery } from "../outbox/store.js";
import { getDeferredCall, submitApproval } from "../permissions/defer.js";
import { parseJson } from "../util/json.js";
import { clearTaint, setStopped } from "./control.js";

export const localCommands = new Set(["stop", "resume", "approval", "untaint", "metrics", "outbox"]);

export function localControl(cmd: string, args: string[]) {
  const config = loadConfig();
  if (cmd === "stop" || cmd === "resume") return setStopped(config, cmd === "stop", "local operator");
  const db = openDb(config.dbPath);
  try {
    if (cmd === "metrics") return getBacklogMetrics(db, config);
    if (cmd === "outbox") return outbox(db, args);
    if (cmd === "approval") return approval(db, args);
    if (cmd === "untaint" && args[0]) return { sessionKey: args[0], cleared: clearTaint(db, args[0]) };
    throw new Error("Expected untaint <session>");
  } finally {
    db.close();
  }
}

function approval(db: Db, [action, id]: string[]) {
  if (action === "list") return db.query(
    "SELECT id, session_key, tool_name, created_at, expires_at FROM deferred_calls WHERE status = 'pending' ORDER BY created_at",
  ).all();
  if (action === "show" && id) {
    const row = getDeferredCall(db, id);
    if (!row) throw new Error(`no deferred call ${id}`);
    return { ...row, arguments: parseJson(row.arguments_json) };
  }
  if ((action === "approve" || action === "deny") && id) {
    return submitApproval(db, id, action === "approve" ? "approved" : "denied");
  }
  throw new Error("Expected approval list|show|approve|deny [id]");
}

function outbox(db: Db, [action, raw, outcome]: string[]) {
  if (action === "list" || action === "uncertain") {
    const uncertain = action === "uncertain";
    return db.query(`SELECT id, channel, status, attempts, created_at, updated_at, json_extract(meta, '$.error') AS error,
      json_extract(meta, '$.uncertain') AS uncertain,
      'aoa:' || (SELECT value FROM schema_meta WHERE key='instance_id') || ':' || id AS delivery_key
      FROM outbox ${uncertain ? "WHERE status='failed' AND json_extract(meta, '$.uncertain')=1" : ""}
      ORDER BY id DESC LIMIT ?`).all(uncertain ? -1 : 50);
  }
  const id = Number(raw);
  if (raw && /^\d+$/.test(raw) && Number.isSafeInteger(id)) {
    if (action === "retry" || (action === "reconcile" && (outcome === "sent" || outcome === "missing"))) {
      const decision = action === "retry" ? "retry" : outcome === "sent" ? "sent" : "missing";
      if (!resolveDelivery(db, id, decision)) throw new Error("Row missing or wrong state. Check outbox uncertain before retrying.");
      return { id, queued: decision !== "sent", decision };
    }
  }
  throw new Error("Expected outbox list|uncertain|retry <id>|reconcile <id> sent|missing");
}
