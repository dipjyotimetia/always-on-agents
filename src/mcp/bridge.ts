import { z } from "zod";
import type { ToolCall, ToolDef, ToolInputSchema, ToolResult } from "../agent/types.js";
import type { Db } from "../core/db.js";
import { enqueueOutbox } from "../outbox/store.js";
import { createDeferredCall } from "../permissions/defer.js";
import { UntrustedError, asError } from "../util/errors.js";
import { expectShape, isRecord, recordOrEmpty, stringField, type JsonObject } from "../util/json.js";
import {
  MCP_PROTOCOL_VERSION,
  McpConfigError,
  localToolName,
  parseLocalToolName,
  stripHeaderAnnotations,
} from "./protocol.js";
import type { Client } from "./sdk.js";
import {
  CONNECT_FIRST,
  UnauthorizedError,
  createMcpClient,
  finishInteractiveAuth,
  safeMcpMessage,
  transportFor,
} from "./sdk.js";
import {
  buildInputResponses,
  claimElicitation,
  closeElicitation,
  createElicitation,
  finishElicitation,
  listEnabledRuntime,
  loadMcpRuntime,
  loadMcpRuntimeByName,
  recordMcpStatus,
  restoreElicitation,
  type DiscoveredServer,
  type RuntimeMcpServer,
} from "./store.js";

/**
 * A call as it is stored while it waits for approval. It is read back from the
 * database when the operator approves, so it is parsed again rather than trusted.
 */
const preparedCallSchema = z.object({
  method: z.enum(["tools/call", "resources/read", "prompts/get"]),
  params: z.record(z.string(), z.unknown()),
  label: z.string(),
  readOnly: z.boolean(),
  tool: z
    .object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.unknown().optional(),
    })
    .optional(),
});

type PreparedCall = z.infer<typeof preparedCallSchema>;

const promptArgumentsSchema = z.record(z.string(), z.string());

/** What the operator's answer to an elicitation becomes on the wire. */
const elicitationResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

/** What the operator's answer to a sampling request becomes on the wire. */
const samplingResultSchema = z.object({
  role: z.literal("assistant"),
  content: z.object({ type: z.literal("text"), text: z.string() }),
  model: z.string(),
  stopReason: z.literal("endTurn"),
});

/** The session a call runs for, and what the runtime knows about how far to trust it. */
export type McpCallOrigin = {
  inboxId: string;
  sessionKey: string;
  /** True once the session has read untrusted content. */
  tainted?: boolean;
  /** The operator has an "ask first" rule for this tool, whatever the server's approval mode. */
  askFirst?: boolean;
  /** True in a subagent, which may not ask the operator for approval. */
  subagent?: boolean;
};

type Waiter = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

/** How long a run waits at its start for one server to list its tools. */
const LIST_TIMEOUT_MS = 20_000;

const waiters = new Map<string, Waiter>();

export function clearMcpCache(): void {
  for (const waiter of waiters.values()) waiter.reject(new Error("MCP client cache was cleared"));
  waiters.clear();
}

export async function mcpToolDefinitions(db: Db, signal: AbortSignal): Promise<ToolDef[]> {
  const lists = await Promise.all(
    listEnabledRuntime(db).map(async (server) => {
      try {
        return await definitionsFor(db, server, AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]));
      } catch (error) {
        if (signal.aborted) throw error;
        recordMcpStatus(db, server.id, safeMcpMessage(error), null);
        return [];
      }
    }),
  );
  return lists.flat();
}

/**
 * Run a tool of a dashboard-configured server, or defer it for approval. The
 * result is text from a remote server: callers must treat it as untrusted. Throws
 * UntrustedError when the server failed, because its message may be the server's.
 */
export async function executeMcpTool(
  opts: McpCallOrigin & {
    db: Db;
    call: ToolCall;
    signal: AbortSignal;
    guard: <T>(work: () => T) => T;
  },
): Promise<ToolResult | null> {
  const parsed = parseLocalToolName(opts.call.name);
  if (!parsed) return null;
  try {
    const server = loadMcpRuntimeByName(opts.db, parsed.serverName);
    if (!server?.enabled) return fail(opts.call.id, "MCP server is disabled");
    const prepared = await prepare(
      opts.db,
      server,
      opts.call.name,
      parsed.remoteName,
      opts.call.arguments,
      opts.signal,
    );
    if (opts.askFirst === true || needsApproval(server, prepared.readOnly, opts.tainted === true)) {
      if (opts.subagent) {
        return fail(
          opts.call.id,
          "needs operator approval. Do not retry; include this request in your report so the parent agent can ask for approval.",
        );
      }
      const deferred = opts.guard(() => deferCall(opts.db, server, prepared, opts.inboxId, opts.sessionKey));
      return {
        toolCallId: opts.call.id,
        ok: true,
        content: `deferred:${deferred.id}`,
        deferred: true,
        deferredId: deferred.id,
      };
    }
    const result = await invoke(opts.db, server, prepared, opts.signal, opts.inboxId, opts.sessionKey);
    return ok(opts.call.id, result);
  } catch (error) {
    if (opts.signal.aborted) throw error;
    if (error instanceof McpConfigError) return fail(opts.call.id, error.message);
    throw new UntrustedError(safeMcpMessage(error));
  }
}

export async function executeApprovedMcp(opts: {
  db: Db;
  args: JsonObject;
  inboxId: string;
  sessionKey: string;
  signal: AbortSignal;
}): Promise<{ status: "ok"; result: string; untrusted: true }> {
  const serverId = stringField(opts.args, "serverId") ?? "";
  const { prepared: stored } = opts.args;
  const prepared = preparedCallSchema.safeParse(stored);
  if (!serverId || !prepared.success) throw new McpConfigError("stored MCP call is invalid");
  const server = loadMcpRuntime(opts.db, serverId);
  if (!server?.enabled) throw new McpConfigError("MCP server is disabled");
  const text = await invoke(opts.db, server, prepared.data, opts.signal, opts.inboxId, opts.sessionKey).catch(
    (error: unknown) => {
      if (opts.signal.aborted || error instanceof McpConfigError) throw error;
      throw new UntrustedError(safeMcpMessage(error));
    },
  );
  // The text comes from the remote server, so the session that reads it becomes tainted.
  return { status: "ok", result: text.slice(0, 4000), untrusted: true };
}

export async function testMcpServer(db: Db, id: string, signal: AbortSignal): Promise<DiscoveredServer> {
  const server = loadMcpRuntime(db, id);
  if (!server) throw new McpConfigError("MCP server was not found");
  try {
    return await usingClient(db, server, signal, async (client) => {
      const discovered = describe(client);
      if (server.features.tools) discovered.toolCount = (await client.listTools(undefined, { signal })).tools.length;
      recordMcpStatus(db, id, null, discovered);
      return discovered;
    });
  } catch (error) {
    if (signal.aborted) throw error;
    const message = safeMcpMessage(error);
    recordMcpStatus(db, id, message, null);
    throw new Error(message);
  }
}

export async function beginOauth(
  db: Db,
  id: string,
  redirectUri: string,
  signal: AbortSignal,
): Promise<{ url: string }> {
  const server = loadMcpRuntime(db, id);
  if (server?.authType !== "oauth") throw new McpConfigError("server does not use OAuth");
  if (!server.clientId) throw new McpConfigError("client id is required");
  let authorizationUrl: URL | undefined;
  const client = createMcpClient(server);
  const transport = transportFor(db, server, redirectUri, (url) => {
    authorizationUrl = url;
  });
  try {
    await client.connect(transport, { signal });
    throw new McpConfigError("server did not require authorization");
  } catch (error) {
    if (authorizationUrl && error instanceof UnauthorizedError) return { url: authorizationUrl.href };
    throw error instanceof McpConfigError ? error : new McpConfigError(safeMcpMessage(error));
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function finishOauth(db: Db, query: URLSearchParams): Promise<string> {
  const state = query.get("state") ?? "";
  const row = state
    ? db.query<{ server_id: string }, [string]>("SELECT server_id FROM mcp_auth_state WHERE oauth_state = ?").get(state)
    : null;
  if (!row) throw new McpConfigError("authorization session expired");
  const server = loadMcpRuntime(db, row.server_id);
  if (!server) throw new McpConfigError("MCP server was not found");
  await finishInteractiveAuth(db, server, "", query);
  recordMcpStatus(db, server.id, null, server.discovered);
  return server.name;
}

export function submitElicitation(db: Db, id: string, answers: unknown): { pending: boolean } {
  const claimed = claimElicitation(db, id);
  if (!claimed) throw new McpConfigError("elicitation is no longer pending");
  const waiter = waiters.get(id);
  if (!waiter) {
    closeElicitation(db, id, "the agent run is no longer waiting");
    throw new McpConfigError("the agent run is no longer waiting");
  }
  try {
    const responses = buildInputResponses(claimed.manual, answers);
    const first = Object.values(responses)[0];
    finishElicitation(db, id, first);
    waiters.delete(id);
    waiter.resolve(first);
    return { pending: false };
  } catch (error) {
    restoreElicitation(db, id, safeMcpMessage(error));
    throw error;
  }
}

async function definitionsFor(db: Db, server: RuntimeMcpServer, signal: AbortSignal): Promise<ToolDef[]> {
  if (needsSignIn(server)) return [];
  return usingClient(db, server, signal, async (client) => {
    const defs: ToolDef[] = [];
    const names = new Set<string>();
    recordMcpStatus(db, server.id, null, describe(client));
    if (server.features.tools) {
      for (const tool of (await client.listTools(undefined, { signal })).tools) {
        if (tool.name === "aoa_read_resource" || tool.name === "aoa_get_prompt" || defs.length >= 64) continue;
        if (!/^[A-Za-z0-9_./-]{1,128}$/.test(tool.name)) continue;
        const name = localToolName(server.name, tool.name);
        // Providers refuse a list that names a tool twice.
        if (names.has(name)) continue;
        names.add(name);
        defs.push({
          name,
          description:
            `[MCP ${server.name}] ${tool.annotations?.readOnlyHint ? "Read-only. " : ""}${tool.description ?? tool.name}`.slice(
              0,
              2000,
            ),
          inputSchema: toolSchema(stripHeaderAnnotations(tool.inputSchema)),
        });
      }
    }
    if (server.features.resources) {
      const listed = await client.listResources(undefined, { signal }).catch(() => ({ resources: [] }));
      const known = listed.resources
        .slice(0, 20)
        .map((item: { uri: string }) => item.uri)
        .join(", ");
      defs.push({
        name: localToolName(server.name, "aoa_read_resource"),
        description:
          `[MCP ${server.name}] Read a resource. ${known ? `Known: ${known}` : "No names were advertised."}`.slice(
            0,
            2000,
          ),
        inputSchema: {
          type: "object",
          properties: { uri: { type: "string", description: "Resource URI" } },
          required: ["uri"],
          additionalProperties: false,
        },
      });
    }
    if (server.features.prompts) {
      const listed = await client.listPrompts(undefined, { signal }).catch(() => ({ prompts: [] }));
      const known = listed.prompts
        .slice(0, 20)
        .map((item: { name: string }) => item.name)
        .join(", ");
      defs.push({
        name: localToolName(server.name, "aoa_get_prompt"),
        description:
          `[MCP ${server.name}] Fetch a prompt template. ${known ? `Known: ${known}` : "No names were advertised."}`.slice(
            0,
            2000,
          ),
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Prompt name" },
            arguments: { type: "object", additionalProperties: { type: "string" } },
          },
          required: ["name"],
          additionalProperties: false,
        },
      });
    }
    return defs;
  });
}

async function prepare(
  db: Db,
  server: RuntimeMcpServer,
  localName: string,
  remoteName: string,
  args: JsonObject,
  signal: AbortSignal,
): Promise<PreparedCall> {
  if (remoteName === "aoa_read_resource") {
    if (!server.features.resources) throw new McpConfigError("resources are disabled for this server");
    const uri = stringField(args, "uri") ?? "";
    if (!uri) throw new McpConfigError("uri is required");
    return { method: "resources/read", params: { uri }, label: uri, readOnly: true };
  }
  if (remoteName === "aoa_get_prompt") {
    if (!server.features.prompts) throw new McpConfigError("prompts are disabled for this server");
    const name = stringField(args, "name") ?? "";
    if (!name) throw new McpConfigError("name is required");
    const { arguments: promptArguments } = args;
    const promptArgs = isRecord(promptArguments)
      ? Object.fromEntries(Object.entries(promptArguments).map(([key, value]) => [key, String(value)]))
      : undefined;
    return {
      method: "prompts/get",
      params: { name, ...(promptArgs ? { arguments: promptArgs } : {}) },
      label: name,
      readOnly: true,
    };
  }
  if (!server.features.tools) throw new McpConfigError("tools are disabled for this server");
  const tool = await usingClient(db, server, signal, async (client) =>
    (await client.listTools(undefined, { signal })).tools.find(
      (item: { name: string }) => localToolName(server.name, item.name) === localName,
    ),
  );
  if (!tool) throw new McpConfigError("MCP tool is not available");
  const description = typeof tool.description === "string" ? tool.description : undefined;
  return {
    method: "tools/call",
    params: { name: tool.name, arguments: args },
    label: tool.name,
    readOnly: tool.annotations?.readOnlyHint === true,
    tool: {
      name: tool.name,
      ...(description !== undefined ? { description } : {}),
      inputSchema: tool.inputSchema,
    },
  };
}

async function invoke(
  db: Db,
  server: RuntimeMcpServer,
  prepared: PreparedCall,
  signal: AbortSignal,
  inboxId: string,
  sessionKey: string,
): Promise<string> {
  return usingClient(
    db,
    server,
    signal,
    async (client) => {
      const { uri: rawUri, name: rawName, arguments: rawArguments } = prepared.params;
      if (prepared.method === "resources/read") {
        const uri = typeof rawUri === "string" ? rawUri : "";
        const result = await client.readResource({ uri }, { signal });
        return textOf(result).slice(0, 16_000);
      }
      if (prepared.method === "prompts/get") {
        const name = typeof rawName === "string" ? rawName : "";
        const args = promptArgumentsSchema.safeParse(rawArguments);
        const result = await client.getPrompt({ name, ...(args.success ? { arguments: args.data } : {}) }, { signal });
        return textOf(result).slice(0, 16_000);
      }
      await client.listTools(undefined, { signal });
      const result = await client.callTool(
        { name: typeof rawName === "string" ? rawName : "", arguments: recordOrEmpty(rawArguments) },
        { signal },
      );
      const text = textOf(result);
      return (result.isError ? `mcp error: ${text}` : text).slice(0, 16_000);
    },
    { inboxId, sessionKey },
  );
}

/** An OAuth server the operator has not connected yet. */
function needsSignIn(server: RuntimeMcpServer): boolean {
  return server.authType === "oauth" && !server.token;
}

async function usingClient<T>(
  db: Db,
  server: RuntimeMcpServer,
  signal: AbortSignal,
  run: (client: Client) => Promise<T>,
  session: { inboxId: string; sessionKey: string } = { inboxId: "default", sessionKey: "mcp" },
): Promise<T> {
  if (needsSignIn(server)) throw new McpConfigError(CONNECT_FIRST);
  const client = createMcpClient(server);
  const closed = new AbortController();
  installHandlers(client, db, server, AbortSignal.any([signal, closed.signal]), session);
  const transport = transportFor(db, server);
  try {
    await client.connect(transport, { signal });
    return await run(client);
  } finally {
    // A question the call no longer waits for, such as the second of two when the first failed.
    closed.abort(new Error("the MCP call ended"));
    await client.close().catch(() => undefined);
  }
}

function installHandlers(
  client: Client,
  db: Db,
  server: RuntimeMcpServer,
  signal: AbortSignal,
  session: { inboxId: string; sessionKey: string },
): void {
  if (server.capabilities.roots) {
    client.setRequestHandler("roots/list", () => ({
      roots: server.roots.map((root) => (root.name ? { uri: root.uri, name: root.name } : { uri: root.uri })),
    }));
  }
  if (server.capabilities.elicitationForm || server.capabilities.elicitationUrl) {
    client.setRequestHandler("elicitation/create", async (request: unknown) => {
      const value = await waitForOperator(db, server, signal, session, "elicitation/create", paramsOf(request));
      return expectShape(elicitationResultSchema, value, "elicitation answer");
    });
  }
  if (server.capabilities.sampling) {
    client.setRequestHandler("sampling/createMessage", async (request: unknown) => {
      const value = await waitForOperator(db, server, signal, session, "sampling/createMessage", paramsOf(request));
      return expectShape(samplingResultSchema, value, "sampling answer");
    });
  }
}

function waitForOperator(
  db: Db,
  server: RuntimeMcpServer,
  signal: AbortSignal,
  session: { inboxId: string; sessionKey: string },
  method: string,
  params: JsonObject,
): Promise<unknown> {
  const id = createElicitation(db, {
    serverId: server.id,
    inboxId: session.inboxId,
    sessionKey: session.sessionKey,
    method,
    params,
    manual: { ask: { method, params } },
    auto: {},
  });
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown, value?: unknown) => {
      waiters.delete(id);
      signal.removeEventListener("abort", onAbort);
      if (error) {
        closeElicitation(db, id, "the agent run is no longer waiting");
        reject(asError(error));
      } else resolve(value);
    };
    const onAbort = () => finish(signal.reason ?? new Error("MCP request was cancelled"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    waiters.set(id, {
      resolve: (value) => finish(undefined, value),
      reject: (error) => finish(error),
    });
  });
}

function describe(client: Client): DiscoveredServer {
  const discovered = client.getDiscoverResult();
  const info = client.getServerVersion();
  const capabilities = client.getServerCapabilities();
  const instructions = client.getInstructions();
  return {
    protocolVersion: client.getNegotiatedProtocolVersion() ?? MCP_PROTOCOL_VERSION,
    supportedVersions: discovered?.supportedVersions ?? [],
    ...(info ? { server: { name: info.name, version: info.version } } : {}),
    capabilities: capabilities ? Object.keys(capabilities).filter((key) => key !== "experimental") : [],
    ...(typeof instructions === "string" ? { instructions: instructions.slice(0, 500) } : {}),
  };
}

function deferCall(db: Db, server: RuntimeMcpServer, prepared: PreparedCall, inboxId: string, sessionKey: string) {
  const row = createDeferredCall(db, {
    inboxId,
    sessionKey,
    toolName: "mcp_tool",
    args: { serverId: server.id, prepared },
  });
  enqueueOutbox(db, {
    inboxId,
    channel: "approval",
    body: `Approval required for MCP ${server.name} ${prepared.label} (${row.id})`,
    meta: { deferredId: row.id, toolName: "mcp_tool", sessionKey },
    idempotencyKey: `approval:${row.id}`,
  });
  return row;
}

/**
 * "writes" trusts the server's read-only hint only while the session is clean:
 * once it has read untrusted content, even a read can carry data out in its
 * arguments, so it waits for the operator like web_fetch does.
 */
function needsApproval(server: RuntimeMcpServer, readOnly: boolean, tainted: boolean): boolean {
  if (server.approval === "never") return false;
  if (server.approval === "always") return true;
  return !readOnly || tainted;
}

function toolSchema(schema: unknown): ToolInputSchema {
  const { properties, required, additionalProperties, $defs, definitions } = recordOrEmpty(schema);
  return {
    type: "object",
    properties: isRecord(properties) ? properties : {},
    ...(Array.isArray(required)
      ? { required: required.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(typeof additionalProperties === "boolean" ? { additionalProperties } : {}),
    // What a $ref in the properties points to.
    ...(isRecord($defs) ? { $defs } : {}),
    ...(isRecord(definitions) ? { definitions } : {}),
  };
}

/** The params of a server-to-client request, whichever way the SDK hands it over. */
function paramsOf(request: unknown): JsonObject {
  const record = recordOrEmpty(request);
  const { params } = record;
  return isRecord(params) ? params : record;
}

function textOf(result: unknown): string {
  if (!isRecord(result)) return JSON.stringify(result);
  const { content, structuredContent, messages } = result;
  const parts: string[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    const text = stringField(recordOrEmpty(block), "text");
    if (text !== undefined) parts.push(text);
  }
  if (Array.isArray(messages)) parts.push(JSON.stringify(messages));
  if (structuredContent !== undefined) parts.push(JSON.stringify(structuredContent));
  const text = parts.join("\n").trim();
  return text || JSON.stringify(result);
}

function ok(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: true, content };
}

function fail(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: false, content };
}
