import { createHash, randomUUID } from "node:crypto";
import type { ToolCall, ToolDef, ToolInputSchema, ToolResult } from "../agent/types.js";
import type { Db } from "../db.js";
import { insertEvent } from "../inbox/store.js";
import { enqueueOutbox } from "../outbox/store.js";
import { createDeferredCall } from "../permissions/defer.js";
import {
  authorizeUrl,
  clientCredentialsToken,
  createPkce,
  discoverAuthorizationServer,
  exchangeAuthorizationCode,
  privateKeyJwtToken,
  refreshAccessToken,
  selectScopes,
  validateIssuerResponse,
  type AccessToken,
} from "./auth.js";
import { mcpCall, McpProtocolError, safeMcpMessage } from "./client.js";
import {
  clientCapabilities,
  headerBindings,
  localToolName,
  MCP_PROTOCOL_VERSION,
  McpConfigError,
  paramHeaderValue,
  parseLocalToolName,
  stripHeaderAnnotations,
  type HeaderBinding,
} from "./protocol.js";
import {
  buildInputResponses,
  claimElicitation,
  clearMcpToken,
  createElicitation,
  finishElicitation,
  listEnabledRuntime,
  loadMcpRuntime,
  loadMcpRuntimeByName,
  recordMcpStatus,
  reopenElicitation,
  restoreElicitation,
  saveMcpToken,
  saveOauthState,
  takeOauthState,
  type DiscoveredServer,
  type RuntimeMcpServer,
} from "./store.js";

type RemoteTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  bindings: HeaderBinding[];
};

type PreparedCall = {
  method: string;
  params: Record<string, unknown>;
  mcpName: string;
  bindings: HeaderBinding[];
  readOnly: boolean;
};

type Round =
  | { kind: "result"; result: Record<string, unknown> }
  | { kind: "needs_input"; manual: Record<string, unknown>; auto: Record<string, unknown>; requestState?: string };

const toolCache = new Map<string, { freshUntil: number; scope: string; hash: string; tools: RemoteTool[] }>();
const textCache = new Map<string, { freshUntil: number; scope: string; hash: string; text: string }>();

export function clearMcpCache(): void {
  toolCache.clear();
  textCache.clear();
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
    if (!server || !server.enabled) return fail(opts.call.id, "MCP server is disabled");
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
    const outcome = await roundTrip(opts.db, server, prepared, opts.signal);
    if (outcome.kind === "needs_input") {
      const id = storeElicitation(opts.db, server.id, opts.inboxId, opts.sessionKey, prepared, outcome);
      return {
        toolCallId: opts.call.id,
        ok: true,
        content: `deferred:elicitation:${id}`,
        deferred: true,
        deferredId: id,
      };
    }
    return ok(opts.call.id, formatResult(outcome.result));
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
  const serverId = typeof opts.args.serverId === "string" ? opts.args.serverId : "";
  const method = typeof opts.args.method === "string" ? opts.args.method : "";
  const params = opts.args.params;
  if (!serverId || !method || !params || typeof params !== "object" || Array.isArray(params)) {
    throw new McpConfigError("stored MCP call is invalid");
  }
  const server = loadMcpRuntime(opts.db, serverId);
  if (!server || !server.enabled) throw new McpConfigError("MCP server is disabled");
  const prepared: PreparedCall = {
    method,
    params: params as Record<string, unknown>,
    mcpName: mcpNameFor(method, params as Record<string, unknown>),
    bindings: Array.isArray(opts.args.headers) ? opts.args.headers.flatMap(bindingFrom) : [],
    readOnly: false,
  };
  const outcome = await roundTrip(opts.db, server, prepared, opts.signal);
  if (outcome.kind === "needs_input") {
    const id = storeElicitation(opts.db, server.id, opts.inboxId, opts.sessionKey, prepared, outcome);
    return { status: "needs_input", elicitationId: id };
  }
  return { status: "ok", result: textOf(outcome.result).slice(0, 4000) };
}

export async function testMcpServer(db: Db, id: string, signal: AbortSignal): Promise<DiscoveredServer> {
  const server = loadMcpRuntime(db, id);
  if (!server) throw new McpConfigError("MCP server was not found");
  try {
    const result = await callAuthorized(db, server, "server/discover", {}, {}, signal);
    const discovered = describe(result);
    if (server.features.tools) discovered.toolCount = (await remoteTools(db, server, signal, true)).length;
    recordMcpStatus(db, id, null, discovered);
    return discovered;
  } catch (error) {
    if (signal.aborted) throw error;
    const message = safeMcpMessage(error);
    recordMcpStatus(db, id, message, null);
    throw new McpProtocolError(message, error instanceof McpProtocolError ? error.status : 502);
  }
}

export async function beginOauth(db: Db, id: string, redirectUri: string, signal: AbortSignal): Promise<{ url: string }> {
  const server = loadMcpRuntime(db, id);
  if (!server || server.authType !== "oauth") throw new McpConfigError("server does not use OAuth");
  if (!server.clientId) throw new McpConfigError("client id is required");
  const discovered = await discoverFor(server, signal);
  if (!discovered.authorizationEndpoint) {
    throw new McpConfigError("authorization server has no authorization endpoint");
  }
  const scopes = selectScopes(server.scopes, discovered.scopesSupported, true);
  if (!server.scopes && discovered.offlineAccess && !scopes.includes("offline_access")) {
    scopes.push("offline_access");
  }
  const pkce = createPkce();
  const state = `${randomUUID()}${randomUUID()}`.replaceAll("-", "");
  saveOauthState(db, {
    state,
    serverId: server.id,
    codeVerifier: pkce.verifier,
    issuer: discovered.issuer,
    redirectUri,
    resource: discovered.resource,
    scopes: scopes.join(" "),
    tokenEndpoint: discovered.tokenEndpoint,
    issRequired: discovered.issRequired,
  });
  return {
    url: authorizeUrl({
      authorizationEndpoint: discovered.authorizationEndpoint,
      clientId: server.clientId,
      redirectUri,
      resource: discovered.resource,
      state,
      challenge: pkce.challenge,
      scopes,
    }),
  };
}

export async function finishOauth(db: Db, query: URLSearchParams, signal: AbortSignal): Promise<string> {
  const saved = takeOauthState(db, query.get("state") ?? "");
  if (!saved) throw new McpConfigError("authorization session expired");
  validateIssuerResponse({
    expectedIssuer: saved.issuer,
    issRequired: saved.issRequired,
    iss: query.get("iss"),
  });
  if (query.get("error")) throw new McpConfigError("authorization was not granted");
  const code = query.get("code");
  if (!code) throw new McpConfigError("authorization code is missing");
  const server = loadMcpRuntime(db, saved.serverId);
  if (!server) throw new McpConfigError("MCP server was not found");
  const token = await exchangeAuthorizationCode({
    tokenEndpoint: saved.tokenEndpoint,
    code,
    redirectUri: saved.redirectUri,
    clientId: server.clientId,
    ...(server.secretsMaterial.clientSecret ? { clientSecret: server.secretsMaterial.clientSecret } : {}),
    codeVerifier: saved.codeVerifier,
    resource: saved.resource,
    signal,
  });
  saveMcpToken(db, server.id, { ...token, issuer: saved.issuer });
  recordMcpStatus(db, server.id, null, server.discovered);
  return server.name;
}

export async function submitElicitation(
  db: Db,
  id: string,
  answers: unknown,
  signal: AbortSignal,
): Promise<{ pending: boolean }> {
  const claimed = claimElicitation(db, id);
  if (!claimed) throw new McpConfigError("elicitation is no longer pending");
  const server = loadMcpRuntime(db, claimed.serverId);
  if (!server || !server.enabled) {
    restoreElicitation(db, id, "MCP server is disabled");
    throw new McpConfigError("MCP server is disabled");
  }
  const prepared: PreparedCall = {
    method: claimed.method,
    params: claimed.params,
    mcpName: mcpNameFor(claimed.method, claimed.params),
    bindings: [],
    readOnly: false,
  };
  try {
    const outcome = await roundTrip(db, server, prepared, signal, {
      inputResponses: { ...claimed.auto, ...buildInputResponses(claimed.manual, answers) },
      ...(claimed.requestState ? { requestState: claimed.requestState } : {}),
    });
    if (outcome.kind === "needs_input") {
      reopenElicitation(db, id, outcome.manual, outcome.auto, outcome.requestState);
      return { pending: true };
    }
    finishElicitation(db, id, outcome.result);
    insertEvent(db, {
      inboxId: claimed.inboxId,
      source: "mcp",
      sourceId: `elicitation:${id}`,
      sessionKey: claimed.sessionKey,
      payload: {
        type: "mcp_result",
        elicitationId: id,
        server: server.name,
        result: textOf(outcome.result).slice(0, 8000),
      },
    });
    return { pending: false };
  } catch (error) {
    if (signal.aborted) throw error;
    const message = safeMcpMessage(error);
    restoreElicitation(db, id, message);
    throw error instanceof McpConfigError || error instanceof McpProtocolError
      ? error
      : new McpProtocolError(message, 502);
  }
}

async function definitionsFor(db: Db, server: RuntimeMcpServer, signal: AbortSignal): Promise<ToolDef[]> {
  const defs: ToolDef[] = [];
  if (server.features.tools) {
    for (const tool of await remoteTools(db, server, signal, false)) {
      if (tool.name === "aoa_read_resource" || tool.name === "aoa_get_prompt" || defs.length >= 64) continue;
      defs.push({
        name: localToolName(server.name, tool.name),
        description: `[MCP ${server.name}] ${tool.readOnly ? "Read-only. " : ""}${tool.description}`.slice(0, 2000),
        inputSchema: toolSchema(stripHeaderAnnotations(tool.inputSchema)),
      });
    }
  }
  if (server.features.resources) {
    defs.push({
      name: localToolName(server.name, "aoa_read_resource"),
      description: `[MCP ${server.name}] Read a resource. ${await cachedText(db, server, "resources", signal)}`.slice(0, 2000),
      inputSchema: {
        type: "object",
        properties: { uri: { type: "string", description: "Resource URI" } },
        required: ["uri"],
        additionalProperties: false,
      },
    });
  }
  if (server.features.prompts) {
    defs.push({
      name: localToolName(server.name, "aoa_get_prompt"),
      description: `[MCP ${server.name}] Fetch a prompt template. ${await cachedText(db, server, "prompts", signal)}`.slice(0, 2000),
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Prompt name" },
          arguments: {
            type: "object",
            description: "String arguments for the prompt",
            additionalProperties: { type: "string" },
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
    });
  }
  return defs;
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
    const uri = typeof args.uri === "string" ? args.uri : "";
    if (!uri) throw new McpConfigError("uri is required");
    return { method: "resources/read", params: { uri }, mcpName: uri, bindings: [], readOnly: true };
  }
  if (remoteName === "aoa_get_prompt") {
    if (!server.features.prompts) throw new McpConfigError("prompts are disabled for this server");
    const name = typeof args.name === "string" ? args.name : "";
    if (!name) throw new McpConfigError("name is required");
    const promptArgs = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
      ? Object.fromEntries(Object.entries(args.arguments).map(([key, value]) => [key, String(value)]))
      : undefined;
    return {
      method: "prompts/get",
      params: { name, ...(promptArgs ? { arguments: promptArgs } : {}) },
      mcpName: name,
      bindings: [],
      readOnly: true,
    };
  }
  if (!server.features.tools) throw new McpConfigError("tools are disabled for this server");
  const tool = (await remoteTools(db, server, signal, false)).find((item) => item.name === remoteName);
  if (!tool) throw new McpConfigError("MCP tool is not available");
  return {
    method: "tools/call",
    params: { name: remoteName, arguments: args },
    mcpName: remoteName,
    bindings: tool.bindings,
    readOnly: tool.readOnly,
  };
}

function deferCall(
  db: Db,
  server: RuntimeMcpServer,
  prepared: PreparedCall,
  inboxId: string,
  sessionKey: string,
) {
  const row = createDeferredCall(db, {
    inboxId,
    sessionKey,
    toolName: "mcp_tool",
    args: {
      serverId: server.id,
      method: prepared.method,
      params: prepared.params,
      headers: prepared.bindings,
    },
  });
  enqueueOutbox(db, {
    inboxId,
    channel: "approval",
    body: `Approval required for MCP ${server.name} ${prepared.mcpName} (${row.id})`,
    meta: { deferredId: row.id, toolName: "mcp_tool" },
    idempotencyKey: `approval:${row.id}`,
  });
  return row;
}

function storeElicitation(
  db: Db,
  serverId: string,
  inboxId: string,
  sessionKey: string,
  prepared: PreparedCall,
  outcome: Extract<Round, { kind: "needs_input" }>,
): string {
  return createElicitation(db, {
    serverId,
    inboxId,
    sessionKey,
    method: prepared.method,
    params: prepared.params,
    manual: outcome.manual,
    auto: outcome.auto,
    ...(outcome.requestState ? { requestState: outcome.requestState } : {}),
  });
}

async function roundTrip(
  db: Db,
  server: RuntimeMcpServer,
  prepared: PreparedCall,
  signal: AbortSignal,
  initial: { inputResponses?: Record<string, unknown>; requestState?: string } = {},
): Promise<Round> {
  let requestState = initial.requestState;
  let inputResponses = initial.inputResponses;
  let bindings = prepared.bindings;
  let refreshedHeaders = false;
  for (let round = 0; round < 4; round += 1) {
    const params = { ...prepared.params };
    if (requestState) params.requestState = requestState;
    if (inputResponses) params.inputResponses = inputResponses;
    let result: Record<string, unknown>;
    try {
      result = await callAuthorized(db, server, prepared.method, params, {
        mcpName: prepared.mcpName,
        paramHeaders: headerMap(bindings, params),
      }, signal);
    } catch (error) {
      if (!refreshedHeaders && error instanceof McpProtocolError && error.code === -32020 && prepared.method === "tools/call") {
        refreshedHeaders = true;
        toolCache.delete(server.id);
        const name = typeof prepared.params.name === "string" ? prepared.params.name : "";
        const tool = (await remoteTools(db, server, signal, true)).find((item) => item.name === name);
        if (tool) bindings = tool.bindings;
        round -= 1;
        continue;
      }
      throw error;
    }
    if (result.resultType !== "input_required") return { kind: "result", result };
    const state = typeof result.requestState === "string" ? result.requestState : undefined;
    if (!result.inputRequests) {
      if (!state) throw new McpProtocolError("MCP server asked for another round without input", 502);
      requestState = state;
      inputResponses = undefined;
      continue;
    }
    const parts = partition(server, result.inputRequests);
    if (Object.keys(parts.manual).length === 0) {
      requestState = state;
      inputResponses = parts.auto;
      continue;
    }
    return { kind: "needs_input", manual: parts.manual, auto: parts.auto, ...(state ? { requestState: state } : {}) };
  }
  throw new McpProtocolError("MCP server requested too many extra rounds", 502);
}

async function remoteTools(db: Db, server: RuntimeMcpServer, signal: AbortSignal, force: boolean): Promise<RemoteTool[]> {
  const token = await ensureToken(db, server, signal, false);
  const hash = digest(token);
  const cached = toolCache.get(server.id);
  if (!force && cached && cached.freshUntil > Date.now() && (cached.scope === "public" || cached.hash === hash)) {
    return cached.tools;
  }
  const page = await listPages(db, server, "tools/list", "tools", signal);
  const tools: RemoteTool[] = [];
  for (const item of page.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "";
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(name)) continue;
    const schema = record.inputSchema && typeof record.inputSchema === "object" ? record.inputSchema : { type: "object" };
    const headers = headerBindings(schema);
    if (!headers.ok) continue;
    const annotations = record.annotations && typeof record.annotations === "object"
      ? record.annotations as { readOnlyHint?: unknown }
      : {};
    tools.push({
      name,
      description: typeof record.description === "string" ? record.description : name,
      inputSchema: schema as Record<string, unknown>,
      readOnly: annotations.readOnlyHint === true,
      bindings: headers.bindings,
    });
  }
  if (page.ttlMs > 0) {
    toolCache.set(server.id, {
      freshUntil: Date.now() + page.ttlMs,
      scope: page.cacheScope,
      hash,
      tools,
    });
  } else {
    toolCache.delete(server.id);
  }
  recordMcpStatus(db, server.id, null, {
    ...(server.discovered ?? { protocolVersion: MCP_PROTOCOL_VERSION, supportedVersions: [], capabilities: [] }),
    toolCount: tools.length,
  });
  return tools;
}

async function cachedText(db: Db, server: RuntimeMcpServer, kind: "resources" | "prompts", signal: AbortSignal): Promise<string> {
  const token = await ensureToken(db, server, signal, false);
  const hash = digest(token);
  const key = `${server.id}:${kind}`;
  const cached = textCache.get(key);
  if (cached && cached.freshUntil > Date.now() && (cached.scope === "public" || cached.hash === hash)) return cached.text;
  const method = kind === "resources" ? "resources/list" : "prompts/list";
  const field = kind === "resources" ? "resources" : "prompts";
  const page = await listPages(db, server, method, field, signal);
  const labels = page.items.slice(0, 20).flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as { uri?: unknown; name?: unknown };
    const label = kind === "resources" ? record.uri : record.name;
    return typeof label === "string" ? [label] : [];
  });
  const text = labels.length > 0 ? `Known: ${labels.join(", ")}` : "No names were advertised.";
  if (page.ttlMs > 0) textCache.set(key, { freshUntil: Date.now() + page.ttlMs, scope: page.cacheScope, hash, text });
  return text;
}

async function listPages(
  db: Db,
  server: RuntimeMcpServer,
  method: string,
  field: string,
  signal: AbortSignal,
): Promise<{ items: unknown[]; ttlMs: number; cacheScope: string }> {
  const items: unknown[] = [];
  let cursor = "";
  let ttlMs = 0;
  let cacheScope = "private";
  for (let page = 0; page < 20; page += 1) {
    const result = await callAuthorized(db, server, method, cursor ? { cursor } : {}, {}, signal);
    const batch = result[field];
    if (Array.isArray(batch)) items.push(...batch);
    if (page === 0) {
      ttlMs = typeof result.ttlMs === "number" && result.ttlMs > 0 ? Math.min(result.ttlMs, 3_600_000) : 0;
      cacheScope = result.cacheScope === "public" ? "public" : "private";
    }
    cursor = typeof result.nextCursor === "string" ? result.nextCursor : "";
    if (!cursor) break;
  }
  return { items, ttlMs, cacheScope };
}

async function callAuthorized(
  db: Db,
  server: RuntimeMcpServer,
  method: string,
  params: Record<string, unknown>,
  extra: { mcpName?: string; paramHeaders?: Record<string, string> },
  signal: AbortSignal,
  force = false,
): Promise<Record<string, unknown>> {
  const token = await ensureToken(db, server, signal, force);
  try {
    return await mcpCall({
      url: server.url,
      method,
      params,
      capabilities: clientCapabilities(server.capabilities, server.authType),
      logLevel: server.logLevel,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(extra.mcpName ? { mcpName: extra.mcpName } : {}),
      ...(extra.paramHeaders ? { paramHeaders: extra.paramHeaders } : {}),
      signal,
    });
  } catch (error) {
    if (!force && error instanceof McpProtocolError && error.status === 401
      && server.authType !== "none" && server.authType !== "bearer") {
      return callAuthorized(db, server, method, params, extra, signal, true);
    }
    throw error;
  }
}

async function ensureToken(db: Db, server: RuntimeMcpServer, signal: AbortSignal, force: boolean): Promise<string | undefined> {
  if (server.authType === "none") return undefined;
  if (server.authType === "bearer") {
    if (!server.secretsMaterial.token) throw new McpConfigError("bearer token is not set");
    return server.secretsMaterial.token;
  }
  if (!force && tokenFresh(server.token)) return server.token.accessToken;
  if (server.authType === "oauth") {
    if (!server.token?.refreshToken) throw new McpConfigError("Connect this OAuth server from the dashboard");
    const discovered = await discoverFor(server, signal);
    if (discovered.issuer !== server.token.issuer) {
      clearMcpToken(db, server.id);
      server.token = null;
      throw new McpConfigError("authorization server changed; connect again");
    }
    const next = await refreshAccessToken({
      tokenEndpoint: discovered.tokenEndpoint,
      refreshToken: server.token.refreshToken,
      clientId: server.clientId,
      ...(server.secretsMaterial.clientSecret ? { clientSecret: server.secretsMaterial.clientSecret } : {}),
      resource: discovered.resource,
      issuer: discovered.issuer,
      signal,
    });
    return remember(db, server, next);
  }
  const discovered = await discoverFor(server, signal);
  if (server.issuer && discovered.issuer !== server.issuer) {
    throw new McpConfigError("pinned issuer is not an authorization server for this MCP resource");
  }
  const scopes = selectScopes(server.scopes, [], false);
  const next = server.authType === "private_key_jwt"
    ? await privateKeyJwtToken({
      tokenEndpoint: discovered.tokenEndpoint,
      clientId: server.clientId,
      privateKeyPem: server.secretsMaterial.privateKeyPem,
      algorithm: server.algorithm,
      resource: discovered.resource,
      scopes,
      issuer: discovered.issuer,
      signal,
    })
    : await clientCredentialsToken({
      tokenEndpoint: discovered.tokenEndpoint,
      clientId: server.clientId,
      clientSecret: server.secretsMaterial.clientSecret,
      resource: discovered.resource,
      scopes,
      issuer: discovered.issuer,
      signal,
    });
  return remember(db, server, next);
}

async function discoverFor(server: RuntimeMcpServer, signal: AbortSignal) {
  let wwwAuthenticate = "";
  try {
    await mcpCall({
      url: server.url,
      method: "server/discover",
      params: {},
      capabilities: clientCapabilities(server.capabilities, server.authType),
      logLevel: server.logLevel,
      signal,
    });
  } catch (error) {
    if (!(error instanceof McpProtocolError) || error.status !== 401) throw error;
    wwwAuthenticate = error.wwwAuthenticate;
  }
  return discoverAuthorizationServer({
    mcpUrl: server.url,
    wwwAuthenticate,
    ...(server.issuer ? { pinnedIssuer: server.issuer } : {}),
    signal,
  });
}

function remember(db: Db, server: RuntimeMcpServer, token: AccessToken): string {
  const stored = { ...token, issuer: token.issuer || server.issuer };
  saveMcpToken(db, server.id, stored);
  server.token = stored;
  return stored.accessToken;
}

function tokenFresh(token: RuntimeMcpServer["token"]): token is NonNullable<RuntimeMcpServer["token"]> {
  if (!token) return false;
  if (!token.expiresAt) return true;
  return Date.parse(token.expiresAt) - Date.now() > 60_000;
}

function partition(server: RuntimeMcpServer, inputRequests: unknown): { auto: Record<string, unknown>; manual: Record<string, unknown> } {
  if (!inputRequests || typeof inputRequests !== "object" || Array.isArray(inputRequests)) {
    throw new McpProtocolError("MCP server requested invalid input", 502);
  }
  const auto: Record<string, unknown> = {};
  const manual: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(inputRequests)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new McpProtocolError("MCP server requested invalid input", 502);
    }
    const request = value as { method?: unknown; params?: unknown };
    const method = typeof request.method === "string" ? request.method : "";
    const params = request.params && typeof request.params === "object" && !Array.isArray(request.params)
      ? request.params as Record<string, unknown>
      : {};
    if (method === "roots/list" && server.capabilities.roots) {
      auto[key] = { roots: server.roots.map((root) => root.name ? { uri: root.uri, name: root.name } : { uri: root.uri }) };
      continue;
    }
    if (method === "elicitation/create") {
      const mode = params.mode === "url" ? "url" : "form";
      const allowed = mode === "url" ? server.capabilities.elicitationUrl : server.capabilities.elicitationForm;
      if (!allowed) throw new McpProtocolError(`MCP server requested ${mode} elicitation, which is disabled`, 502);
      manual[key] = value;
      continue;
    }
    if (method === "sampling/createMessage" && server.capabilities.sampling) {
      if (params.tools !== undefined && !server.capabilities.samplingTools) {
        throw new McpProtocolError("MCP server requested sampling tools, which are disabled", 502);
      }
      manual[key] = value;
      continue;
    }
    throw new McpProtocolError(`MCP server requested ${method || "input"}, which is disabled for this server`, 502);
  }
  return { auto, manual };
}

function headerMap(bindings: HeaderBinding[], params: Record<string, unknown>): Record<string, string> {
  const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
  const headers: Record<string, string> = {};
  for (const binding of bindings) {
    const value = paramHeaderValue(binding, args);
    if (value !== undefined) headers[binding.name] = value;
  }
  return headers;
}

function bindingFrom(value: unknown): HeaderBinding[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as { name?: unknown; path?: unknown; type?: unknown };
  if (typeof record.name !== "string" || !Array.isArray(record.path)) return [];
  if (record.type !== "string" && record.type !== "integer" && record.type !== "boolean") return [];
  if (!record.path.every((item) => typeof item === "string")) return [];
  return [{ name: record.name, path: record.path as string[], type: record.type }];
}

function needsApproval(server: RuntimeMcpServer, readOnly: boolean): boolean {
  if (server.approval === "never") return false;
  if (server.approval === "always") return true;
  return !readOnly;
}

function describe(result: Record<string, unknown>): DiscoveredServer {
  const meta = result._meta && typeof result._meta === "object" && !Array.isArray(result._meta)
    ? result._meta as Record<string, unknown>
    : {};
  const info = meta["io.modelcontextprotocol/serverInfo"];
  const capabilities = result.capabilities && typeof result.capabilities === "object" && !Array.isArray(result.capabilities)
    ? Object.keys(result.capabilities).filter((key) => key !== "experimental")
    : [];
  const supported = Array.isArray(result.supportedVersions)
    ? result.supportedVersions.filter((item): item is string => typeof item === "string")
    : [];
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    supportedVersions: supported,
    ...(info && typeof info === "object" && !Array.isArray(info)
      ? { server: { name: textField(info, "name"), version: textField(info, "version") } }
      : {}),
    capabilities,
    ...(typeof result.instructions === "string" ? { instructions: result.instructions.slice(0, 500) } : {}),
  };
}

function textField(source: object, key: string): string | undefined {
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "string" ? value.slice(0, 200) : undefined;
}

function mcpNameFor(method: string, params: Record<string, unknown>): string {
  if (method === "resources/read" && typeof params.uri === "string") return params.uri;
  if (typeof params.name === "string") return params.name;
  return method;
}

function formatResult(result: Record<string, unknown>): string {
  const text = textOf(result);
  if (result.isError === true) return `mcp error: ${text}`.slice(0, 16_000);
  return text.slice(0, 16_000);
}

function textOf(result: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!block || typeof block !== "object") continue;
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  if (result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  const text = parts.join("\n").trim();
  return text || JSON.stringify(result);
}

function toolSchema(schema: unknown): ToolInputSchema {
  const raw = schema && typeof schema === "object" && !Array.isArray(schema)
    ? schema as Record<string, unknown>
    : {};
  const properties = raw.properties && typeof raw.properties === "object" && !Array.isArray(raw.properties)
    ? raw.properties as Record<string, unknown>
    : {};
  return {
    type: "object",
    properties,
    ...(Array.isArray(raw.required) ? { required: raw.required.filter((item): item is string => typeof item === "string") } : {}),
    ...(typeof raw.additionalProperties === "boolean" ? { additionalProperties: raw.additionalProperties } : {}),
  };
}

function digest(token: string | undefined): string {
  return createHash("sha256").update(token ?? "anon").digest("hex").slice(0, 16);
}

function ok(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: true, content };
}

function fail(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: false, content };
}
