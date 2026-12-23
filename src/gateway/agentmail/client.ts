import { z } from "zod";
import type { ExternalMessage } from "../../outbox/external.js";
import { assertPublicUrl, fetchChecked } from "../../tools/web.js";
import { expectShape, parseJson } from "../../util/json.js";

/** The fields of an AgentMail message this connector reads (the API uses snake_case). */
export const agentMailMessageSchema = z.object({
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
export type AgentMailMessage = z.infer<typeof agentMailMessageSchema>;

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

type MessageList = z.infer<typeof listMessagesResponseSchema>;
export type ListedMessage = NonNullable<MessageList["messages"]>[number];
type AttachmentInfo = z.infer<typeof attachmentSchema>;

const REQUEST_TIMEOUT_MS = 30_000;

export type AgentMailClientOptions = {
  baseUrl: string;
  apiKey: string;
  inboxId: string;
  /** Override for tests. */
  fetchImpl?: typeof fetch | undefined;
};

type RequestInit = {
  query?: Record<string, string | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal | undefined;
};

/** The AgentMail REST API for one inbox. */
export class AgentMailClient {
  private readonly opts: AgentMailClientOptions;
  private readonly base: string;
  private readonly inboxPath: string;
  private readonly doFetch: typeof fetch;

  constructor(opts: AgentMailClientOptions) {
    this.opts = opts;
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.inboxPath = `/v0/inboxes/${encodeURIComponent(opts.inboxId)}`;
    this.doFetch = opts.fetchImpl ?? fetch;
  }

  /** Call the REST API; the parsed JSON body is returned unvalidated, so callers check its shape. */
  private async call(method: "GET" | "POST", route: string, init: RequestInit = {}): Promise<unknown> {
    const url = new URL(`${this.base}${route}`);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await this.doFetch(url, {
      method,
      headers: {
        authorization: `Bearer ${this.opts.apiKey}`,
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

  private messagePath(messageId: string): string {
    return `${this.inboxPath}/messages/${encodeURIComponent(messageId)}`;
  }

  /** One message with its body, unvalidated: a malformed one is the caller's to skip. */
  async message(messageId: string, signal: AbortSignal | undefined): Promise<unknown> {
    return await this.call("GET", this.messagePath(messageId), { signal });
  }

  /** One page of messages; they carry a preview only, not the body. */
  async list(
    query: Record<string, string | undefined>,
    signal: AbortSignal | undefined,
  ): Promise<{ messages: ListedMessage[]; next: string | undefined }> {
    const page = expectShape(
      listMessagesResponseSchema,
      await this.call("GET", `${this.inboxPath}/messages`, { query, signal }),
      "agentmail message list",
    );
    return { messages: page.messages ?? [], next: page.next_page_token ?? undefined };
  }

  async attachment(messageId: string, attachmentId: string, signal: AbortSignal): Promise<AttachmentInfo> {
    const route = `${this.messagePath(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
    return expectShape(attachmentSchema, await this.call("GET", route, { signal }), "agentmail attachment");
  }

  /** Send a new email, or a reply that stays in its thread. */
  async send(email: ExternalMessage, idempotencyKey: string, signal: AbortSignal): Promise<void> {
    // Allowed characters are A-Z a-z 0-9 - . _ ~; the same key on every retry.
    const headers = { "idempotency-key": idempotencyKey.replace(/[^A-Za-z0-9._~-]/g, ".").slice(0, 256) };
    const body = { to: email.to, ...(email.cc.length ? { cc: email.cc } : {}), text: email.body };
    if (email.inReplyTo) {
      await this.call("POST", `${this.messagePath(email.inReplyTo)}/reply`, { body, headers, signal });
    } else {
      await this.call("POST", `${this.inboxPath}/messages/send`, {
        body: { ...body, subject: email.subject },
        headers,
        signal,
      });
    }
  }

  /** GET a signed file address. It is not an API call, so the key stays out of it. */
  async download(address: string, limit: number, signal: AbortSignal): Promise<Uint8Array> {
    const url = new URL(address);
    if (url.protocol !== "https:") throw new Error("the attachment address is not https");
    const init = { redirect: "error" as const, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) };
    const response = this.opts.fetchImpl
      ? await this.opts.fetchImpl(url, init)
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
}

/** A non-2xx answer from the AgentMail API. */
export class AgentMailHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
