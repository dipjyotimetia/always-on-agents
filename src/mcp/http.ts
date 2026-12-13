import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { checkRateLimit } from "../http/ratelimit.js";
import { McpProtocolError, safeMcpMessage } from "./client.js";
import { McpConfigError } from "./protocol.js";
import {
  beginOauth,
  finishOauth,
  submitElicitation,
  testMcpServer,
} from "./bridge.js";
import { deleteMcpServer, saveMcpServer, type SaveMcpServerInput } from "./store.js";

type JsonReader = () => Promise<Record<string, unknown>>;

function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export async function handleMcpHttp(opts: {
  deps: { db: Db; config: Config; onEvent?: () => void };
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  readJson: JsonReader;
}): Promise<boolean> {
  const { deps, req, res, url } = opts;
  const path = url.pathname;
  const isCallback = req.method === "GET" && path === "/mcp/oauth/callback";
  const isApi = path.startsWith("/api/mcp/");
  if (!isCallback && !isApi) return false;

  const client = String(req.socket.remoteAddress ?? "unknown");
  const limit = checkRateLimit(deps.db, `mcp:${client}`, deps.config.rateLimitPerMinute);
  if (!limit.allowed) {
    json(res, 429, { error: "rate limit exceeded" });
    return true;
  }

  try {
    if (isCallback) {
      const name = await finishOauth(deps.db, url.searchParams, AbortSignal.timeout(20_000));
      html(res, 200, callbackPage(`Connected ${escapeHtml(name)}. Return to the dashboard.`));
      return true;
    }

    const secret = String(req.headers["x-approval-secret"] ?? "");
    if (!secretsEqual(secret, deps.config.approvalSecret)) {
      json(res, 401, { error: "operator authentication required" });
      return true;
    }

    if (req.method === "POST" && path === "/api/mcp/servers") {
      const body = await opts.readJson();
      const server = saveMcpServer(deps.db, body as SaveMcpServerInput);
      json(res, 200, { ok: true, server });
      return true;
    }
    if (req.method === "POST" && path === "/api/mcp/servers/delete") {
      const body = await opts.readJson();
      deleteMcpServer(deps.db, String(body.id ?? ""));
      json(res, 200, { ok: true });
      return true;
    }
    if (req.method === "POST" && path === "/api/mcp/servers/test") {
      const body = await opts.readJson();
      const discovered = await testMcpServer(deps.db, String(body.id ?? ""), AbortSignal.timeout(20_000));
      json(res, 200, { ok: true, discovered });
      return true;
    }
    if (req.method === "POST" && path === "/api/mcp/oauth/start") {
      const body = await opts.readJson();
      const redirectUri = `${url.origin}/mcp/oauth/callback`;
      const started = await beginOauth(deps.db, String(body.id ?? ""), redirectUri, AbortSignal.timeout(20_000));
      json(res, 200, { ok: true, url: started.url, redirectUri });
      return true;
    }
    if (req.method === "POST" && path === "/api/mcp/elicitations") {
      const body = await opts.readJson();
      const result = await submitElicitation(
        deps.db,
        String(body.id ?? ""),
        body.answers,
        AbortSignal.timeout(20_000),
      );
      deps.onEvent?.();
      json(res, 200, { ok: true, pending: result.pending });
      return true;
    }
    json(res, 404, { error: "not found" });
  } catch (error) {
    if (isCallback) {
      const message = error instanceof McpConfigError || error instanceof McpProtocolError
        ? safeMcpMessage(error)
        : "Authorization could not be completed.";
      html(res, 400, callbackPage(escapeHtml(message)));
      return true;
    }
    if (error instanceof McpConfigError) json(res, 400, { error: error.message });
    else if (error instanceof McpProtocolError) json(res, 502, { error: error.message });
    else if (error instanceof SyntaxError) json(res, 400, { error: error.message });
    else if (error instanceof Error && error.message === "body too large") json(res, 413, { error: error.message });
    else json(res, 500, { error: "internal server error" });
  }
  return true;
}

function callbackPage(message: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>MCP authorization</title>
<body style="margin:0;background:#131516;color:#f1f1ed;font:16px/1.5 sans-serif;display:grid;min-height:100vh;place-items:center">
<p style="max-width:36rem;padding:24px">${message}</p></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}
