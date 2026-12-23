import type { ServerResponse } from "node:http";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { checkRateLimit } from "../core/ratelimit.js";
import { clientMetadataFor } from "./auth.js";
import { safeMcpMessage } from "./sdk.js";
import { finishOauth } from "./sign-in.js";

export type McpHttpDeps = { db: Db; config: Config; onEvent?: () => void };

/**
 * GET /mcp/oauth/client.json: a client ID metadata document. Its address can be the client
 * ID at an authorization server that supports them, as long as that server can reach it.
 */
export function sendMcpClientDocument(opts: {
  deps: McpHttpDeps;
  res: ServerResponse;
  url: URL;
  client: string;
  origin: string;
}): void {
  const { deps, res, url, client, origin } = opts;
  const { allowed } = checkRateLimit(deps.db, `mcp:${client}`, deps.config.rateLimitPerMinute);
  const body = JSON.stringify(
    allowed
      ? { client_id: `${origin}${url.pathname}`, ...clientMetadataFor(`${origin}/mcp/oauth/callback`, false) }
      : { error: "too many requests" },
  );
  res.writeHead(allowed ? 200 : 429, {
    "content-type": "application/json",
    "cache-control": allowed ? "public, max-age=3600" : "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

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

function callbackPage(message: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>MCP authorization</title>
<body style="margin:0;background:#131516;color:#f1f1ed;font:16px/1.5 sans-serif;display:grid;min-height:100vh;place-items:center">
<p style="max-width:36rem;padding:24px">${message}</p></body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // The page has one inline style and nothing else; nothing may load or run.
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}
