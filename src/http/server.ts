import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { checkRateLimit } from "../core/ratelimit.js";
import { handleMcpOauthCallback, sendMcpClientDocument } from "../mcp/http.js";
import { Health } from "../ops/health.js";
import { countIncident } from "../ops/telemetry/metrics.js";
import { parseTraceParent, span } from "../ops/telemetry/spans.js";
import { verifier } from "../operator/sessions.js";
import { ApprovalConflict } from "../permissions/defer.js";
import { errorMessage } from "../util/errors.js";
import { handleControl } from "./control.js";
import type { HandlerDeps } from "./deps.js";
import { HttpError } from "./errors.js";
import { ingestApproval, ingestEvent, ingestWebhook } from "./ingest.js";
import { authRoute, clientKey, requestOperator, safeTransport, viaFunnel } from "./operator.js";
import { checkRequestOrigin, localCaller, requestOrigin } from "./request-origin.js";
import { json, parseBody, readRawBody } from "./respond.js";
import { BASE_HEADERS, createUiHandler, type UiHandler } from "./ui/static.js";
import type { Operator, WhoamiResponse } from "./ui/types.js";

const OAUTH_CALLBACK = "/mcp/oauth/callback";
const OAUTH_CLIENT = "/mcp/oauth/client.json";

/** One request on its way through the routes. */
type Exchange = {
  deps: HandlerDeps;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** Who is calling, for rate limits. */
  client: string;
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
    await route({ deps, req, res, url, client: clientKey(deps, req) }, serveUi);
  } catch (err) {
    replyWithError(res, err);
  }
}

/** The checks every request passes, then the first route that takes it. */
async function route(exchange: Exchange, serveUi: UiHandler | undefined): Promise<void> {
  const { deps, req, res, url, client } = exchange;
  const get = req.method === "GET";
  const post = req.method === "POST";
  const oauthCallback = get && url.pathname === OAUTH_CALLBACK;
  const hook = post ? /^\/hooks\/([a-z0-9-]{1,30})$/.exec(url.pathname)?.[1] : undefined;
  const event = post && (url.pathname === "/events" || hook !== undefined);
  if (refused(exchange, oauthCallback, event)) return;

  if (get && url.pathname === "/health") return json(res, 200, { ok: true });
  if (get && url.pathname === "/ready") return await readiness(exchange);
  if (deps.config.enableUi && oauthCallback) return await handleMcpOauthCallback({ deps, res, url, client });
  if (deps.config.enableUi && get && url.pathname === OAUTH_CLIENT)
    return sendMcpClientDocument({ deps, res, url, client, origin: requestOrigin(deps, req) });
  if (serveUi?.(req, res, url)) return;
  if (deps.config.enableUi && url.pathname.startsWith("/api/")) return await controlApi(exchange);
  if (get && url.pathname === "/metrics") return await metrics(exchange);
  if (event) return await tracedIngest(exchange, hook);
  if (post && url.pathname === "/events/approval") return await ingestApproval(deps, req, res, client);
  json(res, 404, { error: "not found" });
}

/**
 * Browsers on this machine can reach loopback. Pin the Host header against DNS
 * rebinding, refuse cross-site requests, and accept only JSON bodies so a web
 * page cannot post a "simple" request without a CORS preflight.
 */
function refused({ deps, req, res }: Exchange, oauthCallback: boolean, event: boolean): boolean {
  const rejection = checkRequestOrigin(deps, req, oauthCallback);
  if (rejection) {
    if (req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate") refusedPage(res, rejection);
    else json(res, 403, { error: rejection });
    return true;
  }
  // Some services name their own kind of JSON, such as application/cloudevents+json. A page cannot send that either without a preflight.
  const jsonType = event ? /^application\/([\w.-]+\+)?json\b/i : /^application\/json\b/i;
  if (req.method === "POST" && !jsonType.test(req.headers["content-type"] ?? "")) {
    json(res, 415, { error: "content-type must be application/json" });
    return true;
  }
  // Funnel puts this listener on the public internet. Only signed webhooks may
  // come that way, and only when the operator asked for it.
  if (viaFunnel(req) && !(deps.config.allowFunnelEvents && event)) {
    countIncident("nightporter.http.funnel_refused");
    json(res, 403, { error: "not available through Tailscale Funnel" });
    return true;
  }
  return false;
}

/** For the person who followed a link here: what happened, and how to get in all the same. */
function refusedPage(res: ServerResponse, rejection: string): void {
  const help = rejection.startsWith("cross-site")
    ? "You came here by a link on another website. The agent opens no page that way, so that no website can use " +
      "your sign-in.\n\nTo go on, copy the address, open a new tab and paste it there. A bookmark works too."
    : "The agent does not know the name you reached it by. Use one that it knows, such as localhost on its own " +
      "machine, or add this name to ALLOWED_HOSTS and restart the agent.";
  res.writeHead(403, { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(`Nightporter did not open this page: ${rejection}.\n\n${help}\n`);
}

/** Readiness for orchestrators: database, worker lease, scheduler and dispatcher loops. */
async function readiness({ deps, req, res }: Exchange): Promise<void> {
  const report = (deps.health ?? new Health()).report(deps.db, deps.config);
  // Loop ages, lease and STOP state are for this machine and operators only.
  const detailed = localCaller(deps, req) || Boolean(await requestOperator(deps, req));
  json(res, report.ok ? 200 : 503, detailed ? report : { ok: report.ok });
}

/** Counts a caller that did not prove to be an operator. True once it has tried too often. */
function tooManyAttempts({ deps, client }: Exchange): boolean {
  return !checkRateLimit(deps.db, `auth:${client}`, deps.config.rateLimitPerMinute).allowed;
}

async function metrics(exchange: Exchange): Promise<void> {
  const { deps, req, res } = exchange;
  if (!(await requestOperator(deps, req))) {
    return json(res, tooManyAttempts(exchange) ? 429 : 401, { error: "operator authentication required" });
  }
  const { getBacklogMetrics } = await import("../ops/metrics.js");
  json(res, 200, getBacklogMetrics(deps.db, deps.config));
}

/** /api/*: signing in, who is calling, and for an operator the control API. */
async function controlApi(exchange: Exchange): Promise<void> {
  const { deps, req, res, url } = exchange;
  const reply = (status: number, payload: unknown) => json(res, status, payload);
  let rawBody: Buffer | undefined;
  const body = async () => {
    rawBody ??= await readRawBody(req, deps.config.maxBodyBytes);
    return parseBody(rawBody);
  };
  if (url.pathname.startsWith("/api/auth/")) return await authRoute(deps, req, res, url.pathname, body, reply);

  const operator = await requestOperator(deps, req);
  if (req.method === "GET" && url.pathname === "/api/whoami") return whoami(exchange, operator);
  if (!operator) {
    const limited = tooManyAttempts(exchange);
    if (limited) countIncident("nightporter.http.rate_limited", { route: "/api" });
    return reply(limited ? 429 : 401, {
      error: limited ? "too many failed sign-ins" : "operator authentication required",
    });
  }
  // Tailscale identity is ambient like a cookie, so writes also need a header
  // that a cross-site form or a simple request cannot carry.
  const ambient = operator.via === "tailscale" || operator.expiresAt !== undefined;
  if (req.method === "POST" && ambient && req.headers["x-nightporter-csrf"] !== "1") {
    return reply(403, { error: "missing x-nightporter-csrf header" });
  }
  const origin = () => requestOrigin(deps, req);
  if (await handleControl(deps, { req, res, url, operator, body, reply, origin })) return;
  reply(404, { error: "not found" });
}

function whoami(exchange: Exchange, operator: Operator | undefined): void {
  const { deps, req, res } = exchange;
  const { config } = deps;
  const tried = req.headers.authorization || req.headers["x-approval-secret"];
  if (!operator && tried && tooManyAttempts(exchange)) {
    return json(res, 429, { error: "too many failed sign-ins" });
  }
  const answer: WhoamiResponse = {
    operator: operator ?? null,
    passwordConfigured: Boolean(verifier(config)),
    loginAllowed: safeTransport(deps, req),
    agentName: config.agentName,
    tailscale: { enabled: config.tailscaleUsers.length > 0, hostname: config.tailscaleHostname ?? null },
  };
  json(res, 200, answer);
}

/**
 * Takes an event in a server span that continues the caller's trace (W3C traceparent).
 * The event stores this span's context, so the run that handles it links back here.
 */
async function tracedIngest({ deps, req, res, url, client }: Exchange, hook: string | undefined): Promise<void> {
  const { traceparent } = req.headers;
  const name = hook === undefined ? "/events" : "/hooks/<name>";
  await span(
    `POST ${name}`,
    {
      kind: "server",
      parent: parseTraceParent(traceparent),
      attributes: { "http.request.method": "POST", "http.route": name, "url.path": url.pathname },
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

function errorStatus(err: unknown): number {
  if (err instanceof HttpError) return err.status;
  if (err instanceof SyntaxError) return 400;
  return err instanceof ApprovalConflict ? 409 : 500;
}

function replyWithError(res: ServerResponse, err: unknown): void {
  const status = errorStatus(err);
  json(res, status, {
    error: status === 500 ? "internal server error" : errorMessage(err),
    ...(err instanceof HttpError && err.code ? { code: err.code } : {}),
  });
}

function requestUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? "/", "http://localhost");
  } catch {
    throw new HttpError(400, "malformed path");
  }
}
