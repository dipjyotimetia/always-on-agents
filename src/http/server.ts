import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:http";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
import { ApprovalConflict, submitApproval } from "../permissions/defer.js";
import { BASE_HEADERS, createUiHandler, type UiHandler } from "./ui/static.js";
import type { LiveBus } from "../ops/live.js";
import type { ChangeWatcher } from "../ops/changes.js";
import type { TailscaleClient } from "./tailscale.js";
import { requestOperator, authRoute, clientKey, safeTransport, viaFunnel } from "./operator.js";
import { isLoopbackAddress } from "./tailscale.js";
import { fromTrustedProxy, publicHost, viaPublicOrigin } from "./proxy-trust.js";
import type { SystemMonitor } from "../ops/system.js";
import { verifier } from "../operator/sessions.js";
import { secretsEqual, type Operator } from "./auth.js";
import { handleControl, HttpError } from "./control.js";
import { checkRateLimit } from "./ratelimit.js";
import { handleMcpOauthCallback } from "../mcp/http.js";
import { Health } from "../ops/health.js";
import { countIncident, parseTraceParent, span } from "../ops/telemetry.js";

export type HandlerDeps = {
  db: Db;
  config: Config;
  /** Optional wake hook after ingest */
  onEvent?: () => void;
  /** Live run progress for the control UI. */
  live?: LiveBus;
  changes?: ChangeWatcher;
  /** tailscaled LocalAPI, for Tailscale identity auth. */
  tailscale?: TailscaleClient;
  /** True for the private socket `tailscale serve` proxies to; only there are identity headers read. */
  serveListener?: boolean;
  /** Secret broker, for the Secrets view. */
  secrets?: SecretBroker;
  /** Loop heartbeats for GET /ready; without it /ready checks only the database. */
  health?: Health;
  /** Host and process sampler for GET /api/system; without it each request samples afresh. */
  system?: SystemMonitor;
};

import type { SecretBroker } from "../secrets/broker.js";
import { errorMessage } from "../util/errors.js";
import { isRecord, parseJson, stringField } from "../util/json.js";
import type { ErrorCode, WhoamiResponse } from "./ui/types.js";

export function createIngressServer(deps: HandlerDeps): Server {
  // Built per server, so a test or a second listener can point at its own UI directory.
  const serveUi = deps.config.enableUi ? createUiHandler(deps.config) : undefined;
  return createServer((req, res) => {
    void handle(deps, serveUi, req, res);
  });
}

async function handle(
  deps: HandlerDeps,
  serveUi: UiHandler | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const client = clientKey(deps, req);

    // Browsers on this machine can reach loopback. Pin the Host header against DNS
    // rebinding, refuse cross-site requests, and accept only JSON bodies so a web
    // page cannot post a "simple" request without a CORS preflight.
    const rejection = checkRequestOrigin(deps.config, req);
    if (rejection) return json(res, 403, { error: rejection });
    if (req.method === "POST" && !/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
      return json(res, 415, { error: "content-type must be application/json" });
    }

    // Funnel puts this listener on the public internet. Only signed webhooks may
    // come that way, and only when the operator asked for it.
    if (viaFunnel(req) && !(deps.config.allowFunnelEvents && req.method === "POST" && url.pathname === "/events")) {
      countIncident("aoa.http.funnel_refused");
      return json(res, 403, { error: "not available through Tailscale Funnel" });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { ok: true });
    }

    // Readiness for orchestrators: database, worker lease, scheduler and dispatcher loops.
    if (req.method === "GET" && url.pathname === "/ready") {
      const report = (deps.health ?? new Health()).report(deps.db, deps.config);
      // Loop ages, lease and STOP state are for this machine and operators only.
      const detailed = localCaller(deps, req) || Boolean(await requestOperator(deps, req));
      return json(res, report.ok ? 200 : 503, detailed ? report : { ok: report.ok });
    }

    if (deps.config.enableUi && req.method === "GET" && url.pathname === "/mcp/oauth/callback") {
      return await handleMcpOauthCallback({ deps, res, url, client });
    }

    if (serveUi?.(req, res, url)) return;

    if (deps.config.enableUi && url.pathname.startsWith("/api/")) {
      let rawBody: Buffer | undefined;
      const body = async () => {
        rawBody ??= await readRawBody(req, deps.config.maxBodyBytes);
        return parseBody(rawBody);
      };
      if (url.pathname.startsWith("/api/auth/")) {
        return await authRoute(deps, req, res, url.pathname, body, (status, payload) => json(res, status, payload));
      }
      let operator: Operator | undefined = await requestOperator(deps, req);
      // Older clients send the secret in the body of POST /api/control/stop.
      if (!operator && req.method === "POST" && url.pathname === "/api/control/stop") {
        const { secret } = await body();
        if (typeof secret === "string" && secretsEqual(secret, deps.config.approvalSecret)) operator = { via: "secret" };
      }
      if (req.method === "GET" && url.pathname === "/api/whoami") {
        if (!operator && (req.headers.authorization || req.headers["x-approval-secret"]) &&
            !checkRateLimit(deps.db, `auth:${client}`, deps.config.rateLimitPerMinute).allowed) {
          return json(res, 429, { error: "too many failed sign-ins" });
        }
        const whoami: WhoamiResponse = {
          operator: operator ?? null,
          passwordConfigured: Boolean(verifier(deps.config)),
          loginAllowed: safeTransport(deps, req),
          agentName: deps.config.agentName,
          tailscale: { enabled: deps.config.tailscaleUsers.length > 0, hostname: deps.config.tailscaleHostname ?? null },
        };
        return json(res, 200, whoami);
      }
      if (!operator) {
        const limited = !checkRateLimit(deps.db, `auth:${client}`, deps.config.rateLimitPerMinute).allowed;
        if (limited) countIncident("aoa.http.rate_limited", { route: "/api" });
        return json(res, limited ? 429 : 401, { error: limited ? "too many failed sign-ins" : "operator authentication required" });
      }
      // Tailscale identity is ambient like a cookie, so writes also need a header
      // that a cross-site form or a simple request cannot carry.
      if (req.method === "POST" && (operator.via === "tailscale" || operator.expiresAt !== undefined) && req.headers["x-aoa-csrf"] !== "1") {
        return json(res, 403, { error: "missing x-aoa-csrf header" });
      }
      if (await handleControl(
        deps, req, res, url, operator, body, (status, payload) => json(res, status, payload), () => requestOrigin(deps, req),
      )) return;
      return json(res, 404, { error: "not found" });
    }

    if (req.method === "GET" && url.pathname === "/metrics") {
      if (!await requestOperator(deps, req)) {
        const limited = !checkRateLimit(deps.db, `auth:${client}`, deps.config.rateLimitPerMinute).allowed;
        return json(res, limited ? 429 : 401, { error: "operator authentication required" });
      }
      const { getBacklogMetrics } = await import("../ops/metrics.js");
      return json(res, 200, getBacklogMetrics(deps.db, deps.config));
    }

    if (req.method === "POST" && url.pathname === "/events") {
      // A server span that continues the caller's trace (W3C traceparent). The event
      // stores this span's context, so the run that handles it links back here.
      const { traceparent } = req.headers;
      return await span("POST /events", {
        kind: "server",
        parent: parseTraceParent(traceparent),
        attributes: { "http.request.method": "POST", "http.route": "/events", "url.path": "/events" },
      }, async (traced) => {
        const status = await ingestEvent(deps, req, res, client);
        traced.set({ "http.response.status_code": status });
        if (status >= 500) traced.fail(`HTTP ${status}`, String(status));
      });
    }

    if (req.method === "POST" && url.pathname === "/events/approval") {
      const rl = checkRateLimit(
        deps.db,
        `approval:${client}`,
        deps.config.rateLimitPerMinute,
      );
      if (!rl.allowed) {
        countIncident("aoa.http.rate_limited", { route: "/events/approval" });
        return json(res, 429, { error: "rate limit exceeded" });
      }

      const raw = await readRawBody(req, deps.config.maxBodyBytes);
      const { secret: bodySecret, deferredId: rawDeferredId, decision } = parseBody(raw);
      const secret = String(bodySecret ?? req.headers["x-approval-secret"] ?? "");
      if (!secretsEqual(secret, deps.config.approvalSecret)) {
        return json(res, 401, { error: "invalid approval secret" });
      }

      const deferredId = String(rawDeferredId ?? "");
      if (decision !== "approved" && decision !== "denied") {
        return json(res, 400, { error: "decision must be approved or denied" });
      }
      if (!deferredId) return json(res, 400, { error: "deferredId required" });

      const result = submitApproval(deps.db, deferredId, decision, "approval-secret");

      deps.onEvent?.();
      return json(res, 200, {
        ok: true,
        inserted: result.inserted,
        status: result.deferred.status,
        eventId: result.eventId,
      });
    }

    json(res, 404, { error: "not found" });
  } catch (err) {
    const message = errorMessage(err);
    const status = err instanceof HttpError ? err.status : err instanceof SyntaxError ? 400
      : message === "body too large" ? 413 : err instanceof ApprovalConflict ? 409 : 500;
    json(res, status, {
      error: status === 500 ? "internal server error" : message,
      ...(err instanceof HttpError && err.code ? { code: err.code } : {}),
    });
  }
}

/** POST /events: verify, validate and insert one event. Returns the HTTP status sent. */
async function ingestEvent(deps: HandlerDeps, req: IncomingMessage, res: ServerResponse, client: string): Promise<number> {
  const reply = (status: number, body: unknown): number => {
    json(res, status, body);
    return status;
  };
  const rl = checkRateLimit(deps.db, `events:${client}`, deps.config.rateLimitPerMinute);
  if (!rl.allowed) {
    countIncident("aoa.http.rate_limited", { route: "/events" });
    return reply(429, { error: "rate limit exceeded" });
  }

  const raw = await readRawBody(req, deps.config.maxBodyBytes);
  // Through Funnel only a webhook signature counts: never the operator secret.
  const operator = !viaFunnel(req) &&
    secretsEqual(String(req.headers["x-approval-secret"] ?? ""), deps.config.approvalSecret);
  if (viaFunnel(req) && !deps.config.webhookSecret) return reply(401, { error: "invalid signature" });
  if (deps.config.requireWebhookSecret && !deps.config.webhookSecret && !operator) {
    return reply(401, { error: "set WEBHOOK_SECRET and sign events, or send x-approval-secret" });
  }
  if (deps.config.webhookSecret && !operator) {
    const sig = String(req.headers["x-signature"] ?? "");
    const timestamp = req.headers["x-timestamp"];
    if (typeof timestamp === "string") {
      if (!freshTimestamp(timestamp)) return reply(401, { error: "stale or invalid x-timestamp" });
      if (!verifySignature(deps.config.webhookSecret, Buffer.concat([Buffer.from(`${timestamp}.`), raw]), sig)) {
        return reply(401, { error: "invalid signature" });
      }
    } else if (deps.config.webhookRequireTimestamp || viaFunnel(req)) {
      return reply(401, { error: "x-timestamp required" });
    } else if (!verifySignature(deps.config.webhookSecret, raw, sig)) {
      return reply(401, { error: "invalid signature" });
    }
  }

  const body = parseBody(raw);
  const { source: rawSource, sourceId: rawSourceId, id: rawId, sessionKey: rawSessionKey, inboxId, payload } = body;
  const source = String(rawSource ?? "webhook");
  if (["approval", "timer", "routine", "task", "task_result", "chat", "cli", "operator"].includes(source)) {
    return reply(400, { error: "reserved event source" });
  }
  const sourceId = String(rawSourceId ?? rawId ?? "");
  if (!sourceId) return reply(400, { error: "sourceId required" });

  // The worker serves one inbox; an event for another would be accepted and never run.
  if (inboxId !== undefined && inboxId !== "default") return reply(400, { error: "unknown inboxId; leave it out" });

  const sessionKey = typeof rawSessionKey === "string" && rawSessionKey ? rawSessionKey : null;
  if (sessionKey && /^(routine|ephemeral|task|chat):/.test(sessionKey)) {
    return reply(400, { error: "reserved session key" });
  }
  const result = insertEvent(deps.db, {
    source,
    sourceId,
    sessionKey,
    payload: payload ?? body,
    maxAttempts: deps.config.eventMaxAttempts,
  });

  deps.onEvent?.();
  return reply(200, {
    ok: true,
    inserted: result.inserted,
    eventId: result.event?.id ?? null,
  });
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new Error("body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function parseBody(raw: Buffer): Record<string, unknown> {
  const parsed = raw.length ? parseJson(raw.toString("utf8")) : {};
  if (!isRecord(parsed)) {
    throw new SyntaxError("expected a JSON object");
  }
  return parsed;
}

const ERROR_CODES: Record<number, ErrorCode> = {
  400: "invalid_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict",
  413: "payload_too_large", 415: "unsupported_media_type", 429: "rate_limited", 500: "internal", 502: "bad_gateway",
};

/** Every error body is { error, code }: the message for people, the code for clients. */
function withErrorCode(status: number, body: unknown): unknown {
  if (!isRecord(body) || stringField(body, "error") === undefined || "code" in body) return body;
  return { ...body, code: ERROR_CODES[status] ?? "error" };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(status >= 400 ? withErrorCode(status, body) : body);
  res.writeHead(status, {
    ...BASE_HEADERS,
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function allowedHostValues(config: Config, port: number | undefined = config.port): Set<string> {
  const hosts = new Set<string>(["localhost", "127.0.0.1", "[::1]"].flatMap((host) => [host, `${host}:${port}`]));
  for (const host of config.allowedHosts) hosts.add(host.toLowerCase());
  const proxied = publicHost(config);
  if (proxied) hosts.add(proxied);
  const tailnetName = config.tailscaleHostname?.toLowerCase();
  if (tailnetName && tailnetName !== "auto") {
    hosts.add(tailnetName);
    hosts.add(`${tailnetName}:${port}`);
  }
  return hosts;
}

/**
 * This server's origin as the caller's browser sees it, taken from a Host header
 * on the allow-list. `tailscale serve` terminates TLS in front of the serve
 * socket, and a trusted proxy in front of PUBLIC_ORIGIN; every other listener is plain HTTP.
 */
export function requestOrigin(deps: Pick<HandlerDeps, "config" | "serveListener">, req: IncomingMessage): string {
  const host = String(req.headers.host ?? "").toLowerCase();
  if (!allowedHostValues(deps.config, req.socket.localPort ?? deps.config.port).has(host)) {
    throw new HttpError(400, "open the dashboard by a host name this server allows (ALLOWED_HOSTS) and try again");
  }
  const https = deps.serveListener === true || viaPublicOrigin(deps.config, req);
  return `${https ? "https" : "http"}://${host}`;
}

/** Returns a reason to refuse the request, or undefined when its Host and Origin are acceptable. */
export function checkRequestOrigin(config: Config, req: IncomingMessage): string | undefined {
  const allowed = allowedHostValues(config, req.socket.localPort ?? config.port);
  const host = String(req.headers.host ?? "").toLowerCase();
  if (!config.socketPath && !allowed.has(host)) return "unexpected Host header";
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost: string;
    try {
      originHost = new URL(String(origin)).host.toLowerCase();
    } catch {
      return "invalid Origin header";
    }
    if (originHost !== host || !allowed.has(originHost)) return "cross-origin requests are not allowed";
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return "cross-site requests are not allowed";
  return undefined;
}

/** Signed webhooks may be at most this far from the server clock, either way. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** Unix seconds within the tolerance window. */
export function freshTimestamp(value: string, now = Date.now()): boolean {
  if (!/^\d{9,11}$/.test(value)) return false;
  return Math.abs(now / 1000 - Number(value)) <= WEBHOOK_TOLERANCE_SECONDS;
}

/**
 * A caller on this machine over the main listener: TCP loopback, our own unix
 * socket, or the Docker bridge in the loopback-published profile. Never the
 * serve socket, whose callers are tailnet devices.
 */
function localCaller(deps: Pick<HandlerDeps, "config" | "serveListener">, req: IncomingMessage): boolean {
  if (deps.serveListener) return false;
  // A proxy on this machine connects from loopback on behalf of someone else.
  if (req.headers["x-forwarded-for"] !== undefined || fromTrustedProxy(deps.config, req)) return false;
  if (deps.config.socketPath || deps.config.dockerLoopback) return true;
  return isLoopbackAddress(req.socket.remoteAddress ?? "");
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
