import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../core/config.js";
import { checkRateLimit, secondsToNextMinute } from "../core/ratelimit.js";
import { insertEvent } from "../inbox/store.js";
import { log } from "../ops/log.js";
import { countIncident } from "../ops/telemetry/metrics.js";
import { submitApproval } from "../permissions/defer.js";
import { isOpRef } from "../secrets/catalog.js";
import { errorMessage } from "../util/errors.js";
import { textOf } from "../util/json.js";
import { secretsEqual } from "../util/secrets-equal.js";
import { loadWebhooks, RESERVED_SOURCES } from "../webhooks/config.js";
import { freshTimestamp, readWebhook, verifyWebhook, wantsEvent } from "../webhooks/verify.js";
import type { HandlerDeps } from "./deps.js";
import { HttpError } from "./errors.js";
import { viaFunnel } from "./operator.js";
import { json, parseBody, readRawBody } from "./respond.js";
import { SESSION_KEY } from "./ui/types.js";

/** Over the limit of this minute. A sender that repeats a refused event learns when that helps. */
function tooMany(res: ServerResponse): number {
  res.setHeader("retry-after", String(secondsToNextMinute()));
  json(res, 429, { error: "rate limit exceeded" });
  return 429;
}

/** POST /events: verify, validate and insert one event. Returns the HTTP status sent. */
export async function ingestEvent(
  deps: HandlerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  client: string,
): Promise<number> {
  const reply = (status: number, body: unknown): number => {
    json(res, status, body);
    return status;
  };
  const rl = checkRateLimit(deps.db, `events:${client}`, deps.config.rateLimitPerMinute);
  if (!rl.allowed) {
    countIncident("nightporter.http.rate_limited", { route: "/events" });
    return tooMany(res);
  }

  const raw = await readRawBody(req, deps.config.maxBodyBytes);
  const refusal = unsignedReason(deps.config, req, raw);
  if (refusal) return reply(401, { error: refusal });

  const event = readEvent(parseBody(raw));
  const result = insertEvent(deps.db, { ...event, maxAttempts: deps.config.eventMaxAttempts });

  deps.onEvent?.();
  return reply(200, {
    ok: true,
    inserted: result.inserted,
    eventId: result.event?.id ?? null,
  });
}

/** Why an event's sender is not trusted to post it, or undefined when the signature or secret is good. */
function unsignedReason(config: Config, req: IncomingMessage, raw: Buffer): string | undefined {
  // Through Funnel only a webhook signature counts: never the operator secret.
  const operator =
    !viaFunnel(req) && secretsEqual(String(req.headers["x-approval-secret"] ?? ""), config.approvalSecret);
  if (viaFunnel(req) && !config.webhookSecret) return "invalid signature";
  if (config.requireWebhookSecret && !config.webhookSecret && !operator) {
    return "set WEBHOOK_SECRET and sign events, or send x-approval-secret";
  }
  if (config.webhookSecret && !operator) {
    const sig = String(req.headers["x-signature"] ?? "");
    const timestamp = req.headers["x-timestamp"];
    if (typeof timestamp === "string") {
      if (!freshTimestamp(timestamp)) return "stale or invalid x-timestamp";
      if (!verifySignature(config.webhookSecret, Buffer.concat([Buffer.from(`${timestamp}.`), raw]), sig)) {
        return "invalid signature";
      }
    } else if (config.webhookRequireTimestamp || viaFunnel(req)) {
      return "x-timestamp required";
    } else if (!verifySignature(config.webhookSecret, raw, sig)) {
      return "invalid signature";
    }
  }
  return undefined;
}

type IncomingEvent = { source: string; sourceId: string; sessionKey: string | null; payload: unknown };

/** The event in a POST /events body. Throws a 400 that says which field is wrong. */
function readEvent(body: Record<string, unknown>): IncomingEvent {
  const { source: rawSource, sourceId: rawSourceId, id: rawId, sessionKey: rawSessionKey, inboxId, payload } = body;
  // An object would become the same text for every event, and all but the first would be dropped as duplicates.
  for (const [name, value] of Object.entries({ source: rawSource, sourceId: rawSourceId ?? rawId })) {
    if (typeof value === "object" && value !== null) throw new HttpError(400, `${name} must be text or a number`);
  }
  const source = textOf(rawSource ?? "webhook");
  if (RESERVED_SOURCES.has(source)) {
    throw new HttpError(400, "reserved event source");
  }
  const sourceId = textOf(rawSourceId ?? rawId);
  if (!sourceId) throw new HttpError(400, "sourceId required");

  // The worker serves one inbox; an event for another would be accepted and never run.
  if (inboxId !== undefined && inboxId !== "default") throw new HttpError(400, "unknown inboxId; leave it out");

  const sessionKey =
    rawSessionKey === undefined || rawSessionKey === null || rawSessionKey === "" ? null : rawSessionKey;
  // The control API takes no other keys, so such a session could not be answered or cleared there.
  if (sessionKey !== null && (typeof sessionKey !== "string" || !SESSION_KEY.test(sessionKey))) {
    throw new HttpError(400, "invalid session key");
  }
  if (sessionKey && /^(routine|ephemeral|task|chat|ui|cli|email|plugin):/.test(sessionKey)) {
    throw new HttpError(400, "reserved session key");
  }
  return { source, sourceId, sessionKey, payload: payload ?? body };
}

/** HMAC over the raw request body (not re-serialized JSON). */
function verifySignature(secret: string, rawBody: Buffer, header: string): boolean {
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const provided = header.replace(/^sha256=/, "");
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
  } catch {
    return false;
  }
}

/** Larger than the limit elsewhere: a service decides how much it sends, not the operator. */
const MAX_WEBHOOK_BYTES = 1_000_000;

/**
 * POST /hooks/<name>: an event from a service in webhooks.json, signed its own way.
 * The event's source is the webhook's name, so routines can start on it, and like
 * every webhook it is untrusted. Returns the HTTP status sent.
 */
export async function ingestWebhook(
  deps: HandlerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  client: string,
  name: string,
): Promise<number> {
  const reply = (status: number, body: unknown): number => {
    json(res, status, body);
    return status;
  };
  if (!checkRateLimit(deps.db, `events:${client}`, deps.config.rateLimitPerMinute).allowed) {
    countIncident("nightporter.http.rate_limited", { route: "/hooks" });
    return tooMany(res);
  }
  const hook = loadWebhooks(deps.config.webhooksConfigPath).webhooks.get(name);
  if (!hook?.enabled) return reply(404, { error: "unknown webhook" });
  const raw = await readRawBody(req, Math.max(deps.config.maxBodyBytes, MAX_WEBHOOK_BYTES));
  let secret: string;
  try {
    if (!deps.secrets) throw new Error("no secret broker");
    // Local references are read each time, so a new secret works at once; 1Password limits reads.
    secret = await deps.secrets.resolveRef(hook.secret, `webhook:${name}`, { fresh: !isOpRef(hook.secret) });
  } catch (error) {
    log.error("webhook.secret_unavailable", { webhook: name, error: errorMessage(error) });
    return reply(503, { error: "this webhook's secret is not available" });
  }
  const request = { headers: req.headers, raw };
  if (!verifyWebhook(hook, secret, request)) {
    log.warn("webhook.refused", { webhook: name, hookType: hook.type });
    return reply(401, { error: "invalid signature" });
  }
  const content = readWebhook(hook, request, parseBody(raw));
  if ("reply" in content) return reply(200, content.reply);
  if ("refuse" in content) return reply(401, { error: content.refuse });
  const { event, id, data } = content.event;
  // Answered as accepted, or the service would send it again.
  if (!wantsEvent(hook, event)) return reply(200, { ok: true, ignored: event });
  const result = insertEvent(deps.db, {
    source: name,
    sourceId: id,
    payload: { type: "webhook", webhook: name, event, data },
    maxAttempts: deps.config.eventMaxAttempts,
  });
  deps.onEvent?.();
  return reply(200, { ok: true, inserted: result.inserted, eventId: result.event?.id ?? null });
}

/** POST /events/approval: a decision from a script that holds the approval secret. */
export async function ingestApproval(
  deps: HandlerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  client: string,
): Promise<void> {
  const rl = checkRateLimit(deps.db, `approval:${client}`, deps.config.rateLimitPerMinute);
  if (!rl.allowed) {
    countIncident("nightporter.http.rate_limited", { route: "/events/approval" });
    tooMany(res);
    return;
  }

  const raw = await readRawBody(req, deps.config.maxBodyBytes);
  const { secret: bodySecret, deferredId: rawDeferredId, decision, reason } = parseBody(raw);
  const secret = textOf(bodySecret ?? req.headers["x-approval-secret"]);
  if (!secretsEqual(secret, deps.config.approvalSecret)) {
    return json(res, 401, { error: "invalid approval secret" });
  }

  const deferredId = textOf(rawDeferredId);
  if (decision !== "approved" && decision !== "denied") {
    return json(res, 400, { error: "decision must be approved or denied" });
  }
  if (!deferredId) return json(res, 400, { error: "deferredId required" });

  const result = submitApproval(
    deps.db,
    deferredId,
    decision,
    "approval-secret",
    typeof reason === "string" ? reason : undefined,
  );

  deps.onEvent?.();
  return json(res, 200, {
    ok: true,
    inserted: result.inserted,
    status: result.deferred.status,
    eventId: result.eventId,
  });
}
