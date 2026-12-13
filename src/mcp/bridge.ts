// biome-ignore-all lint/nursery/noUnsafeTypeAssertion: JSON-RPC and sqlite rows cross a typed boundary
// biome-ignore-all lint/complexity/useLiteralKeys: index signatures cannot use dot access
import type { ToolCall, ToolDef, ToolInputSchema, ToolResult } from "../agent/types.js";
import type { Db } from "../core/db.js";
import { enqueueOutbox } from "../outbox/store.js";
import { createDeferredCall } from "../permissions/defer.js";
import { MCP_PROTOCOL_VERSION, McpConfigError, localToolName, parseLocalToolName, stripHeaderAnnotations } from "./protocol.js";
import type { Client } from "./sdk.js";
import {
  UnauthorizedError,
  createMcpClient,
  finishInteractiveAuth,
  safeMcpMessage,
  transportFor,
} from "./sdk.js";
import {
  buildInputResponses,
  claimElicitation,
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

type RemoteTool = {
  name: string;
  description?: string | undefined;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean } | undefined;
};

type PreparedCall = {
  method: "tools/call" | "resources/read" | "prompts/get";
  params: Record<string, unknown>;
  label: string;
  readOnly: boolean;
  tool?: RemoteTool;
};

type Waiter = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

const waiters = new Map<string, Waiter>();

export function clearMcpCache(): void {
  for (const waiter of waiters.values()) waiter.reject(new Error("MCP client cache was cleared"));
  waiters.clear();
}

export async function mcpToolDefinitions(db: Db, signal: AbortSignal): Promise<ToolDef[]> {
  const lists = await Promise.all(listEnabledRuntime(db).map(async (server) => {
    try {
      return await definitionsFor(db, server, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      recordMcpStatus(db, server.id, safeMcpMessage(error), null);
      return [];
    }
  }));
  return lists.flat();
}

export async function executeMcpTool(opts: {
  db: Db;
  call: ToolCall;
  inboxId: string;
  sessionKey: string;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
}): Promise<ToolResult | null> {
  const parsed = parseLocalToolName(opts.call.name);
  if (!parsed) return null;
  try {
    const server = loadMcpRuntimeByName(opts.db, parsed.serverName);
    if (!server?.enabled) return fail(opts.call.id, "MCP server is disabled");
    const prepared = await prepare(opts.db, server, parsed.remoteName, opts.call.arguments, opts.signal);
    if (needsApproval(server, prepared.readOnly)) {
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
    return fail(opts.call.id, safeMcpMessage(error));
  }
}

export async function executeApprovedMcp(opts: {
  db: Db;
  args: Record<string, unknown>;
  inboxId: string;
  sessionKey: string;
  signal: AbortSignal;
}): Promise<unknown> {
  const serverId = typeof opts.args["serverId"] === "string" ? opts.args["serverId"] : "";
  const prepared = opts.args["prepared"];
  if (!serverId || !prepared || typeof prepared !== "object") throw new McpConfigError("stored MCP call is invalid");
  const server = loadMcpRuntime(opts.db, serverId);
  if (!server?.enabled) throw new McpConfigError("MCP server is disabled");
  const text = await invoke(opts.db, server, prepared as PreparedCall, opts.signal, opts.inboxId, opts.sessionKey);
  return { status: "ok", result: text.slice(0, 4000) };
}

export async function testMcpServer(db: Db, id: string, signal: AbortSignal): Promise<DiscoveredServer> {
  const server = loadMcpRuntime(db, id);
  if (!server) throw new McpConfigError("MCP server was not found");
  try {
    return await usingClient(db, server, signal, async (client) => {
      const discovered = describe(client);
      if (server.features.tools) discovered.toolCount = (await client.listTools()).tools.length;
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

export async function finishOauth(db: Db, query: URLSearchParams, signal: AbortSignal): Promise<string> {
  void signal;
  const state = query.get("state") ?? "";
  const row = db.prepare("SELECT server_id FROM mcp_auth_state WHERE oauth_state = ?").get(state) as { server_id: string } | undefined;
  if (!row) throw new McpConfigError("authorization session expired");
  const server = loadMcpRuntime(db, row.server_id);
  if (!server) throw new McpConfigError("MCP server was not found");
  await finishInteractiveAuth(db, server, "", query);
  recordMcpStatus(db, server.id, null, server.discovered);
  return server.name;
}

export async function submitElicitation(
  db: Db,
  id: string,
  answers: unknown,
  signal: AbortSignal,
): Promise<{ pending: boolean }> {
  void signal;
  const claimed = claimElicitation(db, id);
  if (!claimed) throw new McpConfigError("elicitation is no longer pending");
  const waiter = waiters.get(id);
  if (!waiter) {
    restoreElicitation(db, id, "the agent run is no longer waiting");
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
  return usingClient(db, server, signal, async (client) => {
    const defs: ToolDef[] = [];
    recordMcpStatus(db, server.id, null, describe(client));
    if (server.features.tools) {
      for (const tool of (await client.listTools()).tools) {
        if (tool.name === "aoa_read_resource" || tool.name === "aoa_get_prompt" || defs.length >= 64) continue;
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(tool.name)) continue;
        defs.push({
          name: localToolName(server.name, tool.name),
          description: `[MCP ${server.name}] ${tool.annotations?.readOnlyHint ? "Read-only. " : ""}${tool.description ?? tool.name}`.slice(0, 2000),
          inputSchema: toolSchema(stripHeaderAnnotations(tool.inputSchema)),
        });
      }
    }
    if (server.features.resources) {
      const listed = await client.listResources().catch(() => ({ resources: [] }));
      const known = listed.resources.slice(0, 20).map((item: { uri: string }) => item.uri).join(", ");
      defs.push({
        name: localToolName(server.name, "aoa_read_resource"),
        description: `[MCP ${server.name}] Read a resource. ${known ? `Known: ${known}` : "No names were advertised."}`.slice(0, 2000),
        inputSchema: {
          type: "object",
          properties: { uri: { type: "string", description: "Resource URI" } },
          required: ["uri"],
          additionalProperties: false,
        },
      });
    }
    if (server.features.prompts) {
      const listed = await client.listPrompts().catch(() => ({ prompts: [] }));
      const known = listed.prompts.slice(0, 20).map((item: { name: string }) => item.name).join(", ");
      defs.push({
        name: localToolName(server.name, "aoa_get_prompt"),
        description: `[MCP ${server.name}] Fetch a prompt template. ${known ? `Known: ${known}` : "No names were advertised."}`.slice(0, 2000),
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
  remoteName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<PreparedCall> {
  if (remoteName === "aoa_read_resource") {
    if (!server.features.resources) throw new McpConfigError("resources are disabled for this server");
    const uri = typeof args["uri"] === "string" ? args["uri"] : "";
    if (!uri) throw new McpConfigError("uri is required");
    return { method: "resources/read", params: { uri }, label: uri, readOnly: true };
  }
  if (remoteName === "aoa_get_prompt") {
    if (!server.features.prompts) throw new McpConfigError("prompts are disabled for this server");
    const name = typeof args["name"] === "string" ? args["name"] : "";
    if (!name) throw new McpConfigError("name is required");
    const promptArguments = args["arguments"];
    const promptArgs = promptArguments && typeof promptArguments === "object" && !Array.isArray(promptArguments)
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
    (await client.listTools()).tools.find((item: { name: string }) => item.name === remoteName));
  if (!tool) throw new McpConfigError("MCP tool is not available");
  const description = typeof tool.description === "string" ? tool.description : undefined;
  return {
    method: "tools/call",
    params: { name: remoteName, arguments: args },
    label: remoteName,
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
  if (server.authType === "oauth" && !server.token) {
    throw new McpConfigError("Connect this OAuth server from the dashboard");
  }
  return usingClient(db, server, signal, async (client) => {
    if (prepared.method === "resources/read") {
      const uri = String(prepared.params["uri"] ?? "");
      const result = await client.readResource({ uri }, { signal });
      return textOf(result).slice(0, 16_000);
    }
    if (prepared.method === "prompts/get") {
      const name = String(prepared.params["name"] ?? "");
      const args = prepared.params["arguments"] as Record<string, string> | undefined;
      const result = await client.getPrompt({ name, ...(args ? { arguments: args } : {}) }, { signal });
      return textOf(result).slice(0, 16_000);
    }
    await client.listTools();
    const result = await client.callTool(
      { name: String(prepared.params["name"]), arguments: argsOf(prepared.params["arguments"]) },
      { signal },
    );
    const text = textOf(result);
    return (result.isError ? `mcp error: ${text}` : text).slice(0, 16_000);
  }, { inboxId, sessionKey });
}

async function usingClient<T>(
  db: Db,
  server: RuntimeMcpServer,
  signal: AbortSignal,
  run: (client: Client) => Promise<T>,
  session: { inboxId: string; sessionKey: string } = { inboxId: "default", sessionKey: "mcp" },
): Promise<T> {
  const client = createMcpClient(server);
  installHandlers(client, db, server, signal, session);
  const transport = transportFor(db, server);
  try {
    await client.connect(transport, { signal });
    return await run(client);
  } finally {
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
      roots: server.roots.map((root) => root.name ? { uri: root.uri, name: root.name } : { uri: root.uri }),
    }));
  }
  if (server.capabilities.elicitationForm || server.capabilities.elicitationUrl) {
    client.setRequestHandler("elicitation/create", async (request: unknown) => {
      const value = await waitForOperator(db, server, signal, session, "elicitation/create", paramsOf(request));
      return value as { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean> };
    });
  }
  if (server.capabilities.sampling) {
    client.setRequestHandler("sampling/createMessage", async (request: unknown) => {
      const value = await waitForOperator(db, server, signal, session, "sampling/createMessage", paramsOf(request));
      return value as {
        role: "assistant";
        content: { type: "text"; text: string };
        model: string;
        stopReason: "endTurn";
      };
    });
  }
}

function waitForOperator(
  db: Db,
  server: RuntimeMcpServer,
  signal: AbortSignal,
  session: { inboxId: string; sessionKey: string },
  method: string,
  params: Record<string, unknown>,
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
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => finish(signal.reason ?? new Error("MCP request was cancelled"));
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
    meta: { deferredId: row.id, toolName: "mcp_tool" },
    idempotencyKey: `approval:${row.id}`,
  });
  return row;
}

function needsApproval(server: RuntimeMcpServer, readOnly: boolean): boolean {
  if (server.approval === "never") return false;
  if (server.approval === "always") return true;
  return !readOnly;
}

function toolSchema(schema: unknown): ToolInputSchema {
  const raw = schema && typeof schema === "object" && !Array.isArray(schema)
    ? schema as Record<string, unknown>
    : {};
  const properties = raw["properties"];
  const required = raw["required"];
  const additional = raw["additionalProperties"];
  return {
    type: "object",
    properties: properties && typeof properties === "object" && !Array.isArray(properties)
      ? properties as Record<string, unknown>
      : {},
    ...(Array.isArray(required) ? { required: required.filter((item): item is string => typeof item === "string") } : {}),
    ...(typeof additional === "boolean" ? { additionalProperties: additional } : {}),
  };
}

function paramsOf(request: unknown): Record<string, unknown> {
  if (!request || typeof request !== "object") return {};
  const params = (request as { params?: unknown }).params;
  if (params && typeof params === "object" && !Array.isArray(params)) return params as Record<string, unknown>;
  return request as Record<string, unknown>;
}

function argsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function textOf(result: unknown): string {
  if (!result || typeof result !== "object") return JSON.stringify(result);
  const record = result as { content?: unknown; structuredContent?: unknown; messages?: unknown };
  const parts: string[] = [];
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
        parts.push((block as { text: string }).text);
      }
    }
  }
  if (Array.isArray(record.messages)) parts.push(JSON.stringify(record.messages));
  if (record.structuredContent !== undefined) parts.push(JSON.stringify(record.structuredContent));
  const text = parts.join("\n").trim();
  return text || JSON.stringify(result);
}

function ok(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: true, content };
}

function fail(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: false, content };
}
