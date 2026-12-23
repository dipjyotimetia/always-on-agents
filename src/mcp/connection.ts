import type { Db } from "../core/db.js";
import { CONNECT_FIRST } from "./auth.js";
import { installHandlers, type McpSession } from "./operator-requests.js";
import { MCP_PROTOCOL_VERSION, McpConfigError } from "./protocol.js";
import { connectMcp, refusedScope, type McpConnection } from "./sdk.js";
import { rememberRefusedScope } from "./sign-in.js";
import type { RuntimeMcpServer } from "./store.js";

/** What one connection may use: the request options carry the run's signal and time limits. */
export type OpenServer = McpConnection & {
  server: RuntimeMcpServer;
  signal: AbortSignal;
  options: ReturnType<typeof requestOptions>;
};

/** Without news for this long, a request is given up. */
const REQUEST_TIMEOUT_MS = 120_000;
/** With progress reports, a request may take this long. */
const LONGEST_REQUEST_MS = 30 * 60_000;

const requestOptions = (signal: AbortSignal) => ({
  signal,
  timeout: REQUEST_TIMEOUT_MS,
  maxTotalTimeout: LONGEST_REQUEST_MS,
  resetTimeoutOnProgress: true,
  // Asking for progress is what makes a server report it, and each report extends the wait.
  onprogress: () => undefined,
});

/** A server that needs a sign-in the operator has not done yet. */
export function needsSignIn(server: RuntimeMcpServer): boolean {
  return (server.authType === "oauth" || server.authType === "enterprise") && !server.hasToken;
}

export async function usingServer<T>(
  db: Db,
  server: RuntimeMcpServer,
  signal: AbortSignal,
  run: (open: OpenServer) => Promise<T>,
  session: McpSession = { inboxId: "default", sessionKey: "mcp" },
): Promise<T> {
  if (needsSignIn(server)) throw new McpConfigError(CONNECT_FIRST);
  const closed = new AbortController();
  const asked = { db, server, session, signal: AbortSignal.any([signal, closed.signal]) };
  let connection: McpConnection | undefined;
  try {
    connection = await connectMcp(db, server, signal, (client) => installHandlers(client, asked));
    await setLogLevel(connection, server, signal);
    return await run({ ...connection, server, signal, options: requestOptions(signal) });
  } catch (error) {
    const scope = server.authType === "oauth" ? refusedScope(error) : null;
    if (!scope) throw error;
    rememberRefusedScope(db, server, scope.required);
    throw new McpConfigError(
      `${server.name} needs more permission than its sign-in gave. The operator can sign in again in the control UI, which asks for it`,
    );
  } finally {
    // A question the call no longer waits for, such as the second of two when the first failed.
    closed.abort(new Error("the MCP call ended"));
    await connection?.close();
  }
}

/** Before 2026-07-28 a client sets the level once; since then each request names it (see `requestMeta`). */
async function setLogLevel({ client }: McpConnection, server: RuntimeMcpServer, signal: AbortSignal): Promise<void> {
  if (!server.logLevel || isCurrent(client) || !client.getServerCapabilities()?.logging) return;
  await client.setLoggingLevel(server.logLevel, { signal }).catch(() => undefined);
}

/** Dates sort as text, and every later revision keeps the per-request form. */
const isCurrent = (client: McpConnection["client"]) =>
  (client.getNegotiatedProtocolVersion() ?? "") >= MCP_PROTOCOL_VERSION;

export function requestMeta({ client, server }: OpenServer): { _meta?: Record<string, unknown> } {
  return server.logLevel && isCurrent(client) ? { _meta: { "io.modelcontextprotocol/logLevel": server.logLevel } } : {};
}
