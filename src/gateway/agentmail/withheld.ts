import type { Db } from "../../core/db.js";
import { enqueueOutbox } from "../../outbox/store.js";
import { isEmailAddress } from "../../outbox/external.js";
import { emailAddress } from "../../util/email.js";
import type { AgentMailClient, ListedMessage } from "./client.js";
import type { MailState } from "./state.js";

/** How often to look for withheld mail, and the shortest time between two notices about it. */
export const WITHHELD_CHECK_MS = 10 * 60_000;
const WITHHELD_NOTICE_MS = 24 * 60 * 60_000;
const WITHHELD_LABELS = ["spam", "blocked", "unauthenticated"];
/** Set by AgentMail's Agent Armor on mail it holds for a person to look at. */
export const HELD_LABEL = "agent-armor-held";
const MAX_PAGES = 20;

export type WithheldOptions = {
  db: Db;
  inboxId: string;
  client: AgentMailClient;
  state: MailState;
  senderAllowed: (from: string) => boolean;
  /** How far back a later check looks again, in milliseconds. */
  overlapMs: number;
};

/** Tells the operator about mail AgentMail kept from the agent, at most once a day. */
export function createWithheldReport(opts: WithheldOptions): (signal: AbortSignal | undefined) => Promise<void> {
  const { db, inboxId, client, state, overlapMs } = opts;
  let nextCheck = 0;
  return async (signal) => {
    if (Date.now() < nextCheck) return;
    nextCheck = Date.now() + WITHHELD_CHECK_MS;
    const noticed = state.read("notice");
    if (noticed !== undefined && Date.now() - Date.parse(noticed) < WITHHELD_NOTICE_MS) return;
    const now = new Date().toISOString();
    const since = state.read("scanned") ?? noticed ?? state.read("start") ?? now;
    const { items, more } = await listWithheld(client, since, signal);
    const { counts, senders } = countWithheld(items, opts.senderAllowed);
    if (counts.size === 0) {
      // Go on from here next time. Mail can arrive with a time a little in the past, so look back a bit.
      const last = more ? Date.parse(items.at(-1)?.timestamp ?? "") : Date.parse(now) - overlapMs;
      if (last > Date.parse(since)) state.write("scanned", new Date(Math.min(last, Date.parse(now))).toISOString());
      return;
    }
    enqueueOutbox(db, {
      channel: "notification",
      body: notice(inboxId, counts, senders, more),
      idempotencyKey: `agentmail-withheld:${inboxId}:${since}`,
    });
    state.write("notice", now);
    state.write("scanned", now);
  };
}

async function listWithheld(
  client: AgentMailClient,
  since: string,
  signal: AbortSignal | undefined,
): Promise<{ items: ListedMessage[]; more: boolean }> {
  const items: ListedMessage[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const list = await client.list(
      {
        after: since,
        ascending: "true",
        limit: "100",
        include_spam: "true",
        include_blocked: "true",
        include_unauthenticated: "true",
        page_token: pageToken,
      },
      signal,
    );
    items.push(...list.messages);
    pageToken = list.next;
    if (!pageToken) break;
  }
  return { items, more: Boolean(pageToken) };
}

/** How many messages were withheld for each reason, and who claims to have sent them. */
function countWithheld(
  items: readonly ListedMessage[],
  senderAllowed: (from: string) => boolean,
): { counts: Map<string, number>; senders: Set<string> } {
  const counts = new Map<string, number>();
  const senders = new Set<string>();
  for (const item of items) {
    const reason = item.labels?.includes(HELD_LABEL)
      ? "held by Agent Armor"
      : WITHHELD_LABELS.find((label) => item.labels?.includes(label));
    // With a sender list, mail from anyone else would not have reached the agent anyway.
    if (!reason || item.labels?.includes("sent") || !senderAllowed(item.from ?? "")) continue;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
    const sender = emailAddress(item.from ?? "");
    if (isEmailAddress(sender)) senders.add(sender);
  }
  return { counts, senders };
}

function notice(inboxId: string, counts: Map<string, number>, senders: Set<string>, more: boolean): string {
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const reasons = [...counts].map(([reason, count]) => `${count} ${reason}`).join(", ");
  const claimed = senders.size
    ? ` Claimed senders: ${[...senders].slice(0, 5).join(", ")}${senders.size > 5 ? " and others" : ""}.`
    : "";
  return (
    `${total}${more ? " or more" : ""} email${total === 1 ? "" : "s"} to ${inboxId} did not reach the agent: ${reasons}.` +
    `${claimed} Check them in the AgentMail console.`
  );
}
