import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { insertEvent } from "../../inbox/store.js";
import { log } from "../../ops/log.js";
import { htmlToText } from "../../tools/web.js";
import { emailAddress, fromMatches } from "../../util/email.js";
import { errorMessage } from "../../util/errors.js";
import { expectShape } from "../../util/json.js";
import { type AgentMailClient, AgentMailHttpError, type AgentMailMessage, agentMailMessageSchema } from "./client.js";
import type { MailState } from "./state.js";
import { createWithheldReport, HELD_LABEL, WITHHELD_CHECK_MS } from "./withheld.js";

const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const MAX_TEXT = 20_000;
/** Polls that may fail on one message before the later ones go first. */
const MAX_FETCH_FAILURES = 5;
/**
 * How far before the cursor each check looks again. AgentMail does not say who sets
 * a message's timestamp, so mail may arrive with one a little in the past.
 */
const OVERLAP_MS = 60 * 60_000;
/** Messages remembered as not wanted, so the overlap does not download them again. */
const MAX_REMEMBERED = 5_000;

export type MailReceiver = {
  /** Check the inbox once; returns how many new messages became events. */
  poll(signal?: AbortSignal): Promise<number>;
  /** Look at held mail again at the next poll: a released message is announced like a new one. */
  recheckHeld(): void;
};

/** Turns mail in the inbox into events, each message once. */
export function createMailReceiver(opts: {
  db: Db;
  config: Config;
  inboxId: string;
  client: AgentMailClient;
  state: MailState;
  onEvent?: (() => void) | undefined;
}): MailReceiver {
  const { db, config, inboxId, client, state } = opts;
  const ownAddress = inboxId.toLowerCase();
  /** Failed downloads by message id. */
  const fetchFailures = new Map<string, number>();
  /** Messages already looked at that did not become events. */
  const unwanted = new Set<string>();
  const skip = (messageId: string) => {
    unwanted.add(messageId);
    const [oldest] = unwanted;
    if (unwanted.size > MAX_REMEMBERED && oldest !== undefined) unwanted.delete(oldest);
  };
  let nextHeldCheck = 0;

  function senderAllowed(from: string): boolean {
    const allowed = config.agentmailAllowedSenders;
    if (allowed.length === 0) return true;
    return allowed.some((entry) => fromMatches(from, entry));
  }

  const reportWithheld = createWithheldReport({ db, inboxId, client, state, senderAllowed, overlapMs: OVERLAP_MS });

  function ingest(message: AgentMailMessage): boolean {
    const from = emailAddress(message.from);
    if (message.labels?.includes("sent") || from === ownAddress) return false;
    if (!senderAllowed(message.from)) {
      log.info("agentmail.sender_ignored", { messageId: message.message_id });
      return false;
    }
    const { inserted } = insertEvent(db, {
      source: "email",
      sourceId: `agentmail:${message.message_id}`,
      sessionKey: `email:${message.thread_id}`,
      payload: {
        type: "email",
        provider: "agentmail",
        inbox: message.inbox_id,
        messageId: message.message_id,
        threadId: message.thread_id,
        from: message.from,
        to: message.to ?? [],
        cc: message.cc ?? [],
        subject: message.subject ?? "",
        receivedAt: message.timestamp,
        ...(message.in_reply_to ? { inReplyTo: message.in_reply_to } : {}),
        text: bodyText(message).slice(0, MAX_TEXT),
        attachments: (message.attachments ?? []).map((item) => ({
          id: item.attachment_id ?? "",
          filename: item.filename ?? "",
          size: item.size ?? 0,
          contentType: item.content_type ?? "",
        })),
      },
      maxAttempts: config.eventMaxAttempts,
    });
    return inserted;
  }

  /** Download one listed message and turn it into an event. Throws while a failure may be temporary. */
  async function take(messageId: string, signal: AbortSignal | undefined): Promise<boolean> {
    let raw: unknown;
    try {
      // Listings carry a preview only; fetch the message for its body.
      raw = await client.message(messageId, signal);
      fetchFailures.delete(messageId);
    } catch (error) {
      const failures = (fetchFailures.get(messageId) ?? 0) + 1;
      // A message that is gone, or that keeps failing, must not hold back every later one.
      const gone = error instanceof AgentMailHttpError && [400, 404, 410, 422].includes(error.status);
      if (signal?.aborted || (!gone && failures < MAX_FETCH_FAILURES)) {
        fetchFailures.set(messageId, failures);
        throw error;
      }
      fetchFailures.delete(messageId);
      if (gone) skip(messageId);
      // Tried again with the held mail, so an outage does not lose it.
      else state.hold(messageId);
      log.error(gone ? "agentmail.message_skipped" : "agentmail.message_postponed", {
        messageId,
        error: errorMessage(error),
      });
      return false;
    }
    let full: AgentMailMessage;
    try {
      full = expectShape(agentMailMessageSchema, raw, "agentmail message");
    } catch (error) {
      // One malformed message must not pin the cursor and block every later one.
      skip(messageId);
      log.warn("agentmail.message_skipped", { messageId, error: errorMessage(error) });
      return false;
    }
    if (full.labels?.includes(HELD_LABEL)) {
      state.hold(messageId);
      return false;
    }
    const added = ingest(full);
    if (!added) skip(messageId);
    return added;
  }

  /** Take held mail that a person has released since, and mail that could not be downloaded before. */
  async function takeReleased(signal: AbortSignal | undefined): Promise<number> {
    const held = state.held();
    if (held.length === 0 || Date.now() < nextHeldCheck) return 0;
    nextHeldCheck = Date.now() + WITHHELD_CHECK_MS;
    let added = 0;
    for (const messageId of held) {
      // Off the list first: take() puts it back while it is still held.
      state.release(messageId);
      try {
        if (await take(messageId, signal)) added++;
      } catch (error) {
        state.hold(messageId);
        if (signal?.aborted) throw error;
        log.warn("agentmail.held_check_failed", { messageId, error: errorMessage(error) });
      }
    }
    return added;
  }

  async function poll(signal?: AbortSignal): Promise<number> {
    const cursor = state.read("cursor");
    if (!cursor) {
      // First start: mail that arrived before email was turned on is not replayed.
      const now = new Date().toISOString();
      state.write("start", now);
      state.write("cursor", now);
      return 0;
    }
    const start = state.read("start") ?? cursor;
    const after = new Date(Math.max(Date.parse(cursor) - OVERLAP_MS, Date.parse(start))).toISOString();
    const held = new Set(state.held());
    let newest = cursor;
    let added = 0;
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = await client.list(
        { after, ascending: "true", limit: String(PAGE_SIZE), page_token: pageToken },
        signal,
      );
      for (const item of list.messages) {
        // One date that cannot be read must not stop the cursor for good.
        if (item.timestamp > newest && !Number.isNaN(Date.parse(item.timestamp))) newest = item.timestamp;
        if (
          item.labels?.includes("sent") ||
          held.has(item.message_id) ||
          unwanted.has(item.message_id) ||
          state.ingested(item.message_id)
        )
          continue;
        if (await take(item.message_id, signal)) added++;
      }
      pageToken = list.next;
      if (!pageToken) break;
    }
    // A message dated in the future must not hide the mail that arrives until then.
    state.write("cursor", new Date(Math.min(Date.parse(newest), Date.now())).toISOString());
    if (added > 0) opts.onEvent?.();
    const released = await takeReleased(signal);
    if (released > 0) opts.onEvent?.();
    try {
      await reportWithheld(signal);
    } catch (error) {
      // An API key may lack permission to list this mail; receiving goes on without the notice.
      if (!signal?.aborted) log.warn("agentmail.withheld_check_failed", { error: errorMessage(error) });
    }
    return added + released;
  }

  return {
    poll,
    recheckHeld() {
      nextHeldCheck = 0;
    },
  };
}

/** The new text of a message: AgentMail's extracted reply text, else the plain or stripped HTML body. */
function bodyText(message: AgentMailMessage): string {
  const text = message.extracted_text || message.text;
  if (text) return text;
  if (message.html) return htmlToText(message.html);
  return message.preview ?? "";
}
