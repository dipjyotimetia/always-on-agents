import { randomUUID } from "node:crypto";
import { type Db, nowIso, withTransaction } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
import { MAX_DENIAL_REASON } from "../http/ui/types.js";
import { recordAudit } from "../ops/audit.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { startAndEnd } from "../util/text.js";
import { currentTraceParent } from "../ops/telemetry/spans.js";

export type DeferredCall = {
  id: string;
  inbox_id: string;
  session_key: string;
  tool_name: string;
  arguments_json: string;
  status: "pending" | "approved" | "denied" | "expired" | "executed" | "failed";
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  executed_at: string | null;
  /** What the call returned or why it failed; for a denied call, the reason the operator gave. */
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
  db.query(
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
  return db.query<DeferredCall, [string]>(`SELECT * FROM deferred_calls WHERE id = ?`).get(id);
}

/** What waits for the operator now. */
export function pendingApprovalIds(db: Db): string[] {
  return db
    .query<{ id: string }, []>("SELECT id FROM deferred_calls WHERE status = 'pending'")
    .all()
    .map((row) => row.id);
}

export class ApprovalConflict extends Error {}

/** For a decision that came too late: what happened to the call instead. */
export function tooLate({ status }: Pick<DeferredCall, "status">): ApprovalConflict {
  const happened =
    status === "denied"
      ? "it was denied"
      : status === "pending" || status === "expired"
        ? "it expired or was dropped"
        : "it was approved";
  return new ApprovalConflict(`this approval is no longer pending: ${happened}`);
}

/** Why the operator said no, in their words. */
export function denialReason(row: DeferredCall): string | undefined {
  if (row.status !== "denied" || row.result_json === null) return undefined;
  return stringField(recordOrEmpty(tryParseJson(row.result_json)), "reason");
}

type Decision = {
  id: string;
  decision: "approved" | "denied";
  /** Who decided, for the approval history. */
  actor?: string | undefined;
  /** With a denial: what the agent is told to do instead, or why not. */
  reason?: string | undefined;
};

export function resolveDeferredCall(db: Db, opts: Decision): DeferredCall {
  const row = getDeferredCall(db, opts.id);
  if (!row) throw new ApprovalConflict("unknown deferred call");
  if (
    row.status === opts.decision ||
    (opts.decision === "approved" && (row.status === "executed" || row.status === "failed"))
  ) {
    return row;
  }
  const now = nowIso();
  const reason = opts.decision === "denied" ? opts.reason?.trim().slice(0, MAX_DENIAL_REASON) : undefined;
  const result = db
    .query(
      `UPDATE deferred_calls SET status = ?, resolved_at = ?, resolved_by = ?, result_json = ?
     WHERE id = ? AND status = 'pending' AND expires_at > ?`,
    )
    .run(
      opts.decision,
      now,
      opts.actor?.slice(0, 200) ?? null,
      reason ? JSON.stringify({ reason }) : null,
      opts.id,
      now,
    );
  if (result.changes !== 1) throw tooLate(row);
  const resolved = getDeferredCall(db, opts.id);
  if (!resolved) throw new ApprovalConflict("unknown deferred call");
  return resolved;
}

/** Side effects run at most once: false when an attempt was made before, whose outcome nobody knows. */
export function claimExecution(db: Db, id: string): boolean {
  return db.query("INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)").run(id).changes > 0;
}

/** What a call returned, short enough for the prompt of the run that goes on with it, which holds 20,000 characters. */
export const keptOutput = (output: string): string => startAndEnd(output, 18_000);

export function markDeferredExecuted(db: Db, id: string, result: unknown): void {
  db.query(
    `UPDATE deferred_calls
     SET status = 'executed', executed_at = ?, result_json = ?
     WHERE id = ?`,
  ).run(nowIso(), JSON.stringify(result), id);
}

/** `result` is the error, plus `untrusted: true` when a remote server or page may have written it. */
export function markDeferredFailed(db: Db, id: string, error: string, untrusted = false): void {
  db.query(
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
    const expired = db
      .query<DeferredCall, [string]>("SELECT * FROM deferred_calls WHERE status = 'pending' AND expires_at <= ?")
      .all(now);
    for (const call of expired) {
      db.query("UPDATE deferred_calls SET status = 'expired', resolved_at = ? WHERE id = ?").run(now, call.id);
      queueDecision(db, call, "expired");
    }
    return expired.length;
  });
}

/** Queue the event that resumes the session which asked. */
function queueDecision(
  db: Db,
  deferred: DeferredCall,
  decision: "approved" | "denied" | "expired",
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
  reason?: string,
): { deferred: DeferredCall; inserted: boolean; eventId: number | null } {
  return withTransaction(db, () => {
    const deferred = resolveDeferredCall(db, { id: deferredId, decision, actor, reason });
    const result = queueDecision(db, deferred, decision);
    if (result.inserted) {
      const command = stringField(recordOrEmpty(tryParseJson(deferred.arguments_json)), "command");
      recordAudit(db, {
        actor: actor ?? "unknown",
        action: decision === "approved" ? "approval.approve" : "approval.deny",
        target: deferred.id,
        detail: [
          `${deferred.tool_name} in ${deferred.session_key}${command === undefined ? "" : `: ${command}`}`,
          denialReason(deferred),
        ]
          .filter(Boolean)
          .join("; reason: "),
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
  return (
    db.query(`SELECT 1 FROM deferred_calls WHERE ${HANDOVER} AND session_key = ? LIMIT 1`).get(sessionKey) !== null
  );
}
