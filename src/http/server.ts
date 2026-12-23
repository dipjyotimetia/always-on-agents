import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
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
import { secretsEqual } from "./auth.js";
import { endCompressed } from "./compress.js";
import { handleControl } from "./control.js";
import { HttpError } from "./errors.js";
import { checkRateLimit } from "./ratelimit.js";
import { handleMcpOauthCallback } from "../mcp/http.js";
import { Health } from "../ops/health.js";
import type { BrowserManager } from "../tools/browser.js";
import type { ModelSignIns } from "../agent/brains/sign-ins.js";
import type { PluginHost } from "../plugins/host.js";
import { countIncident, parseTraceParent, span } from "../ops/telemetry.js";
import type { SecretBroker } from "../secrets/broker.js";
import { isOpRef } from "../secrets/catalog.js";
import { log } from "../ops/log.js";
import { loadWebhooks, RESERVED_SOURCES } from "../webhooks/config.js";
import { freshTimestamp, readWebhook, verifyWebhook, wantsEvent } from "../webhooks/verify.js";
import { errorMessage } from "../util/errors.js";
import { isRecord, parseJson, stringField, textOf } from "../util/json.js";
import { SESSION_KEY } from "./ui/contract.js";
import type { ErrorCode, WhoamiResponse } from "./ui/types.js";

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
  /** Plugins from plugins.json, for the Plugins view. */
  plugins?: PluginHost;
  /** The agent's browser, for the Browser view. */
  browser?: BrowserManager;
  /** Sign-ins to model providers, for the Models view. */
  signIns?: ModelSignIns;
  /** Loop heartbeats for GET /ready; without it /ready checks only the database. */
  health?: Health;
  /** Host and process sampler for GET /api/system; without it each request samples afresh. */
  system?: SystemMonitor;
};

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
    const url = requestUrl(req);
    const client = clientKey(deps, req);

    // Browsers on this machine can reach loopback. Pin the Host header against DNS
    // rebinding, refuse cross-site requests, and accept only JSON bodies so a web
    // page cannot post a "simple" request without a CORS preflight.
    const oauthCallback = req.method === "GET" && url.pathname === OAUTH_CALLBACK;
    const rejection = checkRequestOrigin(deps, req, oauthCallback);
    if (rejection) return json(res, 403, { error: rejection });
    if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }

    const hook = req.method === "POST" ? /^\/hooks\/([a-z0-9-]{1,30})$/.exec(url.pathname)?.[1] : undefined;

    // Funnel puts this listener on the public internet. Only signed webhooks may
    // come that way, and only when the operator asked for it.
    if (
      viaFunnel(req) &&
      !(deps.config.allowFunnelEvents && req.method === "POST" && (url.pathname === "/events" || hook !== undefined))
    ) {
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

    if (deps.config.enableUi && oauthCallback) {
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
      const operator = await requestOperator(deps, req);
      if (req.method === "GET" && url.pathname === "/api/whoami") {
        if (
          !operator &&
          (req.headers.authorization || req.headers["x-approval-secret"]) &&
          !checkRateLimit(deps.db, `auth:${client}`, deps.config.rateLimitPerMinute).allowed
        ) {
          return json(res, 429, { error: "too many failed sign-ins" });
        }
        const whoami: WhoamiResponse = {
          operator: operator ?? null,
          passwordConfigured: Boolean(verifier(deps.config)),
          loginAllowed: safeTransport(deps, req),
          agentName: deps.config.agentName,
          tailscale: {
            enabled: deps.config.tailscaleUsers.length > 0,
            hostname: deps.config.tailscaleHostname ?? null,
          },
        };
        return json(res, 200, whoami);
      }
      if (!operator) {
        const limited = !checkRateLimit(deps.db, `auth:${client}`, deps.config.rateLimitPerMinute).allowed;
        if (limited) countIncident("aoa.http.rate_limited", { route: "/api" });
        return json(res, limited ? 429 : 401, {
          error: limited ? "too many failed sign-ins" : "operator authentication required",
        });
      }
      // Tailscale identity is ambient like a cookie, so writes also need a header
      // that a cross-site form or a simple request cannot carry.
      if (
        req.method === "POST" &&
        (operator.via === "tailscale" || operator.expiresAt !== undefined) &&
        req.headers["x-aoa-csrf"] !== "1"
      ) {
        return json(res, 403, { error: "missing x-aoa-csrf header" });
      }
      if (
        await handleControl(
          deps,
          req,
          res,
          url,
          operator,
          body,
          (status, payload) => json(res, status, payload),
          () => requestOrigin(deps, req),
        )
      )
        return;
      return json(res, 404, { error: "not found" });
    }

    if (req.method === "GET" && url.pathname === "/metrics") {
      if (!(await requestOperator(deps, req))) {
        const limited = !checkRateLimit(deps.db, `auth:${client}`, deps.config.rateLimitPerMinute).allowed;
        return json(res, limited ? 429 : 401, { error: "operator authentication required" });
      }
      const { getBacklogMetrics } = await import("../ops/metrics.js");
      return json(res, 200, getBacklogMetrics(deps.db, deps.config));
    }

    if (req.method === "POST" && (url.pathname === "/events" || hook !== undefined)) {
      // A server span that continues the caller's trace (W3C traceparent). The event
      // stores this span's context, so the run that handles it links back here.
      const { traceparent } = req.headers;
      const route = hook === undefined ? "/events" : "/hooks/<name>";
      return await span(
        `POST ${route}`,
        {
          kind: "server",
          parent: parseTraceParent(traceparent),
          attributes: { "http.request.method": "POST", "http.route": route, "url.path": url.pathname },
        },
        async (traced) => {
          const status =
            hook === undefined
              ? await ingestEvent(deps, req, res, client)
              : await ingestWebhook(deps, req, res, client, hook);
          traced.set({ "http.response.status_code": status });
          if (status >= 500) traced.fail(`HTTP ${status}`, String(status));
        },
      );
    }

    if (req.method === "POST" && url.pathname === "/events/approval") {
      const rl = checkRateLimit(deps.db, `approval:${client}`, deps.config.rateLimitPerMinute);
      if (!rl.allowed) {
        countIncident("aoa.http.rate_limited", { route: "/events/approval" });
        return json(res, 429, { error: "rate limit exceeded" });
      }

      const raw = await readRawBody(req, deps.config.maxBodyBytes);
      const { secret: bodySecret, deferredId: rawDeferredId, decision } = parseBody(raw);
      const secret = textOf(bodySecret ?? req.headers["x-approval-secret"]);
      if (!secretsEqual(secret, deps.config.approvalSecret)) {
        return json(res, 401, { error: "invalid approval secret" });
      }

      const deferredId = textOf(rawDeferredId);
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
    const status =
      err instanceof HttpError
        ? err.status
        : err instanceof SyntaxError
          ? 400
          : err instanceof ApprovalConflict
            ? 409
            : 500;
    json(res, status, {
      error: status === 500 ? "internal server error" : message,
      ...(err instanceof HttpError && err.code ? { code: err.code } : {}),
    });
  }
}

const OAUTH_CALLBACK = "/mcp/oauth/callback";

function requestUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? "/", "http://localhost");
  } catch {
    throw new HttpError(400, "malformed path");
  }
}

/** POST /events: verify, validate and insert one event. Returns the HTTP status sent. */
async function ingestEvent(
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
    countIncident("aoa.http.rate_limited", { route: "/events" });
    return reply(429, { error: "rate limit exceeded" });
  }

  const raw = await readRawBody(req, deps.config.maxBodyBytes);
  // Through Funnel only a webhook signature counts: never the operator secret.
  const operator =
    !viaFunnel(req) && secretsEqual(String(req.headers["x-approval-secret"] ?? ""), deps.config.approvalSecret);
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
  // An object would become the same text for every event, and all but the first would be dropped as duplicates.
  for (const [name, value] of Object.entries({ source: rawSource, sourceId: rawSourceId ?? rawId })) {
    if (typeof value === "object" && value !== null) return reply(400, { error: `${name} must be text or a number` });
  }
  const source = textOf(rawSource ?? "webhook");
  if (RESERVED_SOURCES.has(source)) {
    return reply(400, { error: "reserved event source" });
  }
  const sourceId = textOf(rawSourceId ?? rawId);
  if (!sourceId) return reply(400, { error: "sourceId required" });

  // The worker serves one inbox; an event for another would be accepted and never run.
  if (inboxId !== undefined && inboxId !== "default") return reply(400, { error: "unknown inboxId; leave it out" });

  const sessionKey =
    rawSessionKey === undefined || rawSessionKey === null || rawSessionKey === "" ? null : rawSessionKey;
  // The control API takes no other keys, so such a session could not be answered or cleared there.
  if (sessionKey !== null && (typeof sessionKey !== "string" || !SESSION_KEY.test(sessionKey))) {
    return reply(400, { error: "invalid session key" });
  }
  if (sessionKey && /^(routine|ephemeral|task|chat|ui|cli|email|plugin):/.test(sessionKey)) {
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

/** Larger than the limit elsewhere: a service decides how much it sends, not the operator. */
const MAX_WEBHOOK_BYTES = 1_000_000;

/**
 * POST /hooks/<name>: an event from a service in webhooks.json, signed its own way.
 * The event's source is the webhook's name, so routines can start on it, and like
 * every webhook it is untrusted. Returns the HTTP status sent.
 */
async function ingestWebhook(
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
    countIncident("aoa.http.rate_limited", { route: "/hooks" });
    return reply(429, { error: "rate limit exceeded" });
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
    log.warn("webhook.refused", { webhook: name, type: hook.type });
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

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) throw new HttpError(400, "unreadable body");
    const buf: Buffer = chunk;
    size += buf.length;
    if (size > maxBytes) throw new HttpError(413, "body too large");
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
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  429: "rate_limited",
  500: "internal",
  502: "bad_gateway",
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
  endCompressed(
    res,
    status,
    {
      ...BASE_HEADERS,
      "content-type": "application/json",
      "cache-control": "no-store",
    },
    Buffer.from(payload),
  );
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
  const host = requestHost(deps, req);
  if (!hostAllowed(deps, req, host)) {
    throw new HttpError(400, "open the dashboard by a host name this server allows (ALLOWED_HOSTS) and try again");
  }
  const https = deps.serveListener === true || viaPublicOrigin(deps.config, req);
  return `${https ? "https" : "http"}://${host}`;
}

/**
 * The host the caller asked for. For a `unix:` target `tailscale serve` sends
 * `Host: localhost` and puts the real one in X-Forwarded-Host, replacing whatever the
 * client sent. That header is believed only on the serve socket, where only tailscaled connects.
 */
function requestHost(deps: Pick<HandlerDeps, "serveListener">, req: IncomingMessage): string {
  const { "x-forwarded-host": forwarded } = req.headers;
  return (deps.serveListener && typeof forwarded === "string" ? forwarded : (req.headers.host ?? "")).toLowerCase();
}

function hostAllowed(deps: Pick<HandlerDeps, "config" | "serveListener">, req: IncomingMessage, host: string): boolean {
  const { config } = deps;
  if (allowedHostValues(config, req.socket.localPort ?? config.port).has(host)) return true;
  // A container or sandbox publishes this port on one it picks. A loopback name is what
  // guards against DNS rebinding; the port adds nothing, and Origin must still equal Host.
  if (!deps.serveListener && /^(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(host)) return true;
  // Serve and Funnel can publish on another port, such as 8443.
  return (
    deps.serveListener === true &&
    Boolean(config.tailscaleHostname) &&
    host.replace(/:\d{1,5}$/, "") === config.tailscaleHostname?.toLowerCase()
  );
}

/**
 * Returns a reason to refuse the request, or undefined when its Host and Origin are
 * acceptable. An authorization server sends the operator's browser to the OAuth callback
 * from its own site, so there a cross-site page load is expected; the one-time `state` guards it.
 */
function checkRequestOrigin(
  deps: Pick<HandlerDeps, "config" | "serveListener">,
  req: IncomingMessage,
  oauthCallback: boolean,
): string | undefined {
  const host = requestHost(deps, req);
  if ((deps.serveListener || !deps.config.socketPath) && !hostAllowed(deps, req, host)) return "unexpected Host header";
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return "invalid Origin header";
    }
    if (originHost !== host || !hostAllowed(deps, req, originHost)) return "cross-origin requests are not allowed";
  }
  const { "sec-fetch-site": site, "sec-fetch-mode": mode } = req.headers;
  if (oauthCallback && (mode === undefined || mode === "navigate")) return undefined;
  if (site !== undefined && site !== "same-origin" && site !== "none") return "cross-site requests are not allowed";
  return undefined;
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
