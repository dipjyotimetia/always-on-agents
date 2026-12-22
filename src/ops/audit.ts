import { createHash } from "node:crypto";
import { nowIso, withTransaction, type Db } from "../core/db.js";

/**
 * The audit log: who approved, changed or stopped what. Append-only (triggers refuse
 * UPDATE and DELETE), and each entry's hash covers the entry before it, so editing or
 * removing one breaks every hash after it. Someone who can write the database file could
 * still rewrite the whole chain, or cut entries off its end. That shows only against a
 * hash noted somewhere else: see `verifyAudit` with `head`.
 *
 * Details are for the operator to read back. Never pass secret values or message text.
 */
export type AuditEntry = {
  id: number;
  at: string;
  /** An operator identity such as tailscale:<login>, "cli", or "agent" for what a standing rule let through. */
  actor: string;
  /** What happened, as <subject>.<verb>. */
  action: string;
  target: string;
  detail: string;
  prev_hash: string;
  hash: string;
};

export type AuditInput = { actor: string; action: string; target?: string | undefined; detail?: string | undefined };

/** What the first entry links to. */
export const GENESIS = "0".repeat(64);
const MAX_TARGET = 200;
const MAX_DETAIL = 500;

function hashOf(entry: Omit<AuditEntry, "hash">): string {
  return createHash("sha256")
    .update(
      JSON.stringify([entry.prev_hash, entry.id, entry.at, entry.actor, entry.action, entry.target, entry.detail]),
    )
    .digest("hex");
}

export function recordAudit(db: Db, input: AuditInput): AuditEntry {
  // The write lock is held from the read of the last hash on, so two processes cannot fork the chain.
  return withTransaction(db, () => {
    const last = auditHead(db);
    const entry = {
      id: last.id + 1,
      at: nowIso(),
      actor: input.actor.slice(0, MAX_TARGET),
      action: input.action,
      target: (input.target ?? "").slice(0, MAX_TARGET),
      detail: (input.detail ?? "").slice(0, MAX_DETAIL),
      prev_hash: last.hash,
    };
    const hash = hashOf(entry);
    db.prepare(
      "INSERT INTO audit_log (id, at, actor, action, target, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(entry.id, entry.at, entry.actor, entry.action, entry.target, entry.detail, entry.prev_hash, hash);
    return { ...entry, hash };
  });
}

/** The newest entry's id and hash; id 0 when nothing has been recorded. */
export function auditHead(db: Db): { id: number; hash: string } {
  return (
    db.query<{ id: number; hash: string }, []>("SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1").get() ?? {
      id: 0,
      hash: GENESIS,
    }
  );
}

/** Newest first, from before `cursor` (an entry id). */
export function listAudit(db: Db, limit: number, cursor?: number): AuditEntry[] {
  return db
    .query<AuditEntry, [number, number]>("SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?")
    .all(cursor ?? Number.MAX_SAFE_INTEGER, limit);
}

export type AuditCheck = {
  ok: boolean;
  entries: number;
  /** Hash of the newest entry. Note it elsewhere to detect a rewrite of the whole log later. */
  head: string;
  /** The first entry that does not match what was recorded. */
  brokenAt: number | null;
  problem: string | null;
};

/** Recompute the chain. With `head`, also check that an entry with that hash is still in it. */
export function verifyAudit(db: Db, head?: string): AuditCheck {
  // A plain statement: iterating must not share a cached one with a write on this connection.
  return checkChain(
    db.prepare<AuditEntry, []>("SELECT * FROM audit_log ORDER BY id").iterate(),
    hashOf,
    { id: 0, hash: GENESIS },
    head,
  );
}

/** Walk a hash chain in order, from the entry after `start`. */
export function checkChain<T extends { id: number; prev_hash: string; hash: string }>(
  rows: Iterable<T>,
  hashEntry: (entry: T) => string,
  start: { id: number; hash: string },
  head?: string,
): AuditCheck {
  let previous = start;
  let seen = head === undefined || head === start.hash;
  let entries = 0;
  for (const entry of rows) {
    const problem =
      entry.id !== previous.id + 1
        ? `entry ${previous.id + 1} is missing`
        : entry.prev_hash !== previous.hash || entry.hash !== hashEntry(entry)
          ? `entry ${entry.id} was changed after it was recorded`
          : undefined;
    if (problem) return { ok: false, entries, head: previous.hash, brokenAt: entry.id, problem };
    if (entry.hash === head) seen = true;
    previous = entry;
    entries += 1;
  }
  return {
    ok: seen,
    entries,
    head: previous.hash,
    brokenAt: null,
    problem: seen
      ? null
      : "no entry has the given hash: entries were removed or the log was rewritten since it was noted",
  };
}
