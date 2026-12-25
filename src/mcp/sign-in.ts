import {
  auth,
  computeScopeUnion,
  extractWWWAuthenticateParams,
  IssuerMismatchError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { Db } from "../core/db.js";
import { InteractiveOAuthProvider, registeredBefore } from "./auth.js";
import { beginEnterpriseSignIn, finishEnterpriseSignIn } from "./enterprise.js";
import { mcpFetch } from "./fetch.js";
import { McpConfigError } from "./protocol.js";
import { safeMcpMessage } from "./sdk.js";
import { current, persist, readTokens } from "./sign-in-state.js";
import {
  loadMcpRuntime,
  readPersistedAuth,
  recordMcpStatus,
  serverForState,
  writePersistedAuth,
  type RuntimeMcpServer,
} from "./store.js";

/** The sign-in an operator does in the browser, from the button to the callback. */

const REGISTRATION_TRUSTED_MS = 10 * 60_000;

export async function beginOauth(
  db: Db,
  id: string,
  redirectUri: string,
  signal: AbortSignal,
): Promise<{ url: string }> {
  const server = loadMcpRuntime(db, id);
  if (server?.authType !== "oauth" && server?.authType !== "enterprise")
    throw new McpConfigError("server does not use OAuth");
  const fetchFn = within(server, signal);
  try {
    if (server.authType === "enterprise")
      return { url: (await beginEnterpriseSignIn(db, server, redirectUri, fetchFn)).href };
    const challenge = await challengeOf(server, fetchFn);
    // A service that no longer knows this client says so to the browser, not here. So after a sign-in
    // that did not finish, the next one registers again, unless that was only just done.
    const { oauthState, client } = readPersistedAuth(db, id);
    const registerAgain = Boolean(oauthState) && registeredBefore(client, Date.now() - REGISTRATION_TRUSTED_MS);
    // Found again for every sign-in: the server may have moved to another service.
    persist(db, server, { discovery: null });
    let url: URL | undefined;
    const onRedirect = (address: URL) => {
      url = address;
    };
    const provider = new InteractiveOAuthProvider(db, server, redirectUri, { onRedirect, registerAgain });
    const scope = scopeToAsk(db, server, challenge.scope);
    await auth(provider, {
      serverUrl: server.url,
      // A new sign-in, although a token may still work: the account or its permissions are to change.
      forceReauthorization: true,
      fetchFn,
      ...(scope ? { scope } : {}),
      ...(challenge.resourceMetadataUrl ? { resourceMetadataUrl: challenge.resourceMetadataUrl } : {}),
    });
    if (!url) throw new McpConfigError("server did not require authorization");
    return { url: url.href };
  } catch (error) {
    throw error instanceof McpConfigError ? error : new McpConfigError(safeMcpMessage(error));
  }
}

const within = (server: RuntimeMcpServer, signal: AbortSignal) => {
  const send = mcpFetch(server);
  return (url: string | URL, init?: RequestInit) =>
    send(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
};

/** What the server says about signing in when it is asked without a token. A server that lets the request pass says nothing. */
async function challengeOf(server: RuntimeMcpServer, fetchFn: ReturnType<typeof within>) {
  const response = await fetchFn(server.url, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  await response.body?.cancel().catch(() => undefined);
  return response.status === 401 ? extractWWWAuthenticateParams(response) : {};
}

/** After a refused call: what was granted and what it lacked. Otherwise the operator's own list, then the server's. */
function scopeToAsk(db: Db, server: RuntimeMcpServer, challenged: string | undefined): string | undefined {
  const { wantedScope } = readPersistedAuth(db, server.id);
  if (wantedScope)
    return computeScopeUnion(server.scopes || undefined, readTokens(db, server.id)?.scope ?? undefined, wantedScope);
  return server.scopes || challenged;
}

/** A call was refused for its scope: the next sign-in asks for that one too. */
export function rememberRefusedScope(db: Db, server: RuntimeMcpServer, required: string): void {
  const { wantedScope } = readPersistedAuth(db, server.id);
  const wanted = computeScopeUnion(wantedScope, required || undefined);
  if (wanted) persist(db, server, { wantedScope: wanted.slice(0, 2000) });
}

export async function finishOauth(db: Db, query: URLSearchParams): Promise<string> {
  const id = serverForState(db, query.get("state") ?? "");
  if (!id) throw new McpConfigError("authorization session expired");
  const server = loadMcpRuntime(db, id);
  if (!server) throw new McpConfigError("MCP server was not found");
  const { oauthState, redirectUri } = readPersistedAuth(db, id);
  await redeem(db, server, redirectUri ?? "", query);
  if (!current(db, server)) throw new McpConfigError("the server's settings changed during the sign-in; sign in again");
  // Used up: opening the callback again must not replace this sign-in with another account's.
  if (readPersistedAuth(db, id).oauthState === oauthState)
    writePersistedAuth(db, id, { oauthState: "", wantedScope: "" });
  recordMcpStatus(db, id, null, server.discovered);
  return server.name;
}

async function redeem(db: Db, server: RuntimeMcpServer, redirectUri: string, query: URLSearchParams): Promise<void> {
  try {
    if (server.authType === "enterprise") return await finishEnterpriseSignIn(db, server, query, mcpFetch(server));
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      fetch: mcpFetch(server),
      redirectPolicy: "same-origin",
      authProvider: new InteractiveOAuthProvider(db, server, redirectUri, { finishing: true }),
    });
    await transport.finishAuth(query);
  } catch (error) {
    if (error instanceof IssuerMismatchError) throw new McpConfigError("authorization response was rejected");
    throw error;
  }
}
