// biome-ignore-all lint/nursery/noUnsafeTypeAssertion: sqlite rows and stored JSON cross a typed boundary
// biome-ignore-all lint/complexity/useLiteralKeys: index signatures cannot use dot access
import { randomUUID } from "node:crypto";
import type { Db } from "../core/db.js";
import { nowIso } from "../core/db.js";
import {
  APPROVAL_MODES,
  AUTH_TYPES,
  assertFetchableUrl,
  defaultCapabilities,
  defaultFeatures,
  JWT_ALGS,
  LOG_LEVELS,
  McpConfigError,
  type ApprovalMode,
  type AuthType,
  type JwtAlg,
  type LogLevel,
  type McpCapabilityConfig,
  type McpFeatures,
  type McpRoot,
} from "./protocol.js";

export type McpSecrets = {
  token: string;
  clientSecret: string;
  privateKeyPem: string;
};

export type StoredToken = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scope: string;
  issuer: string;
};

export type DiscoveredServer = {
  protocolVersion: string;
  supportedVersions: string[];
  server?: { name?: string; version?: string };
  capabilities: string[];
  instructions?: string;
  toolCount?: number;
};

export type PublicMcpServer = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authType: AuthType;
  clientId: string;
  scopes: string;
  issuer: string;
  algorithm: JwtAlg;
  approval: ApprovalMode;
  logLevel: LogLevel | "";
  features: McpFeatures;
  capabilities: McpCapabilityConfig;
  roots: McpRoot[];
  secrets: { bearer: boolean; clientSecret: boolean; privateKey: boolean };
  hasToken: boolean;
  discovered: DiscoveredServer | null;
  lastError: string | null;
  lastCheckedAt: string | null;
};

export type RuntimeMcpServer = PublicMcpServer & {
  secretsMaterial: McpSecrets;
  token: StoredToken | null;
};

export type SaveMcpServerInput = {
  id?: string;
  name?: unknown;
  url?: unknown;
  enabled?: unknown;
  authType?: unknown;
  clientId?: unknown;
  scopes?: unknown;
  issuer?: unknown;
  algorithm?: unknown;
  approval?: unknown;
  logLevel?: unknown;
  features?: unknown;
  capabilities?: unknown;
  roots?: unknown;
  token?: unknown;
  clientSecret?: unknown;
  privateKeyPem?: unknown;
};

type ServerRow = {
  id: string;
  name: string;
  url: string;
  enabled: number;
  auth_type: AuthType;
  client_id: string;
  scopes: string;
  issuer: string;
  algorithm: JwtAlg;
  approval: ApprovalMode;
  log_level: string;
  features_json: string;
  capabilities_json: string;
  roots_json: string;
  discovered_json: string | null;
  last_error: string | null;
  last_checked_at: string | null;
};

const PUBLIC_COLUMNS = `id, name, url, enabled, auth_type, client_id, scopes, issuer, algorithm,
  approval, log_level, features_json, capabilities_json, roots_json, discovered_json,
  last_error, last_checked_at`;

export function listMcpServers(db: Db): PublicMcpServer[] {
  const rows = db.prepare(
    `SELECT ${PUBLIC_COLUMNS},
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.token') != '') AS has_bearer,
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.clientSecret') != '') AS has_secret,
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.privateKeyPem') != '') AS has_key,
       EXISTS(SELECT 1 FROM mcp_tokens WHERE server_id = mcp_servers.id) AS has_token
     FROM mcp_servers ORDER BY name`,
  ).all() as Array<ServerRow & { has_bearer: number; has_secret: number; has_key: number; has_token: number }>;
  return rows.map((row) => toPublic(row, {
    bearer: row.has_bearer === 1,
    clientSecret: row.has_secret === 1,
    privateKey: row.has_key === 1,
  }, row.has_token === 1));
}

export function loadMcpRuntime(db: Db, id: string): RuntimeMcpServer | null {
  const row = db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM mcp_servers WHERE id = ?`).get(id) as ServerRow | undefined;
  if (!row) return null;
  return hydrate(db, row);
}

export function loadMcpRuntimeByName(db: Db, name: string): RuntimeMcpServer | null {
  const row = db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM mcp_servers WHERE name = ?`).get(name) as ServerRow | undefined;
  if (!row) return null;
  return hydrate(db, row);
}

export function listEnabledRuntime(db: Db): RuntimeMcpServer[] {
  const rows = db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM mcp_servers WHERE enabled = 1 ORDER BY name`).all() as ServerRow[];
  return rows.map((row) => hydrate(db, row));
}

export function saveMcpServer(db: Db, input: SaveMcpServerInput): PublicMcpServer {
  const existing = typeof input.id === "string" && input.id
    ? loadMcpRuntime(db, input.id)
    : null;
  if (input.id && !existing) throw new McpConfigError("MCP server was not found");
  if (!existing) {
    const count = db.prepare("SELECT count(*) AS n FROM mcp_servers").get() as { n: number };
    if (count.n >= 20) throw new McpConfigError("MCP server limit is 20");
  }

  const name = requiredString(input.name, "name", 32);
  if (!/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(name)) {
    throw new McpConfigError("name must start with a letter and use letters, numbers, or hyphens");
  }
  const duplicate = db.prepare("SELECT id FROM mcp_servers WHERE name = ? AND id != ?").get(name, existing?.id ?? "") as { id: string } | undefined;
  if (duplicate) throw new McpConfigError("an MCP server with that name already exists");

  const url = assertFetchableUrl(requiredString(input.url, "url", 2000));
  if (url.search) throw new McpConfigError("MCP URL cannot include a query");
  const authType = oneOf(input.authType, AUTH_TYPES, "auth type");
  const clientId = optionalString(input.clientId, 200);
  const scopes = optionalString(input.scopes, 500);
  if (scopes && !/^[\x21-\x7E]+(?: [\x21-\x7E]+)*$/.test(scopes)) {
    throw new McpConfigError("scopes must be space-separated tokens");
  }
  const issuerInput = optionalString(input.issuer, 2000);
  const issuer = issuerInput ? normalizeIssuer(issuerInput) : "";
  const algorithm = oneOf(input.algorithm ?? existing?.algorithm ?? "RS256", JWT_ALGS, "algorithm");
  const approval = oneOf(input.approval ?? "writes", APPROVAL_MODES, "approval");
  const logLevelInput = optionalString(input.logLevel, 20);
  const logLevel = logLevelInput ? oneOf(logLevelInput, LOG_LEVELS, "log level") : "";
  const features = mergeFeatures(input.features);
  const capabilities = mergeCapabilities(input.capabilities);
  if (capabilities.samplingTools) capabilities.sampling = true;
  const roots = parseRoots(input.roots);
  if ((authType === "oauth" || authType === "client_credentials" || authType === "private_key_jwt") && !clientId) {
    throw new McpConfigError("client id is required for this auth type");
  }
  if ((authType === "client_credentials" || authType === "private_key_jwt") && !issuer) {
    throw new McpConfigError("issuer is required for this auth type");
  }

  const prior = existing?.secretsMaterial ?? { token: "", clientSecret: "", privateKeyPem: "" };
  const secrets: McpSecrets = {
    token: secretValue(input.token, prior.token, 8192),
    clientSecret: secretValue(input.clientSecret, prior.clientSecret, 8192),
    privateKeyPem: secretValue(input.privateKeyPem, prior.privateKeyPem, 16_384),
  };
  if (authType !== "bearer") secrets.token = "";
  if (authType !== "oauth" && authType !== "client_credentials") secrets.clientSecret = "";
  if (authType !== "private_key_jwt") secrets.privateKeyPem = "";
  if (authType === "bearer" && !secrets.token) throw new McpConfigError("bearer token is required");
  if (authType === "client_credentials" && !secrets.clientSecret) throw new McpConfigError("client secret is required");
  if (authType === "private_key_jwt") {
    if (!secrets.privateKeyPem.includes("PRIVATE KEY")) throw new McpConfigError("private key PEM is required");
  }
  if (secrets.token && /[\r\n]/.test(secrets.token)) throw new McpConfigError("bearer token is invalid");

  const id = existing?.id ?? randomUUID();
  const now = nowIso();
  const identityChanged = !existing || existing.url !== url.href || existing.authType !== authType
    || existing.issuer !== issuer || existing.clientId !== clientId;
  db.prepare(
    `INSERT INTO mcp_servers
      (id, name, url, enabled, auth_type, client_id, scopes, issuer, algorithm, approval, log_level,
       features_json, capabilities_json, roots_json, discovered_json, last_error, last_checked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name, url = excluded.url, enabled = excluded.enabled, auth_type = excluded.auth_type,
       client_id = excluded.client_id, scopes = excluded.scopes, issuer = excluded.issuer,
       algorithm = excluded.algorithm, approval = excluded.approval, log_level = excluded.log_level,
       features_json = excluded.features_json, capabilities_json = excluded.capabilities_json,
       roots_json = excluded.roots_json, updated_at = excluded.updated_at`,
  ).run(
    id, name, url.href, input.enabled === false ? 0 : 1, authType, clientId, scopes, issuer, algorithm,
    approval, logLevel, JSON.stringify(features), JSON.stringify(capabilities), JSON.stringify(roots),
    existing?.discovered ? JSON.stringify(existing.discovered) : null,
    existing?.lastError ?? null, existing?.lastCheckedAt ?? null,
    existing ? now : now, now,
  );
  db.prepare(
    `INSERT INTO mcp_secrets (server_id, secrets_json) VALUES (?, ?)
     ON CONFLICT(server_id) DO UPDATE SET secrets_json = excluded.secrets_json`,
  ).run(id, JSON.stringify(secrets));
  if (identityChanged) {
    db.prepare("DELETE FROM mcp_tokens WHERE server_id = ?").run(id);
    db.prepare("DELETE FROM mcp_auth_state WHERE server_id = ?").run(id);
  }
  const saved = loadMcpRuntime(db, id);
  if (!saved) throw new McpConfigError("MCP server was not saved");
  return toPublicFromRuntime(saved);
}

export function deleteMcpServer(db: Db, id: string): void {
  const result = db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
  if (result.changes !== 1) throw new McpConfigError("MCP server was not found");
}

export function saveMcpToken(db: Db, serverId: string, token: StoredToken): void {
  db.prepare(
    `INSERT INTO mcp_tokens (server_id, access_token, refresh_token, expires_at, scope, issuer)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_id) DO UPDATE SET
       access_token = excluded.access_token,
       refresh_token = excluded.refresh_token,
       expires_at = excluded.expires_at,
       scope = excluded.scope,
       issuer = excluded.issuer`,
  ).run(serverId, token.accessToken, token.refreshToken ?? null, token.expiresAt ?? null, token.scope, token.issuer);
}

export function clearMcpToken(db: Db, serverId: string): void {
  db.prepare("DELETE FROM mcp_tokens WHERE server_id = ?").run(serverId);
  db.prepare("DELETE FROM mcp_auth_state WHERE server_id = ?").run(serverId);
}

export type PersistedAuth = {
  tokens?: unknown;
  discovery?: unknown;
  verifier?: string;
  oauthState?: string;
  redirectUri?: string;
};

export function readPersistedAuth(db: Db, serverId: string): PersistedAuth {
  const row = db.prepare(
    "SELECT tokens_json, discovery_json, verifier, oauth_state, redirect_uri FROM mcp_auth_state WHERE server_id = ?",
  ).get(serverId) as {
    tokens_json: string | null;
    discovery_json: string | null;
    verifier: string | null;
    oauth_state: string | null;
    redirect_uri: string | null;
  } | undefined;
  if (!row) return {};
  return {
    ...(row.tokens_json ? { tokens: JSON.parse(row.tokens_json) as unknown } : {}),
    ...(row.discovery_json ? { discovery: JSON.parse(row.discovery_json) as unknown } : {}),
    ...(row.verifier ? { verifier: row.verifier } : {}),
    ...(row.oauth_state ? { oauthState: row.oauth_state } : {}),
    ...(row.redirect_uri ? { redirectUri: row.redirect_uri } : {}),
  };
}

export function writePersistedAuth(db: Db, serverId: string, patch: PersistedAuth): void {
  const current = readPersistedAuth(db, serverId);
  const next = { ...current, ...patch };
  db.prepare(
    `INSERT INTO mcp_auth_state (server_id, tokens_json, discovery_json, verifier, oauth_state, redirect_uri)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_id) DO UPDATE SET
       tokens_json = excluded.tokens_json,
       discovery_json = excluded.discovery_json,
       verifier = excluded.verifier,
       oauth_state = excluded.oauth_state,
       redirect_uri = excluded.redirect_uri`,
  ).run(
    serverId,
    next.tokens === undefined ? null : JSON.stringify(next.tokens),
    next.discovery === undefined ? null : JSON.stringify(next.discovery),
    next.verifier ?? null,
    next.oauthState ?? null,
    next.redirectUri ?? null,
  );
}

export function recordMcpStatus(db: Db, id: string, error: string | null, discovered: DiscoveredServer | null): void {
  db.prepare(
    `UPDATE mcp_servers SET last_error = ?, discovered_json = COALESCE(?, discovered_json), last_checked_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(error, discovered ? JSON.stringify(discovered) : null, nowIso(), nowIso(), id);
}

export type OauthState = {
  state: string;
  serverId: string;
  codeVerifier: string;
  issuer: string;
  redirectUri: string;
  resource: string;
  scopes: string;
  tokenEndpoint: string;
  issRequired: boolean;
};

export function saveOauthState(db: Db, state: OauthState): void {
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  db.prepare("DELETE FROM mcp_oauth_states WHERE expires_at <= ?").run(nowIso());
  db.prepare(
    `INSERT INTO mcp_oauth_states
      (state, server_id, code_verifier, issuer, redirect_uri, resource, scopes, token_endpoint, iss_required, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    state.state, state.serverId, state.codeVerifier, state.issuer, state.redirectUri, state.resource,
    state.scopes, state.tokenEndpoint, state.issRequired ? 1 : 0, expires,
  );
}

export function takeOauthState(db: Db, state: string): OauthState | null {
  const row = db.prepare(
    `DELETE FROM mcp_oauth_states WHERE state = ? AND expires_at > ? RETURNING *`,
  ).get(state, nowIso()) as {
    state: string;
    server_id: string;
    code_verifier: string;
    issuer: string;
    redirect_uri: string;
    resource: string;
    scopes: string;
    token_endpoint: string;
    iss_required: number;
  } | undefined;
  if (!row) return null;
  return {
    state: row.state,
    serverId: row.server_id,
    codeVerifier: row.code_verifier,
    issuer: row.issuer,
    redirectUri: row.redirect_uri,
    resource: row.resource,
    scopes: row.scopes,
    tokenEndpoint: row.token_endpoint,
    issRequired: row.iss_required === 1,
  };
}

export type ElicitationField = {
  name: string;
  type: string;
  required: boolean;
  title?: string;
  enumValues?: string[];
};

export type ElicitationRequestView = {
  key: string;
  method: string;
  mode?: string;
  message?: string;
  url?: string;
  prompt?: string;
  fields?: ElicitationField[];
};

export type PublicElicitation = {
  id: string;
  serverId: string;
  serverName: string;
  sessionKey: string;
  createdAt: string;
  error: string | null;
  requests: ElicitationRequestView[];
};

export function createElicitation(db: Db, input: {
  serverId: string;
  inboxId: string;
  sessionKey: string;
  method: string;
  params: Record<string, unknown>;
  manual: Record<string, unknown>;
  auto: Record<string, unknown>;
  requestState?: string;
}): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO mcp_elicitations
      (id, server_id, inbox_id, session_key, method, params_json, manual_json, auto_json, request_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, input.serverId, input.inboxId, input.sessionKey, input.method,
    JSON.stringify(input.params), JSON.stringify(input.manual), JSON.stringify(input.auto),
    input.requestState ?? null,
  );
  return id;
}

export function listPendingElicitations(db: Db): PublicElicitation[] {
  releaseStuckElicitations(db);
  const rows = db.prepare(
    `SELECT e.id, e.server_id, s.name AS server_name, e.session_key, e.created_at, e.error, e.manual_json
     FROM mcp_elicitations e JOIN mcp_servers s ON s.id = e.server_id
     WHERE e.status = 'pending' ORDER BY e.created_at ASC LIMIT 20`,
  ).all() as Array<{
    id: string;
    server_id: string;
    server_name: string;
    session_key: string;
    created_at: string;
    error: string | null;
    manual_json: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    serverId: row.server_id,
    serverName: row.server_name,
    sessionKey: row.session_key,
    createdAt: row.created_at,
    error: row.error,
    requests: viewsFor(parseObject(row.manual_json)),
  }));
}

export function claimElicitation(db: Db, id: string): {
  id: string;
  serverId: string;
  inboxId: string;
  sessionKey: string;
  method: string;
  params: Record<string, unknown>;
  manual: Record<string, unknown>;
  auto: Record<string, unknown>;
  requestState?: string;
} | null {
  releaseStuckElicitations(db);
  const now = nowIso();
  const row = db.prepare(
    `UPDATE mcp_elicitations SET status = 'submitting', updated_at = ?
     WHERE id = ? AND status = 'pending'
     RETURNING *`,
  ).get(now, id) as {
    id: string;
    server_id: string;
    inbox_id: string;
    session_key: string;
    method: string;
    params_json: string;
    manual_json: string;
    auto_json: string;
    request_state: string | null;
  } | undefined;
  if (!row) return null;
  return {
    id: row.id,
    serverId: row.server_id,
    inboxId: row.inbox_id,
    sessionKey: row.session_key,
    method: row.method,
    params: parseObject(row.params_json),
    manual: parseObject(row.manual_json),
    auto: parseObject(row.auto_json),
    ...(row.request_state ? { requestState: row.request_state } : {}),
  };
}

export function restoreElicitation(db: Db, id: string, error: string): void {
  db.prepare(
    `UPDATE mcp_elicitations SET status = 'pending', error = ?, updated_at = ? WHERE id = ? AND status = 'submitting'`,
  ).run(error.slice(0, 300), nowIso(), id);
}

export function reopenElicitation(db: Db, id: string, manual: Record<string, unknown>, auto: Record<string, unknown>, requestState?: string): void {
  db.prepare(
    `UPDATE mcp_elicitations
     SET status = 'pending', manual_json = ?, auto_json = ?, request_state = ?, error = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(JSON.stringify(manual), JSON.stringify(auto), requestState ?? null, nowIso(), id);
}

export function buildInputResponses(manual: Record<string, unknown>, answers: unknown): Record<string, unknown> {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new McpConfigError("answers must be an object");
  }
  const given = answers as Record<string, unknown>;
  const responses: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manual)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new McpConfigError("elicitation request is invalid");
    }
    const request = value as { method?: unknown; params?: unknown };
    const params = request.params && typeof request.params === "object" && !Array.isArray(request.params)
      ? request.params as Record<string, unknown>
      : {};
    const answer = given[key];
    const answerRecord = answer && typeof answer === "object" && !Array.isArray(answer)
      ? answer as Record<string, unknown>
      : {};
    if (request.method === "elicitation/create" && params["mode"] === "url") {
      const action = answerRecord["action"];
      if (action !== "accept" && action !== "decline" && action !== "cancel") {
        throw new McpConfigError("URL elicitation needs accept, decline, or cancel");
      }
      responses[key] = { action };
      continue;
    }
    if (request.method === "elicitation/create") {
      if (answerRecord["action"] === "decline") {
        responses[key] = { action: "decline" };
        continue;
      }
      const content: Record<string, unknown> = {};
      for (const field of fieldsFor(params["requestedSchema"])) {
        const fieldValue = answerRecord[field.name];
        if (fieldValue === undefined || fieldValue === "") {
          if (field.required && field.type !== "boolean") throw new McpConfigError(`${field.name} is required`);
          if (field.type !== "boolean") continue;
        }
        content[field.name] = coerceField(field, fieldValue);
      }
      responses[key] = { action: "accept", content };
      continue;
    }
    if (request.method === "sampling/createMessage") {
      const text = answerRecord["text"];
      if (typeof text !== "string" || !text.trim()) throw new McpConfigError("sampling response is required");
      responses[key] = {
        role: "assistant",
        content: { type: "text", text: text.slice(0, 8000) },
        model: "operator",
        stopReason: "endTurn",
      };
      continue;
    }
    throw new McpConfigError("unsupported elicitation request");
  }
  return responses;
}

function coerceField(field: ElicitationField, value: unknown): unknown {
  if (field.type === "boolean") return value === true || value === "true";
  if (field.type === "number" || field.type === "integer") {
    const number = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(number)) throw new McpConfigError(`${field.name} must be a number`);
    if (field.type === "integer" && !Number.isInteger(number)) throw new McpConfigError(`${field.name} must be an integer`);
    return number;
  }
  if (typeof value !== "string") throw new McpConfigError(`${field.name} must be a string`);
  if (field.enumValues && !field.enumValues.includes(value)) throw new McpConfigError(`${field.name} is not an allowed value`);
  return value.slice(0, 4000);
}

export function finishElicitation(db: Db, id: string, result: unknown): void {
  db.prepare(
    `UPDATE mcp_elicitations SET status = 'done', result_json = ?, error = NULL, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(result), nowIso(), id);
}

function releaseStuckElicitations(db: Db): void {
  const cutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  db.prepare(
    `UPDATE mcp_elicitations SET status = 'pending', updated_at = ? WHERE status = 'submitting' AND updated_at <= ?`,
  ).run(nowIso(), cutoff);
}

function hydrate(db: Db, row: ServerRow): RuntimeMcpServer {
  const secrets = readSecrets(db, row.id);
  const token = readToken(db, row.id);
  return {
    ...toPublic(row, {
      bearer: Boolean(secrets.token),
      clientSecret: Boolean(secrets.clientSecret),
      privateKey: Boolean(secrets.privateKeyPem),
    }, Boolean(token)),
    secretsMaterial: secrets,
    token,
  };
}

function toPublicFromRuntime(server: RuntimeMcpServer): PublicMcpServer {
  const { secretsMaterial: _secrets, token: _token, ...publicServer } = server;
  return publicServer;
}

function toPublic(
  row: ServerRow,
  secrets: PublicMcpServer["secrets"],
  hasToken: boolean,
): PublicMcpServer {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled === 1,
    authType: row.auth_type,
    clientId: row.client_id,
    scopes: row.scopes,
    issuer: row.issuer,
    algorithm: row.algorithm,
    approval: row.approval,
    logLevel: row.log_level as LogLevel | "",
    features: { ...defaultFeatures(), ...parseObject(row.features_json) } as McpFeatures,
    capabilities: { ...defaultCapabilities(), ...parseObject(row.capabilities_json) } as McpCapabilityConfig,
    roots: parseStoredRoots(row.roots_json),
    secrets,
    hasToken,
    discovered: row.discovered_json ? parseObject(row.discovered_json) as DiscoveredServer : null,
    lastError: row.last_error,
    lastCheckedAt: row.last_checked_at,
  };
}

function readSecrets(db: Db, id: string): McpSecrets {
  const row = db.prepare("SELECT secrets_json FROM mcp_secrets WHERE server_id = ?").get(id) as { secrets_json: string } | undefined;
  const parsed = row ? parseObject(row.secrets_json) : {};
  return {
    token: typeof parsed["token"] === "string" ? parsed["token"] : "",
    clientSecret: typeof parsed["clientSecret"] === "string" ? parsed["clientSecret"] : "",
    privateKeyPem: typeof parsed["privateKeyPem"] === "string" ? parsed["privateKeyPem"] : "",
  };
}

function readToken(db: Db, id: string): StoredToken | null {
  const row = db.prepare(
    "SELECT access_token, refresh_token, expires_at, scope, issuer FROM mcp_tokens WHERE server_id = ?",
  ).get(id) as {
    access_token: string;
    refresh_token: string | null;
    expires_at: string | null;
    scope: string;
    issuer: string;
  } | undefined;
  if (!row) return null;
  return {
    accessToken: row.access_token,
    ...(row.refresh_token ? { refreshToken: row.refresh_token } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    scope: row.scope,
    issuer: row.issuer,
  };
}

function viewsFor(manual: Record<string, unknown>): ElicitationRequestView[] {
  const views: ElicitationRequestView[] = [];
  for (const [key, value] of Object.entries(manual)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const request = value as { method?: unknown; params?: unknown };
    const params = request.params && typeof request.params === "object" && !Array.isArray(request.params)
      ? request.params as Record<string, unknown>
      : {};
    const method = typeof request.method === "string" ? request.method : "unknown";
    const view: ElicitationRequestView = { key, method };
    if (typeof params["message"] === "string") view.message = params["message"].slice(0, 1000);
    if (typeof params["mode"] === "string") view.mode = params["mode"];
    if (typeof params["url"] === "string") view.url = params["url"].slice(0, 2000);
    if (method === "elicitation/create" && params["mode"] !== "url") {
      view.fields = fieldsFor(params["requestedSchema"]);
    }
    if (method === "sampling/createMessage") view.prompt = samplingPrompt(params).slice(0, 2000);
    views.push(view);
  }
  return views;
}

function fieldsFor(schema: unknown): ElicitationField[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const properties = (schema as { properties?: unknown }).properties;
  const required = new Set(Array.isArray((schema as { required?: unknown }).required)
    ? ((schema as { required: unknown[] }).required.filter((item) => typeof item === "string") as string[])
    : []);
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  const fields: ElicitationField[] = [];
  for (const [name, value] of Object.entries(properties)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const property = value as Record<string, unknown>;
    const field: ElicitationField = {
      name,
      type: typeof property["type"] === "string" ? property["type"] : "string",
      required: required.has(name),
    };
    if (typeof property["title"] === "string") field.title = property["title"].slice(0, 120);
    if (Array.isArray(property["enum"])) {
      field.enumValues = property["enum"].filter((item): item is string => typeof item === "string").slice(0, 40);
    }
    fields.push(field);
  }
  return fields;
}

function samplingPrompt(params: Record<string, unknown>): string {
  const messages = Array.isArray(params["messages"]) ? params["messages"] : [];
  const bits: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") bits.push(content);
    else if (content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string") {
      bits.push((content as { text: string }).text);
    }
  }
  return bits.join("\n");
}

function parseStoredRoots(raw: string): McpRoot[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const uri = (item as { uri?: unknown }).uri;
      const name = (item as { name?: unknown }).name;
      if (typeof uri !== "string") return [];
      return [{ uri, ...(typeof name === "string" && name ? { name } : {}) }];
    });
  } catch {
    return [];
  }
}

function parseRoots(value: unknown): McpRoot[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new McpConfigError("roots must be a list");
  if (value.length > 20) throw new McpConfigError("root limit is 20");
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new McpConfigError("root is invalid");
    const uri = requiredString((item as { uri?: unknown }).uri, "root URI", 2000);
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new McpConfigError("root URI is invalid");
    }
    if (parsed.protocol !== "file:") assertFetchableUrl(uri);
    const name = optionalString((item as { name?: unknown }).name, 80);
    return name ? { uri, name } : { uri };
  });
}

function mergeFeatures(value: unknown): McpFeatures {
  const features = defaultFeatures();
  if (value === undefined) return features;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new McpConfigError("features are invalid");
  const record = value as Record<string, unknown>;
  if ("tools" in record) features.tools = record["tools"] === true;
  if ("resources" in record) features.resources = record["resources"] === true;
  if ("prompts" in record) features.prompts = record["prompts"] === true;
  return features;
}

function mergeCapabilities(value: unknown): McpCapabilityConfig {
  const capabilities = defaultCapabilities();
  if (value === undefined) return capabilities;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new McpConfigError("capabilities are invalid");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(capabilities) as Array<keyof McpCapabilityConfig>) {
    if (key in record) capabilities[key] = record[key] === true;
  }
  return capabilities;
}

function normalizeIssuer(raw: string): string {
  const url = assertFetchableUrl(raw);
  if (url.search) throw new McpConfigError("issuer cannot include a query");
  if (url.pathname === "/" && !raw.endsWith("/") && url.href === `${raw}/`) return raw;
  return url.href;
}

function secretValue(value: unknown, prior: string, max: number): string {
  if (value === undefined || value === "") return prior;
  if (typeof value !== "string") throw new McpConfigError("secret must be a string");
  if (value.length > max) throw new McpConfigError("secret is too long");
  return value;
}

function requiredString(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new McpConfigError(`${label} is required`);
  if (value.trim().length > max) throw new McpConfigError(`${label} is too long`);
  return value.trim();
}

function optionalString(value: unknown, max: number): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw new McpConfigError("expected a string");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new McpConfigError("value is too long");
  return trimmed;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw new McpConfigError(`${label} is invalid`);
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}
