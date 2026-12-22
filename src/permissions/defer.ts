import { randomUUID } from "node:crypto";
import type { Db } from "../core/db.js";
import { nowIso, withTransaction } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
import { recordAudit } from "../ops/audit.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { currentTraceParent } from "../ops/telemetry.js";

export type DeferredCall = {
  id: string;
  inbox_id: string;
  session_key: string;
  tool_name: string;
  arguments_json: string;
  status:
    | "pending"
    | "approved"
    | "denied"
    | "expired"
    | "executed"
    | "failed";
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  executed_at: string | null;
  result_json: string | null;
  /** Who decided: an operator identity such as tailscale:<login> or discord:<user id>. */
  resolved_by?: string | null;
  /** The trace of the run that deferred the call, so the resumed run can link to it. */
  trace_parent?: string | null;
};

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export function createDeferredCall(
  db: Db,
  opts: {
    inboxId?: string;
    sessionKey: string;
    toolName: string;
    args: unknown;
    ttlMs?: number;
  },
): DeferredCall {
  const id = randomUUID();
  const expires = new Date(Date.now() + (opts.ttlMs ?? DEFAULT_TTL_MS)).toISOString();
  db.prepare(
    `INSERT INTO deferred_calls
      (id, inbox_id, session_key, tool_name, arguments_json, expires_at, trace_parent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    opts.inboxId ?? "default",
    opts.sessionKey,
    opts.toolName,
    JSON.stringify(opts.args),
    expires,
    currentTraceParent() ?? null,
  );
  const created = getDeferredCall(db, id);
  if (!created) throw new Error(`deferred call ${id} missing after insert`);
  return created;
}

export function getDeferredCall(db: Db, id: string): DeferredCall | null {
  return db.prepare<DeferredCall, [string]>(`SELECT * FROM deferred_calls WHERE id = ?`).get(id);
}

export class ApprovalConflict extends Error {}

export function resolveDeferredCall(
  db: Db,
  opts: { id: string; decision: "approved" | "denied"; actor?: string },
): DeferredCall {
  const row = getDeferredCall(db, opts.id);
  if (!row) throw new ApprovalConflict("unknown deferred call");
  if (row.status === opts.decision ||
      (opts.decision === "approved" && (row.status === "executed" || row.status === "failed"))) {
    return row;
  }
  const now = nowIso();
  const result = db.prepare(
    `UPDATE deferred_calls SET status = ?, resolved_at = ?, resolved_by = ?
     WHERE id = ? AND status = 'pending' AND expires_at > ?`,
  ).run(opts.decision, now, opts.actor?.slice(0, 200) ?? null, opts.id, now);
  if (result.changes !== 1) throw new ApprovalConflict("deferred call is no longer pending");
  const resolved = getDeferredCall(db, opts.id);
  if (!resolved) throw new ApprovalConflict("unknown deferred call");
  return resolved;
}

export function markDeferredExecuted(
  db: Db,
  id: string,
  result: unknown,
): void {
  db.prepare(
    `UPDATE deferred_calls
     SET status = 'executed', executed_at = ?, result_json = ?
     WHERE id = ?`,
  ).run(nowIso(), JSON.stringify(result), id);
}

/** `result` is the error, plus `untrusted: true` when a remote server or page may have written it. */
export function markDeferredFailed(db: Db, id: string, error: string, untrusted = false): void {
  db.prepare(
    `UPDATE deferred_calls
     SET status = 'failed', executed_at = ?, result_json = ?
     WHERE id = ?`,
  ).run(nowIso(), JSON.stringify(untrusted ? { error, untrusted } : { error }), id);
}

/**
 * Expire pending calls past expires_at, and wake each session that was waiting
 * on one, so it can say so or carry on instead of ending in silence.
 */
export function expireDeferredCalls(db: Db): number {
  return withTransaction(db, () => {
    const now = nowIso();
    const expired = db.query<DeferredCall, [string]>(
      "SELECT * FROM deferred_calls WHERE status = 'pending' AND expires_at <= ?",
    ).all(now);
    for (const call of expired) {
      db.prepare("UPDATE deferred_calls SET status = 'expired', resolved_at = ? WHERE id = ?").run(now, call.id);
      queueDecision(db, call, "expired");
    }
    return expired.length;
  });
}

/** Queue the event that resumes the session which asked. */
function queueDecision(
  db: Db, deferred: DeferredCall, decision: "approved" | "denied" | "expired",
): ReturnType<typeof insertEvent> {
  return insertEvent(db, {
    inboxId: deferred.inbox_id,
    source: "approval",
    sourceId: `${deferred.id}:${decision}`,
    sessionKey: deferred.session_key,
    payload: { type: "approval", deferredId: deferred.id, decision },
    // The resumed run links to the run that asked, not to the approval request.
    traceParent: deferred.trace_parent ?? null,
  });
}

/** Dangerous-action classifier (auto mode stand-in). */
export function classifyRisk(
  toolName: string,
  args: Record<string, unknown>,
): "allow" | "block" | "defer" {
  if (
    toolName === "request_approval" ||
    toolName === "send_external" ||
    toolName === "proxied_request"
  ) {
    return "defer";
  }
  if (toolName === "mark_progress_complete") {
    return "allow";
  }
  if (toolName === "shell" || toolName === "bash") {
    const { command } = args;
    const cmd = String(command ?? "");
    if (
      /\b(rm\s+-rf|mkfs|dd\s+if=|curl\s+[^\n]*\|\s*(ba)?sh|wget\s+[^\n]*\|\s*(ba)?sh|chmod\s+777)\b/i.test(
        cmd,
      )
    ) {
      return "block";
    }
    if (/\b(curl|wget|nc|ncat|ssh|scp)\b/i.test(cmd)) {
      return "defer";
    }
  }
  if (toolName === "write_memory") {
    const { provenance, path } = args;
    const prov = String(provenance ?? "");
    const p = String(path ?? "");
    if (p === "instructions.md") return "block";
    if (prov === "user" && !p.startsWith("notes/preferences")) return "defer";
  }
  return "allow";
}

/**
 * Record an operator decision and queue the approval event that resumes the session,
 * in one transaction. Shared by the HTTP endpoint and chat adapters.
 */
export function submitApproval(
  db: Db,
  deferredId: string,
  decision: "approved" | "denied",
  /** Who decided, for the approval history. */
  actor?: string,
): { deferred: DeferredCall; inserted: boolean; eventId: number | null } {
  return withTransaction(db, () => {
    const deferred = resolveDeferredCall(db, { id: deferredId, decision, ...(actor ? { actor } : {}) });
    const result = queueDecision(db, deferred, decision);
    if (result.inserted) {
      const command = stringField(recordOrEmpty(tryParseJson(deferred.arguments_json)), "command");
      recordAudit(db, {
        actor: actor ?? "unknown", action: decision === "approved" ? "approval.approve" : "approval.deny", target: deferred.id,
        detail: `${deferred.tool_name} in ${deferred.session_key}${command === undefined ? "" : `: ${command}`}`,
      });
    }
    return { deferred, inserted: result.inserted, eventId: result.event?.id ?? null };
  });
}

const HANDOVER = "status = 'pending' AND tool_name IN ('browser_handover', 'sdk:browser_handover')";

/** Requests that the operator do a step in the agent's browser. */
export function pendingHandovers(db: Db): DeferredCall[] {
  return db.query<DeferredCall, []>(`SELECT * FROM deferred_calls WHERE ${HANDOVER} ORDER BY created_at DESC`).all();
}

export function hasPendingHandover(db: Db, sessionKey: string): boolean {
  return db.query(`SELECT 1 FROM deferred_calls WHERE ${HANDOVER} AND session_key = ? LIMIT 1`).get(sessionKey) !== null;
}
