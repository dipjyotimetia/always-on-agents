import type { ServerResponse } from "node:http";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { HttpError } from "../http/control.js";
import { checkRateLimit } from "../http/ratelimit.js";
import { stringField, type JsonObject } from "../util/json.js";
import { McpConfigError } from "./protocol.js";
import { safeMcpMessage } from "./sdk.js";
import {
  beginOauth,
  finishOauth,
  submitElicitation,
  testMcpServer,
} from "./bridge.js";
import { deleteMcpServer, saveMcpServer } from "./store.js";

export type McpHttpDeps = { db: Db; config: Config; onEvent?: () => void };

const CALL_TIMEOUT_MS = 20_000;

/**
 * GET /mcp/oauth/callback: where an authorization server sends the operator's
 * browser back. It carries no operator credential; the one-time `state` value
 * issued by POST /api/mcp/oauth/start is what ties it to a request the operator made.
 */
export async function handleMcpOauthCallback(opts: {
  deps: McpHttpDeps;
  res: ServerResponse;
  url: URL;
  client: string;
}): Promise<void> {
  const { deps, res, url } = opts;
  if (!checkRateLimit(deps.db, `mcp:${opts.client}`, deps.config.rateLimitPerMinute).allowed) {
    html(res, 429, callbackPage("Too many requests. Try again in a minute."));
    return;
  }
  try {
    const name = await finishOauth(deps.db, url.searchParams);
    html(res, 200, callbackPage(`Connected ${escapeHtml(name)}. Return to the dashboard.`));
  } catch (error) {
    html(res, 400, callbackPage(escapeHtml(safeMcpMessage(error))));
  }
}

/**
 * The MCP settings routes under /api/mcp/. The caller has already authenticated
 * the operator (and, for Tailscale identity, checked the CSRF header), exactly
 * as for the rest of the control API. Returns false when the path is not one of
 * these routes.
 */
export async function handleMcpApi(opts: {
  deps: McpHttpDeps;
  method: string;
  path: string;
  /** This server's own origin as the operator's browser reaches it, for the OAuth redirect. */
  origin: () => string;
  readJson: () => Promise<JsonObject>;
  reply: (status: number, body: unknown) => void;
}): Promise<boolean> {
  const { deps, path, reply } = opts;
  if (!path.startsWith("/api/mcp/")) return false;
  if (opts.method !== "POST") {
    reply(404, { error: "not found" });
    return true;
  }
  const id = (body: JsonObject) => stringField(body, "id") ?? "";
  try {
    switch (path) {
      case "/api/mcp/servers":
        reply(200, { ok: true, server: saveMcpServer(deps.db, await opts.readJson()) });
        return true;
      case "/api/mcp/servers/delete":
        deleteMcpServer(deps.db, id(await opts.readJson()));
        reply(200, { ok: true });
        return true;
      case "/api/mcp/servers/test": {
        const body = await opts.readJson();
        const discovered = await testMcpServer(deps.db, id(body), AbortSignal.timeout(CALL_TIMEOUT_MS));
        reply(200, { ok: true, discovered });
        return true;
      }
      case "/api/mcp/oauth/start": {
        const body = await opts.readJson();
        const redirectUri = `${opts.origin()}/mcp/oauth/callback`;
        const started = await beginOauth(deps.db, id(body), redirectUri, AbortSignal.timeout(CALL_TIMEOUT_MS));
        reply(200, { ok: true, url: started.url, redirectUri });
        return true;
      }
      case "/api/mcp/elicitations": {
        const body = await opts.readJson();
        const { answers } = body;
        const result = submitElicitation(deps.db, id(body), answers);
        deps.onEvent?.();
        reply(200, { ok: true, pending: result.pending });
        return true;
      }
      default:
        reply(404, { error: "not found" });
        return true;
    }
  } catch (error) {
    if (error instanceof SyntaxError) reply(400, { error: error.message });
    else if (error instanceof Error && error.message === "body too large") reply(413, { error: error.message });
    else if (error instanceof McpConfigError) reply(400, { error: error.message });
    else if (error instanceof HttpError) reply(error.status, { error: error.message });
    else reply(502, { error: safeMcpMessage(error) });
    return true;
  }
}

function callbackPage(message: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>MCP authorization</title>
<body style="margin:0;background:#131516;color:#f1f1ed;font:16px/1.5 sans-serif;display:grid;min-height:100vh;place-items:center">
<p style="max-width:36rem;padding:24px">${message}</p></body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;").replaceAll("'", "&#39;");
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // The page has one inline style and nothing else; nothing may load or run.
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}
