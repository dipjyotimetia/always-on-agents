import type { Config, HourRange } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";
import type { OfferStatus, OutreachState } from "../http/ui/types.js";
import { OPERATOR_SOURCES } from "../inbox/store.js";
import { enqueueOutbox } from "./store.js";
import { InputError } from "../util/errors.js";

export type { OfferStatus, OutreachState };

/** A row of the offers table; the UI reads OfferView. */
export type Offer = {
  id: number;
  inbox_id: string;
  topic: string;
  message: string;
  status: OfferStatus;
  created_at: string;
  resolved_at: string | null;
};

/**
 * The outreach budget. offer_help is the only way the agent sends an
 * unsolicited suggestion, and these rules are enforced here, not in the prompt:
 * a daily cap, local hours, no repeat of a declined topic, and a backoff after
 * an offer the operator has not answered.
 */
export type OutreachConfig = Pick<Config, "outreachMaxPerDay" | "outreachHours" | "outreachBackoffDays">;

export const MAX_OFFER_MESSAGE = 1_500;

/** Lowercase, hyphenated and at most 64 characters: "Tidy Downloads!" becomes tidy-downloads. */
export function normalizeTopic(raw: string): string {
  const topic = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  if (!topic) throw new InputError("topic must contain letters or digits");
  return topic;
}

export function withinHours(range: HourRange, now: Date): boolean {
  const hour = now.getHours();
  return range.start < range.end ? hour >= range.start && hour < range.end : hour >= range.start || hour < range.end;
}

/**
 * Whether an offer may be sent now. Pass a topic to also check that the
 * operator has not declined it. Uses the process time zone for hours.
 */
export function outreachState(
  db: Db,
  config: OutreachConfig,
  now: Date = new Date(),
  opts: { inboxId?: string; topic?: string } = {},
): OutreachState {
  const inboxId = opts.inboxId ?? "default";
  if (config.outreachMaxPerDay <= 0)
    return { allowed: false, reason: "offers are turned off (OUTREACH_MAX_PER_DAY=0)" };
  if (opts.topic !== undefined) {
    const declined = db
      .query<{ id: number }, [string, string]>(
        "SELECT id FROM offers WHERE inbox_id = ? AND topic = ? AND status = 'declined' LIMIT 1",
      )
      .get(inboxId, opts.topic);
    if (declined) return { allowed: false, reason: `the operator declined offers about ${opts.topic}` };
  }
  const { start, end } = config.outreachHours;
  if (!withinHours(config.outreachHours, now)) {
    return { allowed: false, reason: `outside outreach hours (${start}-${end} local time)` };
  }
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const recent =
    db
      .query<{ c: number }, [string, string]>("SELECT COUNT(*) AS c FROM offers WHERE inbox_id = ? AND created_at > ?")
      .get(inboxId, dayAgo)?.c ?? 0;
  if (recent >= config.outreachMaxPerDay) {
    return {
      allowed: false,
      reason: `${recent} ${recent === 1 ? "offer" : "offers"} already made in the last 24 hours (limit ${config.outreachMaxPerDay})`,
    };
  }
  const last = db
    .query<Offer, [string]>("SELECT * FROM offers WHERE inbox_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(inboxId);
  if (last?.status === "sent") {
    const answered = db
      .query<{ id: number }, [string, string, string, string, string]>(
        `SELECT id FROM events WHERE inbox_id = ? AND source IN (?, ?, ?) AND created_at > ? LIMIT 1`,
      )
      .get(inboxId, ...OPERATOR_SOURCES, last.created_at);
    const waitUntil = Date.parse(last.created_at) + config.outreachBackoffDays * 86_400_000;
    if (!answered && now.getTime() < waitUntil) {
      return {
        allowed: false,
        reason: `the last offer (${last.topic}) is unanswered; next offer allowed after ${new Date(waitUntil).toISOString()}`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Record the offer and queue its notification in one transaction. If recording
 * fails nothing is sent; if queueing fails the record is rolled back.
 */
export function recordOffer(
  db: Db,
  opts: {
    inboxId?: string;
    sessionKey: string;
    topic: string;
    message: string;
    now?: Date;
  },
): { offer: Offer; outboxId: number } {
  const inboxId = opts.inboxId ?? "default";
  const now = (opts.now ?? new Date()).toISOString();
  return withTransaction(db, () => {
    const inserted = db
      .query("INSERT INTO offers (inbox_id, topic, message, status, created_at) VALUES (?, ?, ?, 'sent', ?)")
      .run(inboxId, opts.topic, opts.message, now);
    const offer = db.query<Offer, [number]>("SELECT * FROM offers WHERE id = ?").get(Number(inserted.lastInsertRowid));
    if (!offer) throw new Error("offer missing after insert");
    const message = enqueueOutbox(db, {
      inboxId,
      channel: "notification",
      body: `${opts.message}\n\n(Suggestion about "${opts.topic}". Reply if you want it; say no and I will not raise it again.)`,
      meta: { sessionKey: opts.sessionKey, offerId: offer.id, topic: opts.topic },
      idempotencyKey: `offer:${offer.id}`,
    });
    return { offer, outboxId: message.id };
  });
}

/** Record the operator's answer on the most recent open offer about a topic. */
export function resolveOffer(
  db: Db,
  opts: {
    inboxId?: string;
    topic: string;
    outcome: "accepted" | "declined";
    now?: Date;
  },
): Offer {
  const inboxId = opts.inboxId ?? "default";
  return withTransaction(db, () => {
    const offer = db
      .query<Offer, [string, string]>(
        `SELECT * FROM offers WHERE inbox_id = ? AND topic = ? AND status IN ('sent','accepted','reopened')
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(inboxId, opts.topic);
    if (!offer) throw new Error(`no open offer about ${opts.topic}`);
    db.query("UPDATE offers SET status = ?, resolved_at = ? WHERE id = ?").run(
      opts.outcome,
      (opts.now ?? new Date()).toISOString(),
      offer.id,
    );
    return { ...offer, status: opts.outcome };
  });
}

/** Operator command: allow offers about a declined topic again. */
export function reopenTopic(db: Db, topic: string, inboxId = "default"): number {
  return db
    .query(
      "UPDATE offers SET status = 'reopened', resolved_at = ? WHERE inbox_id = ? AND topic = ? AND status = 'declined'",
    )
    .run(new Date().toISOString(), inboxId, normalizeTopic(topic)).changes;
}

export function listOffers(db: Db, limit = 50, inboxId = "default"): Offer[] {
  return db
    .query<Offer, [string, number]>("SELECT * FROM offers WHERE inbox_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(inboxId, limit);
}
