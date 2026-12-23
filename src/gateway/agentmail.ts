import { z } from "zod";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
import { enqueueOutbox } from "../outbox/store.js";
import { DeliveryRejected, DeliveryUnreachable, throwIfUnreachable, type Delivery } from "../outbox/dispatcher.js";
import { externalFromDelivery, isEmailAddress, type ExternalMessage } from "../outbox/external.js";
import { errorMessage } from "../util/errors.js";
import { emailAddress, fromMatches } from "../util/email.js";
import { asRecord, expectShape, isStringArray, parseJson, stringField, tryParseJson } from "../util/json.js";
import type { Attachment } from "../tools/attachments.js";
import { webSocketProxy } from "../tools/proxy.js";
import { assertPublicUrl, fetchChecked, htmlToText } from "../tools/web.js";
import type { Connector, GatewaySocketFactory } from "./types.js";
import { log } from "../ops/log.js";

/**
 * Email through an AgentMail inbox (https://agentmail.to).
 *
 * Inbound: the inbox is listed every minute from a stored cursor,
 * and a websocket subscription triggers a check as soon as mail arrives. Both are
 * outbound connections, so this works behind NAT with no public webhook. Each
 * message becomes an `email` inbox event in a session per email thread. Email is
 * an untrusted source: the event taints its session, so secrets are off and every
 * risky tool needs approval there.
 *
 * Mail AgentMail labels as spam, blocked or unauthenticated, or holds after its own
 * security scan, never reaches the agent. The operator gets a notice about it, at
 * most once a day.
 *
 * Outbound: only approved send_external messages whose recipients are all email
 * addresses. A reply (inReplyTo) stays in its thread. Each send carries an
 * Idempotency-Key, so an outbox retry never sends the same email twice.
 */

/** The fields of an AgentMail message this connector reads (the API uses snake_case). */
const agentMailMessageSchema = z.object({
  inbox_id: z.string(),
  thread_id: z.string(),
  message_id: z.string(),
  labels: z.array(z.string()).nullish(),
  timestamp: z.string(),
  from: z.string(),
  to: z.array(z.string()).nullish(),
  cc: z.array(z.string()).nullish(),
  subject: z.string().nullish(),
  preview: z.string().nullish(),
  text: z.string().nullish(),
  html: z.string().nullish(),
  extracted_text: z.string().nullish(),
  in_reply_to: z.string().nullish(),
  attachments: z
    .array(
      z.object({
        attachment_id: z.string().nullish(),
        filename: z.string().nullish(),
        size: z.number().nullish(),
        content_type: z.string().nullish(),
      }),
    )
    .nullish(),
});
type AgentMailMessage = z.infer<typeof agentMailMessageSchema>;

/** A page of the message listing; items carry a preview only, not the body. */
const listMessagesResponseSchema = z.object({
  messages: z
    .array(
      z.object({
        message_id: z.string(),
        timestamp: z.string(),
        from: z.string().nullish(),
        labels: z.array(z.string()).nullish(),
      }),
    )
    .nullish(),
  next_page_token: z.string().nullish(),
});

const attachmentSchema = z.object({
  size: z.number(),
  download_url: z.string(),
  text_url: z.string().nullish(),
  filename: z.string().nullish(),
  content_type: z.string().nullish(),
});

export type AgentMailOptions = {
  db: Db;
  config: Config;
  apiKey: string;
  inboxId: string;
  onEvent?: () => void;
  /** Overrides for tests. */
  fetchImpl?: typeof fetch;
  webSocketImpl?: GatewaySocketFactory;
};

export type AgentMailConnector = Connector & {
  /** Check the inbox once; returns how many new messages became events. */
  poll(signal?: AbortSignal): Promise<number>;
};

const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const MAX_TEXT = 20_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Polls that may fail on one message before the later ones go first. */
const MAX_FETCH_FAILURES = 5;
/**
 * How far before the cursor each check looks again. AgentMail does not say who sets
 * a message's timestamp, so mail may arrive with one a little in the past.
 */
const OVERLAP_MS = 60 * 60_000;
/** Messages remembered as not wanted, so the overlap does not download them again. */
const MAX_REMEMBERED = 5_000;
const MAX_ATTACHMENT_BYTES = 20_000_000;
const MAX_ATTACHMENT_TEXT_BYTES = 2_000_000;
/** How often to look for withheld mail, and the shortest time between two notices about it. */
const WITHHELD_CHECK_MS = 10 * 60_000;
const WITHHELD_NOTICE_MS = 24 * 60 * 60_000;
const WITHHELD_LABELS = ["spam", "blocked", "unauthenticated"];
/** Set by AgentMail's Agent Armor on mail it holds for a person to look at. */
const HELD_LABEL = "agent-armor-held";
const MAX_HELD = 200;

export function createAgentMailConnector(opts: AgentMailOptions): AgentMailConnector {
  const { db, config, inboxId } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  const base = config.agentmailBaseUrl.replace(/\/+$/, "");
  const inboxPath = `/v0/inboxes/${encodeURIComponent(inboxId)}`;
  const cursorKey = `agentmail_cursor:${inboxId}`;
  const startKey = `agentmail_start:${inboxId}`;
  const heldKey = `agentmail_held:${inboxId}`;
  const noticeKey = `agentmail_withheld:${inboxId}`;
  /** Mail before this was already checked for being withheld. */
  const scanKey = `agentmail_withheld_scan:${inboxId}`;
  const ownAddress = inboxId.toLowerCase();
  // Set by the websocket when mail arrives; the poll loop checks it before sleeping.
  let nudged = false;
  let wake: (() => void) | undefined;
  /** Failed downloads by message id. */
  const fetchFailures = new Map<string, number>();
  /** Messages already looked at that did not become events. */
  const unwanted = new Set<string>();
  const skip = (messageId: string) => {
    unwanted.add(messageId);
    const [oldest] = unwanted;
    if (unwanted.size > MAX_REMEMBERED && oldest !== undefined) unwanted.delete(oldest);
  };
  let nextWithheldCheck = 0;
  let nextHeldCheck = 0;
  const nudge = () => {
    nextHeldCheck = 0; // a released message is announced like a new one
    nudged = true;
    wake?.();
  };

  /** Call the REST API; the parsed JSON body is returned unvalidated, so callers check its shape. */
  async function api(
    method: "GET" | "POST",
    route: string,
    init: {
      query?: Record<string, string | undefined>;
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<unknown> {
    const url = new URL(`${base}${route}`);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await doFetch(url, {
      method,
      headers: {
        authorization: `Bearer ${opts.apiKey}`,
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      redirect: "error",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    const text = await response.text();
    if (!response.ok)
      throw new AgentMailHttpError(
        response.status,
        `agentmail ${method} ${route} returned ${response.status}: ${text.slice(0, 200)}`,
      );
    return text ? parseJson(text) : undefined;
  }

  const readState = (key: string) =>
    db.query<{ value: string }, [string]>("SELECT value FROM schema_meta WHERE key = ?").get(key)?.value;
  const writeState = (key: string, value: string) =>
    db
      .query("INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  const seen = (messageId: string) =>
    Boolean(
      db
        .query<{ id: number }, [string]>(
          "SELECT id FROM events WHERE inbox_id = 'default' AND source = 'email' AND source_id = ?",
        )
        .get(`agentmail:${messageId}`),
    );

  function senderAllowed(from: string): boolean {
    const allowed = config.agentmailAllowedSenders;
    if (allowed.length === 0) return true;
    return allowed.some((entry) => fromMatches(from, entry));
  }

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

  const readHeld = (): string[] => {
    const ids: unknown = tryParseJson(readState(heldKey) ?? "[]");
    return isStringArray(ids) ? ids : [];
  };

  /** Download one listed message and turn it into an event. Throws while a failure may be temporary. */
  async function take(messageId: string, signal: AbortSignal | undefined): Promise<boolean> {
    let raw: unknown;
    try {
      // Listings carry a preview only; fetch the message for its body.
      raw = await api("GET", `${inboxPath}/messages/${encodeURIComponent(messageId)}`, { signal });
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
      else hold(messageId);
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
      hold(messageId);
      return false;
    }
    const added = ingest(full);
    if (!added) skip(messageId);
    return added;
  }

  function hold(messageId: string): void {
    const held = readHeld();
    if (!held.includes(messageId)) writeState(heldKey, JSON.stringify([...held, messageId].slice(-MAX_HELD)));
  }

  /** Take held mail that a person has released since, and mail that could not be downloaded before. */
  async function takeReleased(signal: AbortSignal | undefined): Promise<number> {
    const held = readHeld();
    if (held.length === 0 || Date.now() < nextHeldCheck) return 0;
    nextHeldCheck = Date.now() + WITHHELD_CHECK_MS;
    let added = 0;
    for (const messageId of held) {
      // Off the list first: take() puts it back while it is still held.
      writeState(heldKey, JSON.stringify(readHeld().filter((id) => id !== messageId)));
      try {
        if (await take(messageId, signal)) added++;
      } catch (error) {
        hold(messageId);
        if (signal?.aborted) throw error;
        log.warn("agentmail.held_check_failed", { messageId, error: errorMessage(error) });
      }
    }
    return added;
  }

  /** Tell the operator about mail AgentMail kept from the agent, at most once a day. */
  async function reportWithheld(signal: AbortSignal | undefined): Promise<void> {
    if (Date.now() < nextWithheldCheck) return;
    nextWithheldCheck = Date.now() + WITHHELD_CHECK_MS;
    const noticed = readState(noticeKey);
    if (noticed !== undefined && Date.now() - Date.parse(noticed) < WITHHELD_NOTICE_MS) return;
    const now = new Date().toISOString();
    const start = readState(startKey) ?? now;
    const since = readState(scanKey) ?? noticed ?? start;
    const items: NonNullable<z.infer<typeof listMessagesResponseSchema>["messages"]> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = expectShape(
        listMessagesResponseSchema,
        await api("GET", `${inboxPath}/messages`, {
          query: {
            after: since,
            ascending: "true",
            limit: "100",
            include_spam: "true",
            include_blocked: "true",
            include_unauthenticated: "true",
            page_token: pageToken,
          },
          signal,
        }),
        "agentmail message list",
      );
      items.push(...(list.messages ?? []));
      pageToken = list.next_page_token ?? undefined;
      if (!pageToken) break;
    }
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
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    if (total === 0) {
      // Go on from here next time. Mail can arrive with a time a little in the past, so look back a bit.
      const last = pageToken ? Date.parse(items.at(-1)?.timestamp ?? "") : Date.parse(now) - OVERLAP_MS;
      if (last > Date.parse(since)) writeState(scanKey, new Date(Math.min(last, Date.parse(now))).toISOString());
      return;
    }
    const reasons = [...counts].map(([reason, count]) => `${count} ${reason}`).join(", ");
    enqueueOutbox(db, {
      channel: "notification",
      body:
        `${total}${pageToken ? " or more" : ""} email${total === 1 ? "" : "s"} to ${inboxId} did not reach the agent: ${reasons}.` +
        (senders.size
          ? ` Claimed senders: ${[...senders].slice(0, 5).join(", ")}${senders.size > 5 ? " and others" : ""}.`
          : "") +
        " Check them in the AgentMail console.",
      idempotencyKey: `agentmail-withheld:${inboxId}:${since}`,
    });
    writeState(noticeKey, now);
    writeState(scanKey, now);
  }

  async function poll(signal?: AbortSignal): Promise<number> {
    const cursor = readState(cursorKey);
    if (!cursor) {
      // First start: mail that arrived before email was turned on is not replayed.
      const now = new Date().toISOString();
      writeState(startKey, now);
      writeState(cursorKey, now);
      return 0;
    }
    const start = readState(startKey) ?? cursor;
    const after = new Date(Math.max(Date.parse(cursor) - OVERLAP_MS, Date.parse(start))).toISOString();
    const held = new Set(readHeld());
    let newest = cursor;
    let added = 0;
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = expectShape(
        listMessagesResponseSchema,
        await api("GET", `${inboxPath}/messages`, {
          query: { after, ascending: "true", limit: String(PAGE_SIZE), page_token: pageToken },
          signal,
        }),
        "agentmail message list",
      );
      for (const item of list.messages ?? []) {
        // One date that cannot be read must not stop the cursor for good.
        if (item.timestamp > newest && !Number.isNaN(Date.parse(item.timestamp))) newest = item.timestamp;
        if (
          item.labels?.includes("sent") ||
          held.has(item.message_id) ||
          unwanted.has(item.message_id) ||
          seen(item.message_id)
        )
          continue;
        if (await take(item.message_id, signal)) added++;
      }
      pageToken = list.next_page_token ?? undefined;
      if (!pageToken) break;
    }
    // A message dated in the future must not hide the mail that arrives until then.
    writeState(cursorKey, new Date(Math.min(Date.parse(newest), Date.now())).toISOString());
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

  /** GET a signed file address. It is not an API call, so the key stays out of it. */
  async function download(address: string, limit: number, signal: AbortSignal): Promise<Uint8Array> {
    const url = new URL(address);
    if (url.protocol !== "https:") throw new Error("the attachment address is not https");
    const init = { redirect: "error" as const, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) };
    const response = opts.fetchImpl
      ? await opts.fetchImpl(url, init)
      : await fetchChecked(url, await assertPublicUrl(url, false), init);
    if (!response.ok) throw new Error(`the attachment download returned HTTP ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const body: AsyncIterable<Uint8Array> | Uint8Array[] = response.body ?? [];
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > limit) throw new Error(`the attachment is larger than ${Math.round(limit / 1e6)} MB`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function readAttachment(messageId: string, attachmentId: string, signal: AbortSignal): Promise<Attachment> {
    // Only mail that reached the agent: not what the sender list or AgentMail kept out.
    if (!seen(messageId)) throw new Error("unknown message_id; use the messageId of an email event");
    const info = expectShape(
      attachmentSchema,
      await api(
        "GET",
        `${inboxPath}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { signal },
      ),
      "agentmail attachment",
    );
    if (info.size > MAX_ATTACHMENT_BYTES)
      throw new Error(`the attachment is larger than ${MAX_ATTACHMENT_BYTES / 1e6} MB`);
    const bytes = await download(info.download_url, MAX_ATTACHMENT_BYTES, signal);
    // The file is what matters; without the extracted text it can still be used from the workspace.
    const text = info.text_url
      ? await download(info.text_url, MAX_ATTACHMENT_TEXT_BYTES, signal)
          .then((data) => Buffer.from(data).toString("utf8"))
          .catch(() => undefined)
      : undefined;
    return {
      filename: info.filename ?? "",
      contentType: info.content_type ?? "",
      bytes,
      ...(text !== undefined ? { text } : {}),
    };
  }

  /** One websocket session; resolves when it closes. New mail only triggers a poll. */
  async function listen(url: string, signal: AbortSignal): Promise<void> {
    const Socket: GatewaySocketFactory = opts.webSocketImpl ?? WebSocket;
    // Bun's WebSocket takes headers, which keeps the key out of the URL.
    const ws = new Socket(`${url.replace(/\/+$/, "")}/v0`, {
      headers: { authorization: `Bearer ${opts.apiKey}` },
      ...webSocketProxy(url),
    });
    await new Promise<void>((resolve) => {
      const finish = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        ws.close(1000);
        finish();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", inbox_ids: [inboxId], event_types: ["message.received"] }));
        nudge(); // catch up on anything sent while disconnected
      });
      ws.addEventListener("message", (raw: MessageEvent) => {
        const event = asRecord(tryParseJson(String(raw.data)));
        if (!event) return;
        const type = stringField(event, "type");
        if (type === "event" && stringField(event, "event_type") === "message.received") nudge();
        if (type === "error") {
          log.error("agentmail.websocket_error", { detail: String(raw.data).slice(0, 200) });
        }
      });
      ws.addEventListener("close", finish);
      ws.addEventListener("error", () => ws.close());
    });
  }

  async function listenForever(url: string, signal: AbortSignal): Promise<void> {
    let backoff = 1_000;
    while (!signal.aborted) {
      const started = Date.now();
      try {
        await listen(url, signal);
      } catch (error) {
        log.error("agentmail.websocket_failed", { error: errorMessage(error) });
      }
      if (signal.aborted) break;
      backoff = Date.now() - started > 60_000 ? 1_000 : Math.min(backoff * 2, 300_000);
      await sleep(backoff, signal);
    }
  }

  async function deliver(message: Delivery, signal: AbortSignal): Promise<void> {
    const email = externalFromDelivery(message);
    if (!email) throw new DeliveryRejected("not an external message");
    // Allowed characters are A-Z a-z 0-9 - . _ ~; the same key on every retry.
    const headers = { "idempotency-key": message.idempotencyKey.replace(/[^A-Za-z0-9._~-]/g, ".").slice(0, 256) };
    const body = sendBody(email);
    try {
      if (email.inReplyTo) {
        await api("POST", `${inboxPath}/messages/${encodeURIComponent(email.inReplyTo)}/reply`, {
          body,
          headers,
          signal,
        });
      } else {
        await api("POST", `${inboxPath}/messages/send`, { body: { ...body, subject: email.subject }, headers, signal });
      }
    } catch (error) {
      // AgentMail answered, and the idempotency key makes a retry safe even after a 5xx.
      // A connection lost midway or a timeout stays uncertain.
      if (error instanceof AgentMailHttpError) {
        const later = error.status === 429 || error.status >= 500;
        throw later ? new DeliveryUnreachable(error.message) : new DeliveryRejected(error.message);
      }
      throwIfUnreachable(error);
      throw error;
    }
  }

  return {
    name: "agentmail",
    poll,
    deliver,
    readAttachment,
    accepts(message) {
      const email = externalFromDelivery(message);
      return email !== undefined && [...email.to, ...email.cc].every(isEmailAddress);
    },
    async start(signal) {
      const listener = config.agentmailWebsocketUrl ? listenForever(config.agentmailWebsocketUrl, signal) : undefined;
      while (!signal.aborted) {
        nudged = false;
        try {
          await poll(signal);
        } catch (error) {
          if (signal.aborted) break;
          log.error("agentmail.poll_failed", { error: errorMessage(error) });
        }
        if (nudged) continue;
        await sleep(config.agentmailPollSeconds * 1000, signal, (done) => {
          wake = done;
        });
        wake = undefined;
      }
      await listener;
    },
  };
}

function sendBody(email: ExternalMessage): { to: string[]; cc?: string[]; text: string } {
  return { to: email.to, ...(email.cc.length ? { cc: email.cc } : {}), text: email.body };
}

/** The new text of a message: AgentMail's extracted reply text, else the plain or stripped HTML body. */
function bodyText(message: AgentMailMessage): string {
  const text = message.extracted_text || message.text;
  if (text) return text;
  if (message.html) return htmlToText(message.html);
  return message.preview ?? "";
}

/** Wait for ms, until the signal aborts, or until the early-wake callback handed to `onWake` runs. */
function sleep(ms: number, signal: AbortSignal, onWake?: (wake: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
    onWake?.(done);
  });
}

/** A non-2xx answer from the AgentMail API. */
class AgentMailHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
