import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ToolResult } from "../../src/agent/types.js";
import type { Db } from "../../src/core/db.js";
import { executeMcpTool } from "../../src/mcp/bridge.js";
import { parseJsonObject, recordOrEmpty, stringField, type JsonObject } from "../../src/util/json.js";

/** Stand-ins for MCP servers and the sign-in services in front of them. */

export type Exchange = { req: IncomingMessage; res: ServerResponse; url: URL; raw: string };

/** Servers of one test, closed together. */
export class Listeners {
  readonly #closers: Array<() => Promise<void>> = [];

  async listen(handler: (exchange: Exchange) => Promise<void> | void): Promise<string> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        Promise.resolve(handler({ req, res, url, raw })).catch((error: unknown) => {
          if (!res.headersSent) res.writeHead(500);
          res.end(error instanceof Error ? error.message : "error");
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    this.#closers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    await Promise.all(this.#closers.splice(0).map((close) => close()));
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export type Rpc = { id: unknown; method: string; params: JsonObject; headers: IncomingMessage["headers"] };

export function rpcOf({ req, raw }: Exchange): Rpc {
  const body = parseJsonObject(raw);
  const { id, params } = body;
  return { id, method: stringField(body, "method") ?? "", params: recordOrEmpty(params), headers: req.headers };
}

const cacheable = { resultType: "complete", ttlMs: 0, cacheScope: "private" };

/** A tool that changes nothing, so that no approval stands in the way of a test. */
export const readTool = (name: string, extra: JsonObject = {}) => ({
  name,
  description: name,
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {} },
  ...extra,
});

/** Answers one JSON-RPC request as a 2026-07-28 server. `answers` holds each method's result, or a function that makes it;
 * a `rpcError` in it is sent as a JSON-RPC error. */
export function answerModern(
  exchange: Exchange,
  capabilities: JsonObject,
  answers: Record<string, JsonObject | ((rpc: Rpc) => JsonObject)>,
): void {
  const rpc = rpcOf(exchange);
  if (rpc.method === "server/discover") {
    return sendJson(exchange.res, 200, {
      jsonrpc: "2.0",
      id: rpc.id,
      result: {
        ...cacheable,
        supportedVersions: ["2026-07-28"],
        capabilities,
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "Fake", version: "1.0.0" } },
      },
    });
  }
  const answer = answers[rpc.method];
  if (!answer) {
    return sendJson(exchange.res, 404, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "no method" } });
  }
  const result = typeof answer === "function" ? answer(rpc) : answer;
  const { rpcError: error } = result;
  sendJson(
    exchange.res,
    error ? 400 : 200,
    error ? { jsonrpc: "2.0", id: rpc.id, error } : { jsonrpc: "2.0", id: rpc.id, result: { ...cacheable, ...result } },
  );
}

export async function callMcp(db: Db, name: string, args: JsonObject = {}, sessionKey = "s"): Promise<ToolResult> {
  const result = await executeMcpTool({
    db,
    call: { id: "call", name, arguments: args },
    inboxId: "default",
    sessionKey,
    signal: AbortSignal.timeout(10_000),
    guard: (work) => work(),
  });
  if (!result) throw new Error("not an MCP tool");
  return result;
}
