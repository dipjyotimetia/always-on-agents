import {
  AuthorizationServerMismatchError,
  Client,
  InsufficientScopeError,
  IssuerMismatchError,
  RegistrationRejectedError,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  UnsupportedProtocolVersionError,
  type ClientCapabilities,
} from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { SKILLS_EXTENSION_ID, SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import type { Db } from "../core/db.js";
import { authProvider } from "./auth.js";
import { mcpFetch } from "./fetch.js";
import {
  CLIENT_NAME,
  CLIENT_VERSION,
  ENTERPRISE_AUTHORIZATION,
  McpConfigError,
  OAUTH_CLIENT_CREDENTIALS,
} from "./protocol.js";
import { quiet, uncheckedOutput } from "./sdk-options.js";
import type { RuntimeMcpServer } from "./store.js";

/** The MCP client for a server added in the control UI, and the ways to reach it. */

export type { Client };

function advertisedCapabilities({
  capabilities,
  authType,
  features,
}: Pick<RuntimeMcpServer, "capabilities" | "authType" | "features">): ClientCapabilities {
  const advertised: ClientCapabilities = {};
  if (capabilities.elicitationForm || capabilities.elicitationUrl) {
    advertised.elicitation = {
      ...(capabilities.elicitationForm ? { form: {} } : {}),
      ...(capabilities.elicitationUrl ? { url: {} } : {}),
    };
  }
  if (capabilities.roots) advertised.roots = {};
  if (capabilities.sampling) {
    advertised.sampling = capabilities.samplingTools ? { tools: {} } : {};
  }
  const extensions: Record<string, Record<string, never>> = {};
  if (authType === "client_credentials" || authType === "private_key_jwt") extensions[OAUTH_CLIENT_CREDENTIALS] = {};
  if (authType === "enterprise") extensions[ENTERPRISE_AUTHORIZATION] = {};
  if (features.skills) extensions[SKILLS_EXTENSION_ID] = {};
  if (Object.keys(extensions).length > 0) advertised.extensions = extensions;
  return advertised;
}

/** One open connection. `tasks` calls tools, because a server may answer with a task instead of a result. */
export type McpConnection = {
  client: Client;
  tasks: TasksClientExtension;
  skills: SkillsClient;
  close(): Promise<void>;
};

/** What an older server answers when it does not know the Streamable HTTP transport. */
const NOT_STREAMABLE: readonly (number | undefined)[] = [400, 404, 405];

/**
 * Connects with the newest protocol the server knows: 2026-07-28, an older revision through
 * `initialize`, or the HTTP+SSE transport of 2024-11-05. `prepare` installs the handlers
 * and runs once for each client that is tried.
 */
export async function connectMcp(
  db: Db,
  server: RuntimeMcpServer,
  signal: AbortSignal,
  prepare: (client: Client) => void,
): Promise<McpConnection> {
  const url = new URL(server.url);
  const provider = authProvider(db, server);
  const shared = {
    fetch: mcpFetch(server),
    redirectPolicy: "same-origin" as const,
    ...(provider ? { authProvider: provider } : {}),
    ...(server.authType === "header"
      ? { requestInit: { headers: { [server.headerName]: server.secretsMaterial.token } } }
      : {}),
  };
  const streamable = new StreamableHTTPClientTransport(url, {
    ...shared,
    // The operator has to agree to more access; the other auth types ask for a wider token themselves.
    ...(server.authType === "oauth" ? { onInsufficientScope: "throw" as const } : {}),
  });
  const connection = newConnection(server, streamable);
  prepare(connection.client);
  try {
    await connection.client.connect(streamable, { signal });
    return connection;
  } catch (error) {
    await connection.close();
    if (signal.aborted || !(error instanceof SdkHttpError) || !NOT_STREAMABLE.includes(error.status)) throw error;
    const sse = new SSEClientTransport(url, shared);
    const older = newConnection(server);
    prepare(older.client);
    try {
      await older.client.connect(sse, { signal });
      return older;
    } catch {
      await older.close();
      // What the current transport said is the better clue.
      throw error;
    }
  }
}

function newConnection(server: RuntimeMcpServer, transport?: StreamableHTTPClientTransport): McpConnection {
  const tasks = new TasksClientExtension();
  const client = new Client(
    { name: CLIENT_NAME, version: CLIENT_VERSION },
    {
      capabilities: advertisedCapabilities(server),
      versionNegotiation: { mode: "auto" },
      extensions: [tasks],
      logger: quiet,
      jsonSchemaValidator: uncheckedOutput,
    },
  );
  return {
    client,
    tasks,
    skills: new SkillsClient(client, { skipInvalid: true }),
    async close() {
      // Older revisions keep a session on the server until it is ended.
      if (transport?.sessionId) await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    },
  };
}

/** The scope a refused call asked for, when it was refused for its scope. */
export function refusedScope(error: unknown): { required: string } | null {
  return error instanceof InsufficientScopeError ? { required: error.requiredScope ?? "" } : null;
}

export function safeMcpMessage(error: unknown): string {
  if (error instanceof McpConfigError) return error.message;
  if (error instanceof AuthorizationServerMismatchError) {
    return "pinned issuer is not an authorization server for this MCP resource";
  }
  if (error instanceof IssuerMismatchError) return "authorization response was rejected";
  if (error instanceof RegistrationRejectedError)
    return "the sign-in service refused to register this app: register it there and enter its client ID";
  if (error instanceof InsufficientScopeError) return "the sign-in does not cover this call";
  if (error instanceof UnauthorizedError) return "MCP server rejected the credentials";
  if (error instanceof UnsupportedProtocolVersionError) {
    const supported = error.supported?.slice(0, 8).join(", ");
    return supported ? `${error.message}. Supported: ${supported}` : error.message;
  }
  if (error instanceof Error) return error.message.slice(0, 300);
  return "MCP request failed";
}
