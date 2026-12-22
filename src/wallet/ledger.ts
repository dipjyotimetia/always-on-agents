import type { Config } from "../core/config.js";
import { nowIso, withTransaction, type Db } from "../core/db.js";

/** One million micro-USD is one US dollar. Amounts in the ledger are integers. */
export const MICRO_USD = 1_000_000;

const ACCOUNT = /^(inbox|session):[A-Za-z0-9_.:@/-]{1,160}$/;
const IDEMPOTENCY = /^[\w.:@#/-]{1,200}$/;

export type LedgerKind = "fund" | "debit" | "hold" | "release" | "commit" | "transfer_in" | "transfer_out";
export type LedgerActor = "operator" | "runtime" | "approval" | "tool";
export type LedgerCode = "insufficient" | "conflict" | "invalid";

export class LedgerError extends Error {
  readonly code: LedgerCode;

  constructor(code: LedgerCode, message: string) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }

  get status(): number {
    return this.code === "invalid" ? 400 : 409;
  }
}

type Entry = {
  id: number;
  account_id: string;
  kind: LedgerKind;
  amount: number;
  idempotency_key: string;
  hold_id: number | null;
  reason: string;
  actor: LedgerActor;
  expires_at: string | null;
  created_at: string;
};

export type WalletTotals = {
  open: boolean;
  availableMicros: number;
  heldMicros: number;
  spentMicros: number;
  creditedMicros: number;
};

export type WalletEntryView = {
  id: number;
  kind: LedgerKind;
  amountUsd: number;
  reason: string;
  actor: LedgerActor;
  createdAt: string;
  expiresAt: string | null;
};

export type WalletView = WalletTotals & {
  accountId: string;
  availableUsd: number;
  heldUsd: number;
  spentUsd: number;
  creditedUsd: number;
  entries: WalletEntryView[];
};

type Post = {
  accountId: string;
  amount: number;
  idempotencyKey: string;
  reason: string;
  actor: LedgerActor;
};

export function inboxAccount(inboxId: string): string {
  return accountId(`inbox:${inboxId}`);
}

export function accountId(value: string): string {
  if (!ACCOUNT.test(value)) throw new LedgerError("invalid", "invalid wallet account");
  return value;
}

/** Parse a USD string such as "5" or "0.25" into micro-USD. At most 6 decimal places. */
export function parseUsd(raw: string): number {
  const text = raw.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(text)) {
    throw new LedgerError("invalid", "amount must be a USD value with up to 6 decimal places");
  }
  const [whole, frac = ""] = text.split(".");
  const micros = Number(whole) * MICRO_USD + Number(frac.padEnd(6, "0"));
  if (!Number.isSafeInteger(micros) || micros < 1) {
    throw new LedgerError("invalid", "amount must be at least 0.000001 USD");
  }
  return micros;
}

export function microsToUsd(micros: number): number {
  return micros / MICRO_USD;
}

/** Micro-USD reserved before a run when the wallet is open. Matches MAX_BUDGET_USD_PER_RUN. */
export function holdMicros(config: Pick<Config, "maxBudgetUsdPerRun">): number {
  const micros = Math.round(config.maxBudgetUsdPerRun * MICRO_USD);
  if (!Number.isSafeInteger(micros) || micros < 1) return 1;
  return micros;
}

/**
 * A run's model cost in micro-USD, from the USD summed per model call at each
 * answering model's price (src/ops/pricing.ts). Any non-zero cost is at least one micro-USD.
 */
export function costMicros(costUsd: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.max(1, Math.round(costUsd * MICRO_USD));
}

export function walletIsOpen(db: Db, account: string): boolean {
  return (
    db
      .query("SELECT 1 FROM wallet_entries WHERE account_id = ? AND kind IN ('fund','transfer_in') LIMIT 1")
      .get(account) !== null
  );
}

export function walletCanCoverRun(db: Db, account: string, reservation: number): boolean {
  if (!walletIsOpen(db, account)) return true;
  return walletTotals(db, account).availableMicros >= reservation;
}

export function walletTotals(db: Db, account: string, now = nowIso()): WalletTotals {
  // Each run adds entries and asks for these sums several times, so they read only an index (read_wallet_sums).
  const sums = db
    .prepare<{ credited: number; spent: number }, [string]>(
      `SELECT
       (SELECT COALESCE(SUM(amount), 0) FROM wallet_entries WHERE account_id = ?1 AND kind IN ('fund','transfer_in')) AS credited,
       (SELECT COALESCE(SUM(amount), 0) FROM wallet_entries WHERE account_id = ?1 AND kind IN ('debit','commit','transfer_out')) AS spent`,
    )
    .get(account);
  const holds = db
    .prepare<{ remaining: number }, [string, string]>(
      `SELECT h.amount - COALESCE((
       SELECT SUM(c.amount) FROM wallet_entries c
       WHERE c.hold_id = h.id AND c.kind IN ('commit','release')
     ), 0) AS remaining
     FROM wallet_entries h
     WHERE +h.account_id = ? AND h.kind = 'hold' AND h.expires_at > ?`, // "+": pick the few open ones by date, not every hold of the account
    )
    .all(account, now);
  const held = holds.reduce((sum, row) => sum + Math.max(0, row.remaining), 0);
  const credited = sums?.credited ?? 0;
  const spent = sums?.spent ?? 0;
  return {
    open: walletIsOpen(db, account),
    availableMicros: credited - spent - held,
    heldMicros: held,
    spentMicros: spent,
    creditedMicros: credited,
  };
}

export function walletView(db: Db, account: string, limit = 20): WalletView {
  const id = accountId(account);
  const totals = walletTotals(db, id);
  const rows = db
    .prepare<Entry, [string, number]>(`SELECT * FROM wallet_entries WHERE account_id = ? ORDER BY id DESC LIMIT ?`)
    .all(id, limit);
  return {
    accountId: id,
    ...totals,
    availableUsd: microsToUsd(totals.availableMicros),
    heldUsd: microsToUsd(totals.heldMicros),
    spentUsd: microsToUsd(totals.spentMicros),
    creditedUsd: microsToUsd(totals.creditedMicros),
    entries: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      amountUsd: microsToUsd(row.amount),
      reason: row.reason,
      actor: row.actor,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    })),
  };
}

export function fundAccount(db: Db, post: Post): Entry {
  return postEntry(db, { ...normalize(post), kind: "fund" });
}

export function debitAccount(db: Db, post: Post): Entry {
  const input = normalize(post);
  return withTransaction(db, () => {
    const existing = findKey(db, input.accountId, input.idempotencyKey);
    if (existing) return samePost(existing, "debit", input.amount);
    assertAvailable(db, input.accountId, input.amount);
    return insertEntry(db, { ...input, kind: "debit" });
  });
}

export function placeHold(db: Db, post: Post & { ttlMs: number }): Entry {
  const input = normalize(post);
  if (!Number.isSafeInteger(post.ttlMs) || post.ttlMs < 1) {
    throw new LedgerError("invalid", "hold ttl must be a positive integer");
  }
  return withTransaction(db, () => {
    const existing = findKey(db, input.accountId, input.idempotencyKey);
    if (existing) return samePost(existing, "hold", input.amount);
    assertAvailable(db, input.accountId, input.amount);
    const expires = new Date(Date.now() + post.ttlMs).toISOString();
    return insertEntry(db, { ...input, kind: "hold", expiresAt: expires });
  });
}

/**
 * Turn a hold into a charge of `commitAmount` and release the rest. A run can
 * cost more than was held for it, or outlive its hold; the part the hold does not
 * cover is debited from the balance, which never goes below zero.
 * A second call finishes or no-ops; it does not charge again.
 * `commitAmount` of 0 releases the whole hold.
 */
export function settleHold(db: Db, holdId: number, commitAmount: number): void {
  if (!Number.isSafeInteger(holdId) || holdId < 1) throw new LedgerError("invalid", "invalid hold");
  if (!Number.isSafeInteger(commitAmount) || commitAmount < 0) {
    throw new LedgerError("invalid", "commit amount must be a non-negative integer");
  }
  withTransaction(db, () => {
    const hold = db.prepare<Entry, [number]>(`SELECT * FROM wallet_entries WHERE id = ?`).get(holdId);
    if (hold?.kind !== "hold") throw new LedgerError("invalid", "unknown hold");
    const commitKey = `hold:${hold.id}:commit`;
    const releaseKey = `hold:${hold.id}:release`;
    const existingCommit = findKey(db, hold.account_id, commitKey);
    const existingRelease = findKey(db, hold.account_id, releaseKey);
    const already = (existingCommit?.amount ?? 0) + (existingRelease?.amount ?? 0);
    if (already >= hold.amount) {
      if (!existingCommit && existingRelease?.reason === HOLD_EXPIRED) debitOverrun(db, hold, commitAmount);
      return;
    }
    const committed = existingCommit?.amount ?? Math.min(commitAmount, hold.amount - already);
    if (!existingCommit && committed > 0) {
      insertEntry(db, {
        accountId: hold.account_id,
        kind: "commit",
        amount: committed,
        idempotencyKey: commitKey,
        reason: hold.reason,
        actor: "runtime",
        holdId: hold.id,
      });
    }
    const rest = hold.amount - committed - (existingRelease?.amount ?? 0);
    if (!existingRelease && rest > 0) {
      insertEntry(db, {
        accountId: hold.account_id,
        kind: "release",
        amount: rest,
        idempotencyKey: releaseKey,
        reason: hold.reason,
        actor: "runtime",
        holdId: hold.id,
      });
    }
    if (!existingCommit) debitOverrun(db, hold, commitAmount - committed);
  });
}

const HOLD_EXPIRED = "hold expired";

function debitOverrun(db: Db, hold: Entry, owed: number): void {
  const amount = Math.min(owed, walletTotals(db, hold.account_id).availableMicros);
  const key = `hold:${hold.id}:overrun`;
  if (amount <= 0 || findKey(db, hold.account_id, key)) return;
  insertEntry(db, {
    accountId: hold.account_id,
    kind: "debit",
    amount,
    idempotencyKey: key,
    reason: `${hold.reason} (beyond the hold)`,
    actor: "runtime",
  });
}

/** Up to when each database's expired holds are released: a hold that expired before then is settled. */
const releasedUpTo = new WeakMap<Db, string>();

/**
 * Write release rows for holds whose ttl has passed, so the ledger shows why the funds returned.
 * This runs every few seconds, so it looks only at the holds that expired since the last time.
 */
export function releaseExpiredHolds(db: Db, now = nowIso()): number {
  const last = releasedUpTo.get(db) ?? "";
  // After the clock was set back, a hold can expire before `last` again.
  const since = last <= now ? last : "";
  const released = withTransaction(db, () => {
    const holds = db
      .prepare<Entry & { remaining: number }, [string, string]>(
        `SELECT * FROM (
         SELECT h.*, h.amount - COALESCE((
           SELECT SUM(c.amount) FROM wallet_entries c WHERE c.hold_id = h.id AND c.kind IN ('commit','release')
         ), 0) AS remaining
         FROM wallet_entries h WHERE h.kind = 'hold' AND h.expires_at >= ? AND h.expires_at <= ?
       ) WHERE remaining > 0`,
      )
      .all(since, now);
    for (const hold of holds) {
      insertEntry(db, {
        accountId: hold.account_id,
        kind: "release",
        amount: hold.remaining,
        idempotencyKey: `hold:${hold.id}:release`,
        reason: HOLD_EXPIRED,
        actor: "runtime",
        holdId: hold.id,
      });
    }
    return holds.length;
  });
  // Never past the clock: a hold placed from now on expires after it.
  if (now <= nowIso()) releasedUpTo.set(db, now);
  return released;
}

export function transfer(
  db: Db,
  opts: {
    from: string;
    to: string;
    amount: number;
    idempotencyKey: string;
    reason: string;
    actor: LedgerActor;
  },
): { out: Entry; in: Entry } {
  const from = accountId(opts.from);
  const to = accountId(opts.to);
  if (from === to) throw new LedgerError("invalid", "cannot transfer to the same account");
  const amount = positive(opts.amount);
  const key = idempotency(opts.idempotencyKey);
  const reason = clipReason(opts.reason);
  return withTransaction(db, () => {
    const existingOut = findKey(db, from, key);
    const existingIn = findKey(db, to, key);
    if (existingOut && existingIn) {
      if (
        existingOut.kind !== "transfer_out" ||
        existingIn.kind !== "transfer_in" ||
        existingOut.amount !== amount ||
        existingIn.amount !== amount
      ) {
        throw new LedgerError("conflict", "idempotency key reused for a different transfer");
      }
      return { out: existingOut, in: existingIn };
    }
    if (existingOut || existingIn) throw new LedgerError("conflict", "incomplete transfer");
    assertAvailable(db, from, amount);
    const out = insertEntry(db, {
      accountId: from,
      kind: "transfer_out",
      amount,
      idempotencyKey: key,
      reason,
      actor: opts.actor,
    });
    const incoming = insertEntry(db, {
      accountId: to,
      kind: "transfer_in",
      amount,
      idempotencyKey: key,
      reason,
      actor: opts.actor,
    });
    return { out, in: incoming };
  });
}

function postEntry(db: Db, input: Normalized & { kind: "fund" }): Entry {
  return withTransaction(db, () => {
    const existing = findKey(db, input.accountId, input.idempotencyKey);
    if (existing) return samePost(existing, input.kind, input.amount);
    return insertEntry(db, input);
  });
}

type Normalized = {
  accountId: string;
  amount: number;
  idempotencyKey: string;
  reason: string;
  actor: LedgerActor;
};

function normalize(post: Post): Normalized {
  return {
    accountId: accountId(post.accountId),
    amount: positive(post.amount),
    idempotencyKey: idempotency(post.idempotencyKey),
    reason: clipReason(post.reason),
    actor: post.actor,
  };
}

function positive(amount: number): number {
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new LedgerError("invalid", "amount must be a positive integer number of micro-USD");
  }
  return amount;
}

function idempotency(key: string): string {
  if (!IDEMPOTENCY.test(key)) throw new LedgerError("invalid", "invalid idempotency key");
  return key;
}

function clipReason(reason: string): string {
  return reason.trim().slice(0, 500);
}

function assertAvailable(db: Db, account: string, amount: number): void {
  const available = walletTotals(db, account).availableMicros;
  if (available < amount) {
    throw new LedgerError("insufficient", `wallet ${account} has ${available} micro-USD, needs ${amount}`);
  }
}

function samePost(existing: Entry, kind: LedgerKind, amount: number): Entry {
  if (existing.kind !== kind || existing.amount !== amount) {
    throw new LedgerError("conflict", "idempotency key reused for a different credit");
  }
  return existing;
}

function findKey(db: Db, account: string, key: string): Entry | undefined {
  return (
    db
      .prepare<Entry, [string, string]>(`SELECT * FROM wallet_entries WHERE account_id = ? AND idempotency_key = ?`)
      .get(account, key) ?? undefined
  );
}

function insertEntry(
  db: Db,
  input: {
    accountId: string;
    kind: LedgerKind;
    amount: number;
    idempotencyKey: string;
    reason: string;
    actor: LedgerActor;
    holdId?: number;
    expiresAt?: string;
  },
): Entry {
  const result = db
    .prepare(
      `INSERT INTO wallet_entries
      (account_id, kind, amount, idempotency_key, hold_id, reason, actor, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.accountId,
      input.kind,
      input.amount,
      input.idempotencyKey,
      input.holdId ?? null,
      input.reason,
      input.actor,
      input.expiresAt ?? null,
    );
  const id = Number(result.lastInsertRowid);
  const row = db.prepare<Entry, [number]>(`SELECT * FROM wallet_entries WHERE id = ?`).get(id);
  if (!row) throw new LedgerError("invalid", "wallet entry was not stored");
  return row;
}
