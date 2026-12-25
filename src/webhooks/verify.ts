import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { asRecord, numberField, recordOrEmpty, stringField, type JsonObject } from "../util/json.js";
import type { Webhook } from "./config.js";

/** Signed requests may be at most this far from the server clock, either way. */
const WEBHOOK_TOLERANCE_SECONDS = 300;

/** Unix seconds within the tolerance window. */
export function freshTimestamp(value: string, now = Date.now()): boolean {
  if (!/^\d{9,11}$/.test(value)) return false;
  return Math.abs(now / 1000 - Number(value)) <= WEBHOOK_TOLERANCE_SECONDS;
}

export type WebhookRequest = { headers: IncomingHttpHeaders; raw: Buffer; now?: number };

function header(request: WebhookRequest, name: string): string {
  const value = request.headers[name];
  return typeof value === "string" ? value : "";
}

function same(expected: string, given: string): boolean {
  const [a, b] = [expected, given].map((value) => createHash("sha256").update(value).digest());
  return a !== undefined && b !== undefined && timingSafeEqual(a, b);
}

const hmac = (key: string | Buffer, encoding: "hex" | "base64", ...parts: (string | Buffer)[]) => {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part);
  return mac.digest(encoding);
};

/** The key inside a Standard Webhooks secret, which is base64 after its whsec_ prefix. */
const standardKey = (secret: string) => Buffer.from(secret.replace(/^whsec_/, ""), "base64");

/** GitLab's signing token starts with whsec_; its older secret token is sent as it is. */
const signsStandard = (type: Webhook["type"], secret: string) =>
  type === "standard" || (type === "gitlab" && secret.startsWith("whsec_"));

/** An empty key would make every signature forgeable, also one that only decodes to nothing. */
export function usableSecret(type: Webhook["type"], secret: string): boolean {
  return (signsStandard(type, secret) ? standardKey(secret).length : secret.length) > 0;
}

/** Svix, which many services send through, names the headers of Standard Webhooks svix-id and so on by default. */
const standardHeader = (request: WebhookRequest, name: "id" | "timestamp" | "signature") =>
  header(request, `webhook-${name}`) || header(request, `svix-${name}`);

/** https://github.com/standard-webhooks/standard-webhooks: used by Svix, OpenAI, GitLab's signing tokens and others. */
function standard(secret: string, request: WebhookRequest): boolean {
  const [id, timestamp] = [standardHeader(request, "id"), standardHeader(request, "timestamp")];
  if (!id || !freshTimestamp(timestamp, request.now)) return false;
  const expected = hmac(standardKey(secret), "base64", `${id}.${timestamp}.`, request.raw);
  return standardHeader(request, "signature")
    .split(" ")
    .some((item) => item.startsWith("v1,") && same(expected, item.slice(3)));
}

function stripe(secret: string, request: WebhookRequest): boolean {
  const entries = header(request, "stripe-signature")
    .split(",")
    .map((item) => item.trim());
  const timestamp = entries.find((item) => item.startsWith("t="))?.slice(2) ?? "";
  if (!freshTimestamp(timestamp, request.now)) return false;
  const expected = hmac(secret, "hex", `${timestamp}.`, request.raw);
  return entries.some((item) => item.startsWith("v1=") && same(expected, item.slice(3)));
}

function slack(secret: string, request: WebhookRequest): boolean {
  const timestamp = header(request, "x-slack-request-timestamp");
  return (
    freshTimestamp(timestamp, request.now) &&
    same(`v0=${hmac(secret, "hex", `v0:${timestamp}:`, request.raw)}`, header(request, "x-slack-signature"))
  );
}

/** Whether the service that holds `secret` sent exactly these bytes. */
export function verifyWebhook(hook: Webhook, secret: string, request: WebhookRequest): boolean {
  if (!usableSecret(hook.type, secret)) return false;
  switch (hook.type) {
    case "github":
      return same(`sha256=${hmac(secret, "hex", request.raw)}`, header(request, "x-hub-signature-256"));
    case "gitlab":
      return signsStandard(hook.type, secret)
        ? standard(secret, request)
        : same(secret, header(request, "x-gitlab-token"));
    case "stripe":
      return stripe(secret, request);
    case "slack":
      return slack(secret, request);
    case "linear":
      return same(hmac(secret, "hex", request.raw), header(request, "linear-signature"));
    case "sentry":
      return same(hmac(secret, "hex", request.raw), header(request, "sentry-hook-signature"));
    case "standard":
      return standard(secret, request);
    case "hmac": {
      const given = header(request, hook.header ?? "");
      return same(`${hook.prefix ?? ""}${hmac(secret, hook.encoding ?? "hex", request.raw)}`, given);
    }
    case "token":
      return same(secret, header(request, hook.header ?? "").replace(/^Bearer /i, ""));
  }
}

export type WebhookEvent = {
  /** The service's name for it, such as "issues.opened"; null when it gives none. */
  event: string | null;
  /** Identifies the event for deduplication. */
  id: string;
  data: JsonObject;
};

/** What a verified request is: an event, a setup check to answer without a run, or something to refuse. */
export type WebhookContent = { event: WebhookEvent } | { reply: JsonObject } | { refuse: string };

export function readWebhook(hook: Webhook, request: WebhookRequest, body: JsonObject): WebhookContent {
  const { type } = hook;
  const digest = `sha256:${createHash("sha256").update(request.raw).digest("hex")}`;
  const named = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(".") || null;
  switch (type) {
    // Where nothing signed names the delivery, the body's digest does: a header could be
    // changed to replay a captured request, and a redelivery has the same body.
    case "github": {
      const event = header(request, "x-github-event");
      if (event === "ping") return { reply: { pong: true } };
      return {
        event: {
          event: named(event, stringField(body, "action")),
          id: digest,
          data: asRecord(withoutLinks(body)) ?? body,
        },
      };
    }
    case "gitlab": {
      const { object_attributes: attributes } = body;
      const event = named(
        stringField(body, "object_kind") ?? stringField(body, "event_name"),
        stringField(recordOrEmpty(attributes), "action"),
      );
      return {
        event: { event, id: standardHeader(request, "id") || header(request, "idempotency-key") || digest, data: body },
      };
    }
    case "stripe":
      return { event: { event: named(stringField(body, "type")), id: stringField(body, "id") ?? digest, data: body } };
    case "slack": {
      if (stringField(body, "type") === "url_verification")
        return { reply: { challenge: stringField(body, "challenge") ?? "" } };
      const { event } = body;
      return {
        event: {
          event: named(stringField(recordOrEmpty(event), "type") ?? stringField(body, "type")),
          id: stringField(body, "event_id") ?? digest,
          // The deprecated verification token is a credential, and of no use to the agent.
          data: Object.fromEntries(Object.entries(body).filter(([key]) => key !== "token")),
        },
      };
    }
    case "linear": {
      const sent = numberField(body, "webhookTimestamp");
      if (sent === undefined || !freshTimestamp(String(Math.floor(sent / 1000)), request.now))
        return { refuse: "stale or missing webhookTimestamp" };
      return {
        event: { event: named(stringField(body, "type"), stringField(body, "action")), id: digest, data: body },
      };
    }
    case "sentry":
      return {
        event: {
          event: named(header(request, "sentry-hook-resource"), stringField(body, "action")),
          id: digest,
          data: body,
        },
      };
    case "standard":
      return { event: { event: named(stringField(body, "type")), id: standardHeader(request, "id"), data: body } };
    case "hmac":
    case "token":
      return {
        event: { event: named(stringField(body, "type") ?? stringField(body, "event")), id: digest, data: body },
      };
  }
}

/** "issues" takes issues.opened and issues.closed; "issues.opened" only that one. */
export function wantsEvent(hook: Webhook, event: string | null): boolean {
  if (hook.events.length === 0) return true;
  const name = event?.toLowerCase() ?? "";
  return hook.events.some((entry) => name === entry.toLowerCase() || name.startsWith(`${entry.toLowerCase()}.`));
}

/** GitHub repeats dozens of API addresses in every object. Without them the text fits in what a run reads. */
function withoutLinks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutLinks);
  const record = asRecord(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record)
      .filter(
        ([key]) =>
          key === "html_url" || !(key.endsWith("_url") || key === "url" || key === "node_id" || key === "_links"),
      )
      .map(([key, item]) => [key, withoutLinks(item)]),
  );
}
