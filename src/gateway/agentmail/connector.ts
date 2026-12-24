import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { log } from "../../ops/log.js";
import { DeliveryRejected, DeliveryUnreachable, throwIfUnreachable, type Delivery } from "../../outbox/dispatcher.js";
import { externalFromDelivery, isEmailAddress } from "../../outbox/external.js";
import type { Attachment } from "../../tools/attachments.js";
import { errorMessage } from "../../util/errors.js";
import { sleep } from "../../util/sleep.js";
import { Link } from "../links.js";
import type { Connector, GatewaySocketFactory } from "../types.js";
import { AgentMailClient, AgentMailHttpError } from "./client.js";
import { createMailReceiver } from "./receiver.js";
import { reportReturned } from "./returned.js";
import { listenForMail } from "./socket.js";
import { MailState } from "./state.js";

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
 * Idempotency-Key, so an outbox retry never sends the same email twice. When AgentMail
 * reports later that one came back, the operator is told (returned.ts).
 */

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

const MAX_ATTACHMENT_BYTES = 20_000_000;
const MAX_ATTACHMENT_TEXT_BYTES = 2_000_000;

export function createAgentMailConnector(opts: AgentMailOptions): AgentMailConnector {
  const { db, config, apiKey, inboxId } = opts;
  const client = new AgentMailClient({
    baseUrl: config.agentmailBaseUrl,
    apiKey,
    inboxId,
    fetchImpl: opts.fetchImpl,
  });
  const state = new MailState(db, inboxId);
  const link = new Link(db, { id: "agentmail", name: "Email", secret: apiKey });
  const receiver = createMailReceiver({ db, config, inboxId, client, state, onEvent: opts.onEvent });
  // Set by the websocket when mail arrives; the poll loop checks it before sleeping.
  let nudged = false;
  let wake: (() => void) | undefined;
  const nudge = () => {
    receiver.recheckHeld();
    nudged = true;
    wake?.();
  };

  async function readAttachment(messageId: string, attachmentId: string, signal: AbortSignal): Promise<Attachment> {
    // Only mail that reached the agent: not what the sender list or AgentMail kept out.
    if (!state.ingested(messageId)) throw new Error("unknown message_id; use the messageId of an email event");
    const info = await client.attachment(messageId, attachmentId, signal);
    if (info.size > MAX_ATTACHMENT_BYTES)
      throw new Error(`the attachment is larger than ${MAX_ATTACHMENT_BYTES / 1e6} MB`);
    const bytes = await client.download(info.download_url, MAX_ATTACHMENT_BYTES, signal);
    // The file is what matters; without the extracted text it can still be used from the workspace.
    const text = info.text_url
      ? await client
          .download(info.text_url, MAX_ATTACHMENT_TEXT_BYTES, signal)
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

  async function deliver(message: Delivery, signal: AbortSignal): Promise<void> {
    const email = externalFromDelivery(message);
    if (!email) throw new DeliveryRejected("not an external message");
    try {
      await client.send(email, message.idempotencyKey, signal);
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
    poll: receiver.poll,
    deliver,
    readAttachment,
    accepts(message) {
      const email = externalFromDelivery(message);
      return email !== undefined && [...email.to, ...email.cc].every(isEmailAddress);
    },
    async start(signal) {
      link.down();
      const listener = config.agentmailWebsocketUrl
        ? listenForMail(
            {
              url: config.agentmailWebsocketUrl,
              apiKey,
              inboxId,
              onMail: nudge,
              onReturned: (event) => {
                reportReturned(db, client, event, signal).catch((error: unknown) => {
                  log.error("agentmail.returned_not_reported", { error: errorMessage(error) });
                });
              },
              webSocketImpl: opts.webSocketImpl,
            },
            signal,
          )
        : undefined;
      while (!signal.aborted) {
        nudged = false;
        try {
          await receiver.poll(signal);
          link.up();
        } catch (error) {
          if (signal.aborted) break;
          log.error("agentmail.poll_failed", { error: errorMessage(error) });
          const badKey = error instanceof AgentMailHttpError && [401, 403].includes(error.status);
          link.down(
            badKey
              ? "AgentMail does not accept the API key for this inbox. Check AGENTMAIL_API_KEY and AGENTMAIL_INBOX_ID, then restart the agent."
              : errorMessage(error),
            badKey,
          );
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
