import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
import type { Delivery } from "../outbox/dispatcher.js";
import { externalFromDelivery, isEmailAddress, type ExternalMessage } from "../outbox/external.js";
import { errorMessage } from "../util/errors.js";
import type { Connector } from "./types.js";

/**
 * Email through an AgentMail inbox (https://agentmail.to).
 *
 * Inbound: the inbox is listed every AGENTMAIL_POLL_SECONDS from a stored cursor,
 * and a websocket subscription triggers a check as soon as mail arrives. Both are
 * outbound connections, so this works behind NAT with no public webhook. Each
 * message becomes an `email` inbox event in a session per email thread. Email is
 * an untrusted source: the event taints its session, so secrets are off and every
 * risky tool needs approval there.
 *
 * Outbound: only approved send_external messages whose recipients are all email
 * addresses. A reply (inReplyTo) stays in its thread. Each send carries an
 * Idempotency-Key, so an outbox retry never sends the same email twice.
 */

/** The fields of an AgentMail message this connector reads (the API uses snake_case). */
type AgentMailMessage = {
  inbox_id: string;
  thread_id: string;
  message_id: string;
  labels?: string[];
  timestamp: string;
  from: string;
  to?: string[];
  cc?: string[];
  subject?: string;
  preview?: string;
  text?: string;
  html?: string;
  extracted_text?: string;
  in_reply_to?: string;
  attachments?: Array<{ attachment_id: string; filename?: string; size?: number; content_type?: string }>;
};

type ListMessagesResponse = {
  messages: AgentMailMessage[];
  next_page_token?: string;
};

type SocketEvent = { type?: string; event_type?: string };

export type AgentMailOptions = {
  db: Db;
  config: Config;
  apiKey: string;
  inboxId: string;
  onEvent?: () => void;
  /** Overrides for tests. */
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
};

export type AgentMailConnector = Connector & {
  /** Check the inbox once; returns how many new messages became events. */
  poll(signal?: AbortSignal): Promise<number>;
};

const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const MAX_TEXT = 20_000;
const REQUEST_TIMEOUT_MS = 30_000;

export function createAgentMailConnector(opts: AgentMailOptions): AgentMailConnector {
  const { db, config, inboxId } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  const base = config.agentmailBaseUrl.replace(/\/+$/, "");
  const inboxPath = `/v0/inboxes/${encodeURIComponent(inboxId)}`;
  const cursorKey = `agentmail_cursor:${inboxId}`;
  const ownAddress = inboxId.toLowerCase();
  // Set by the websocket when mail arrives; the poll loop checks it before sleeping.
  let nudged = false;
  let wake: (() => void) | undefined;
  const nudge = () => {
    nudged = true;
    wake?.();
  };

  async function api<T>(method: "GET" | "POST", route: string, init: {
    query?: Record<string, string | undefined>;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal | undefined;
  } = {}): Promise<T> {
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
    if (!response.ok) throw new Error(`agentmail ${method} ${route} returned ${response.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  const readCursor = () => db.query<{ value: string }, [string]>(
    "SELECT value FROM schema_meta WHERE key = ?",
  ).get(cursorKey)?.value;
  const writeCursor = (value: string) => db.prepare(
    "INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(cursorKey, value);
  const seen = (messageId: string) => Boolean(db.query<{ id: number }, [string]>(
    "SELECT id FROM events WHERE source = 'email' AND source_id = ?",
  ).get(`agentmail:${messageId}`));

  function senderAllowed(from: string): boolean {
    const allowed = config.agentmailAllowedSenders;
    if (allowed.length === 0) return true;
    const address = emailAddress(from);
    return allowed.some((entry) => entry.startsWith("@") ? address.endsWith(entry) : address === entry);
  }

  function ingest(message: AgentMailMessage): boolean {
    const from = emailAddress(message.from);
    if (message.labels?.includes("sent") || from === ownAddress) return false;
    if (!senderAllowed(message.from)) {
      console.log(JSON.stringify({ type: "agentmail.sender_ignored", messageId: message.message_id }));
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
          filename: item.filename ?? "", size: item.size ?? 0, contentType: item.content_type ?? "",
        })),
      },
      maxAttempts: config.eventMaxAttempts,
    });
    return inserted;
  }

  async function poll(signal?: AbortSignal): Promise<number> {
    const cursor = readCursor();
    if (!cursor) {
      // First start: mail that arrived before email was turned on is not replayed.
      writeCursor(new Date().toISOString());
      return 0;
    }
    let newest = cursor;
    let added = 0;
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = await api<ListMessagesResponse>("GET", `${inboxPath}/messages`, {
        query: { after: cursor, ascending: "true", limit: String(PAGE_SIZE), page_token: pageToken },
        signal,
      });
      for (const item of list.messages ?? []) {
        if (item.timestamp > newest) newest = item.timestamp;
        if (seen(item.message_id) || item.labels?.includes("sent")) continue;
        // Listings carry a preview only; fetch the message for its body.
        const full = await api<AgentMailMessage>(
          "GET", `${inboxPath}/messages/${encodeURIComponent(item.message_id)}`, { signal },
        );
        if (ingest(full)) added++;
      }
      pageToken = list.next_page_token;
      if (!pageToken) break;
    }
    writeCursor(newest);
    if (added > 0) opts.onEvent?.();
    return added;
  }

  /** One websocket session; resolves when it closes. New mail only triggers a poll. */
  async function listen(url: string, signal: AbortSignal): Promise<void> {
    const Socket = opts.webSocketImpl ?? WebSocket;
    // Bun's WebSocket takes headers, which keeps the key out of the URL.
    const ws = new Socket(`${url.replace(/\/+$/, "")}/v0`, {
      headers: { authorization: `Bearer ${opts.apiKey}` },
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
        let event: SocketEvent;
        try {
          event = JSON.parse(String(raw.data)) as SocketEvent;
        } catch {
          return;
        }
        if (event.type === "event" && event.event_type === "message.received") nudge();
        if (event.type === "error") {
          console.error(JSON.stringify({ type: "agentmail.websocket_error", detail: String(raw.data).slice(0, 200) }));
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
        console.error(JSON.stringify({ type: "agentmail.websocket_failed", error: errorMessage(error) }));
      }
      if (signal.aborted) break;
      backoff = Date.now() - started > 60_000 ? 1_000 : Math.min(backoff * 2, 300_000);
      await sleep(backoff, signal);
    }
  }

  async function deliver(message: Delivery, signal: AbortSignal): Promise<void> {
    const email = externalFromDelivery(message);
    if (!email) throw new Error("not an external message");
    // Allowed characters are A-Z a-z 0-9 - . _ ~; the same key on every retry.
    const headers = { "idempotency-key": message.idempotencyKey.replace(/[^A-Za-z0-9._~-]/g, ".").slice(0, 256) };
    const body = sendBody(email);
    if (email.inReplyTo) {
      await api("POST", `${inboxPath}/messages/${encodeURIComponent(email.inReplyTo)}/reply`, { body, headers, signal });
    } else {
      await api("POST", `${inboxPath}/messages/send`, { body: { ...body, subject: email.subject }, headers, signal });
    }
  }

  return {
    name: "agentmail",
    poll,
    deliver,
    accepts(message) {
      const email = externalFromDelivery(message);
      return Boolean(email) && [...email!.to, ...email!.cc].every(isEmailAddress);
    },
    async start(signal) {
      const listener = config.agentmailWebsocketUrl ? listenForever(config.agentmailWebsocketUrl, signal) : undefined;
      while (!signal.aborted) {
        nudged = false;
        try {
          await poll(signal);
        } catch (error) {
          if (signal.aborted) break;
          console.error(JSON.stringify({ type: "agentmail.poll_failed", error: errorMessage(error) }));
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

/** The bare address from `Name <user@example.com>` or `user@example.com`, lower-cased. */
export function emailAddress(value: string): string {
  const angled = value.match(/<([^<>\s]+@[^<>\s]+)>/);
  return (angled?.[1] ?? value).trim().toLowerCase();
}

/** The new text of a message: AgentMail's extracted reply text, else the plain or stripped HTML body. */
function bodyText(message: AgentMailMessage): string {
  const text = message.extracted_text || message.text;
  if (text) return text;
  if (message.html) {
    return message.html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>|<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .trim();
  }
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
