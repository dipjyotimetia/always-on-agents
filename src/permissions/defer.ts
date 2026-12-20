import { randomUUID } from "node:crypto";
import type { Db } from "../core/db.js";
import { nowIso } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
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
  opts: { id: string; decision: "approved" | "denied" },
): DeferredCall {
  const row = getDeferredCall(db, opts.id);
  if (!row) throw new ApprovalConflict("unknown deferred call");
  if (row.status === opts.decision ||
      (opts.decision === "approved" && (row.status === "executed" || row.status === "failed"))) {
    return row;
  }
  const now = nowIso();
  const result = db.prepare(
    `UPDATE deferred_calls SET status = ?, resolved_at = ?
     WHERE id = ? AND status = 'pending' AND expires_at > ?`,
  ).run(opts.decision, now, opts.id, now);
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

export function markDeferredFailed(db: Db, id: string, error: string): void {
  db.prepare(
    `UPDATE deferred_calls
     SET status = 'failed', executed_at = ?, result_json = ?
     WHERE id = ?`,
  ).run(nowIso(), JSON.stringify({ error }), id);
}

/** Expire pending deferred calls past expires_at. */
export function expireDeferredCalls(db: Db): number {
  const result = db
    .prepare(
      `UPDATE deferred_calls
       SET status = 'expired', resolved_at = ?
       WHERE status = 'pending' AND expires_at <= ?`,
    )
    .run(nowIso(), nowIso());
  return Number(result.changes);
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
): { deferred: DeferredCall; inserted: boolean; eventId: number | null } {
  return db.transaction(() => {
    const deferred = resolveDeferredCall(db, { id: deferredId, decision });
    const result = insertEvent(db, {
      inboxId: deferred.inbox_id,
      source: "approval",
      sourceId: `${deferredId}:${decision}`,
      sessionKey: deferred.session_key,
      payload: { type: "approval", deferredId, decision },
      // The resumed run links to the run that asked, not to the approval request.
      traceParent: deferred.trace_parent ?? null,
    });
    return { deferred, inserted: result.inserted, eventId: result.event?.id ?? null };
  }).immediate();
}
