import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type Db, nowIso } from "../core/db.js";
import type {
  DiscoveredServer,
  ElicitationField,
  ElicitationRequestView,
  PublicElicitation,
  PublicMcpServer,
} from "../http/ui/types.js";
import { openText, sealText } from "../vault/seal.js";
import {
  asRecord,
  isRecord,
  isStringArray,
  parseJsonObject,
  recordOrEmpty,
  stringField,
  tryParseJson,
  type JsonObject,
} from "../util/json.js";
import {
  APPROVAL_MODES,
  AUTH_TYPES,
  assertFetchableUrl,
  defaultCapabilities,
  defaultFeatures,
  JWT_ALGS,
  LOG_LEVELS,
  McpConfigError,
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

/** What a server said about itself the last time it was reached; read back from a JSON column. */
const discoveredServerSchema: z.ZodType<DiscoveredServer> = z.object({
  protocolVersion: z.string(),
  supportedVersions: z.array(z.string()),
  server: z.object({ name: z.string().optional(), version: z.string().optional() }).optional(),
  capabilities: z.array(z.string()),
  instructions: z.string().optional(),
  toolCount: z.number().optional(),
});

export type { DiscoveredServer, PublicMcpServer };

export type RuntimeMcpServer = PublicMcpServer & {
  secretsMaterial: McpSecrets;
  token: StoredToken | null;
};

/**
 * A server as the dashboard posts it. Nothing here has been checked yet:
 * saveMcpServer validates every field, so any JSON object is a valid input.
 */
export type SaveMcpServerInput = {
  id?: unknown;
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
  auth_type: string;
  client_id: string;
  scopes: string;
  issuer: string;
  algorithm: string;
  approval: string;
  log_level: string;
  features_json: string;
  capabilities_json: string;
  roots_json: string;
  discovered_json: string | null;
  last_error: string | null;
  last_checked_at: string | null;
};

const MAX_SERVERS = 20;

const PUBLIC_COLUMNS = `id, name, url, enabled, auth_type, client_id, scopes, issuer, algorithm,
  approval, log_level, features_json, capabilities_json, roots_json, discovered_json,
  last_error, last_checked_at`;

type SecretFlags = { has_bearer: number; has_secret: number; has_key: number; has_token: number };

export function listMcpServers(db: Db): PublicMcpServer[] {
  const rows = db
    .query<ServerRow & SecretFlags, []>(
      `SELECT ${PUBLIC_COLUMNS},
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.token') != '') AS has_bearer,
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.clientSecret') != '') AS has_secret,
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.privateKeyPem') != '') AS has_key,
       EXISTS(SELECT 1 FROM mcp_tokens WHERE server_id = mcp_servers.id) AS has_token
     FROM mcp_servers ORDER BY name`,
    )
    .all();
  return rows.map((row) =>
    toPublic(
      row,
      {
        bearer: row.has_bearer === 1,
        clientSecret: row.has_secret === 1,
        privateKey: row.has_key === 1,
      },
      row.has_token === 1,
    ),
  );
}

export function loadMcpRuntime(db: Db, id: string): RuntimeMcpServer | null {
  const row = db.query<ServerRow, [string]>(`SELECT ${PUBLIC_COLUMNS} FROM mcp_servers WHERE id = ?`).get(id);
  if (!row) return null;
  return hydrate(db, row);
}

export function loadMcpRuntimeByName(db: Db, name: string): RuntimeMcpServer | null {
  const row = db.query<ServerRow, [string]>(`SELECT ${PUBLIC_COLUMNS} FROM mcp_servers WHERE name = ?`).get(name);
  if (!row) return null;
  return hydrate(db, row);
}

export function listEnabledRuntime(db: Db): RuntimeMcpServer[] {
  const rows = db
    .query<ServerRow, []>(`SELECT ${PUBLIC_COLUMNS} FROM mcp_servers WHERE enabled = 1 ORDER BY name`)
    .all();
  return rows.map((row) => hydrate(db, row));
}

/** Whether a sign-in made with one version of a server's settings is also good for the other. */
export function sameSignIn(a: SignInSettings, b: SignInSettings): boolean {
  return a.url === b.url && a.authType === b.authType && a.issuer === b.issuer && a.clientId === b.clientId;
}

type SignInSettings = Pick<PublicMcpServer, "url" | "authType" | "issuer" | "clientId">;

/** The settings an operator gives, checked and in the form they are stored in. */
type ServerSettings = {
  name: string;
  url: URL;
  authType: PublicMcpServer["authType"];
  clientId: string;
  scopes: string;
  issuer: string;
  algorithm: PublicMcpServer["algorithm"];
  approval: PublicMcpServer["approval"];
  logLevel: PublicMcpServer["logLevel"];
  features: PublicMcpServer["features"];
  capabilities: PublicMcpServer["capabilities"];
  roots: PublicMcpServer["roots"];
};

export function saveMcpServer(db: Db, input: SaveMcpServerInput): PublicMcpServer {
  const existing = typeof input.id === "string" && input.id ? loadMcpRuntime(db, input.id) : null;
  if (input.id !== undefined && input.id !== "" && !existing) throw new McpConfigError("MCP server was not found");
  if (!existing) {
    const count = db.query<{ n: number }, []>("SELECT count(*) AS n FROM mcp_servers").get();
    if ((count?.n ?? 0) >= MAX_SERVERS) throw new McpConfigError(`MCP server limit is ${MAX_SERVERS}`);
  }
  const name = checkName(db, input.name, existing?.id);
  const settings = checkSettings(input, name, existing);
  const secrets = checkSecrets(input, settings, existing);
  const id = existing?.id ?? randomUUID();
  writeServer(db, id, { ...settings, enabled: input.enabled !== false }, secrets, existing);
  const saved = loadMcpRuntime(db, id);
  if (!saved) throw new McpConfigError("MCP server was not saved");
  return toPublicFromRuntime(saved);
}

function checkName(db: Db, input: unknown, id: string | undefined): string {
  const name = requiredString(input, "name", 32);
  if (!/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(name)) {
    throw new McpConfigError("name must start with a letter and use letters, numbers, or hyphens");
  }
  const duplicate = db
    .query<{ id: string }, [string, string]>("SELECT id FROM mcp_servers WHERE name = ? AND id != ?")
    .get(name, id ?? "");
  if (duplicate) throw new McpConfigError("an MCP server with that name already exists");
  return name;
}

function checkSettings(input: SaveMcpServerInput, name: string, existing: RuntimeMcpServer | null): ServerSettings {
  const url = assertFetchableUrl(requiredString(input.url, "url", 2000));
  if (url.search) throw new McpConfigError("Address: leave out the part after ?");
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
  return {
    name,
    url,
    authType,
    clientId,
    scopes,
    issuer,
    algorithm,
    approval,
    logLevel,
    features,
    capabilities,
    roots,
  };
}

/** The credentials for the chosen auth type: new ones, or the stored ones where they still belong to this server. */
function checkSecrets(
  input: SaveMcpServerInput,
  { url, authType, issuer }: ServerSettings,
  existing: RuntimeMcpServer | null,
): McpSecrets {
  const prior = existing?.secretsMaterial ?? { token: "", clientSecret: "", privateKeyPem: "" };
  const secrets: McpSecrets = {
    token: secretValue(input.token, prior.token, 8192),
    clientSecret: secretValue(input.clientSecret, prior.clientSecret, 8192),
    privateKeyPem: secretValue(input.privateKeyPem, prior.privateKeyPem, 16_384),
  };
  if (authType !== "bearer") secrets.token = "";
  if (authType !== "oauth" && authType !== "client_credentials") secrets.clientSecret = "";
  if (authType !== "private_key_jwt") secrets.privateKeyPem = "";
  if (existing && new URL(existing.url).origin !== url.origin) {
    // A stored credential was given for one address; it must not go to another unseen.
    if (secrets.token && !input.token) throw new McpConfigError("the server's address changed: enter the token again");
    // A client secret goes to the issuer, so it may stay while that is named and the same.
    if (secrets.clientSecret && !input.clientSecret && !(issuer && issuer === existing.issuer)) {
      throw new McpConfigError("the server's address changed: enter the client secret again");
    }
  }
  if (authType === "bearer" && !secrets.token) throw new McpConfigError("bearer token is required");
  if (authType === "client_credentials" && !secrets.clientSecret) throw new McpConfigError("client secret is required");
  if (authType === "private_key_jwt") {
    if (!secrets.privateKeyPem.includes("PRIVATE KEY")) throw new McpConfigError("private key PEM is required");
  }
  if (secrets.token && /[\r\n]/.test(secrets.token)) throw new McpConfigError("bearer token is invalid");
  return secrets;
}

function writeServer(
  db: Db,
  id: string,
  server: ServerSettings & { enabled: boolean },
  secrets: McpSecrets,
  existing: RuntimeMcpServer | null,
): void {
  const now = nowIso();
  const identityChanged = !existing || !sameSignIn(existing, { ...server, url: server.url.href });
  db.query(
    `INSERT INTO mcp_servers
      (id, name, url, enabled, auth_type, client_id, scopes, issuer, algorithm, approval, log_level,
       features_json, capabilities_json, roots_json, discovered_json, last_error, last_checked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name, url = excluded.url, enabled = excluded.enabled, auth_type = excluded.auth_type,
       client_id = excluded.client_id, scopes = excluded.scopes, issuer = excluded.issuer,
       algorithm = excluded.algorithm, approval = excluded.approval, log_level = excluded.log_level,
       features_json = excluded.features_json, capabilities_json = excluded.capabilities_json,
       roots_json = excluded.roots_json, discovered_json = excluded.discovered_json, last_error = excluded.last_error,
       last_checked_at = excluded.last_checked_at, updated_at = excluded.updated_at`,
  ).run(
    id,
    server.name,
    server.url.href,
    server.enabled ? 1 : 0,
    server.authType,
    server.clientId,
    server.scopes,
    server.issuer,
    server.algorithm,
    server.approval,
    server.logLevel,
    JSON.stringify(server.features),
    JSON.stringify(server.capabilities),
    JSON.stringify(server.roots),
    // What the last check found holds only for the settings it was made with.
    existing?.discovered && !identityChanged ? JSON.stringify(existing.discovered) : null,
    identityChanged ? null : existing.lastError,
    identityChanged ? null : existing.lastCheckedAt,
    now,
    now,
  );
  db.query(
    `INSERT INTO mcp_secrets (server_id, secrets_json) VALUES (?, ?)
     ON CONFLICT(server_id) DO UPDATE SET secrets_json = excluded.secrets_json`,
  ).run(id, JSON.stringify(sealSecrets(db, id, secrets)));
  if (identityChanged) {
    db.query("DELETE FROM mcp_tokens WHERE server_id = ?").run(id);
    db.query("DELETE FROM mcp_auth_state WHERE server_id = ?").run(id);
  }
}

export function deleteMcpServer(db: Db, id: string): void {
  const result = db.query("DELETE FROM mcp_servers WHERE id = ?").run(id);
  if (result.changes !== 1) throw new McpConfigError("MCP server was not found");
}

export function saveMcpToken(db: Db, serverId: string, token: StoredToken): void {
  db.query(
    `INSERT INTO mcp_tokens (server_id, access_token, refresh_token, expires_at, scope, issuer)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_id) DO UPDATE SET
       access_token = excluded.access_token,
       refresh_token = excluded.refresh_token,
       expires_at = excluded.expires_at,
       scope = excluded.scope,
       issuer = excluded.issuer`,
  ).run(
    serverId,
    sealText(db, sealContext(serverId, "accessToken"), token.accessToken),
    token.refreshToken ? sealText(db, sealContext(serverId, "refreshToken"), token.refreshToken) : null,
    token.expiresAt ?? null,
    token.scope,
    token.issuer,
  );
}

export type PersistedAuth = {
  tokens?: unknown;
  discovery?: unknown;
  verifier?: string;
  oauthState?: string;
  redirectUri?: string;
};

export function readPersistedAuth(db: Db, serverId: string): PersistedAuth {
  const row = db
    .query<
      {
        tokens_json: string | null;
        discovery_json: string | null;
        verifier: string | null;
        oauth_state: string | null;
        redirect_uri: string | null;
      },
      [string]
    >("SELECT tokens_json, discovery_json, verifier, oauth_state, redirect_uri FROM mcp_auth_state WHERE server_id = ?")
    .get(serverId);
  if (!row) return {};
  // A corrupt column reads as absent, which sends the operator back through sign-in.
  const tokensText = row.tokens_json ? openText(db, sealContext(serverId, "tokens"), row.tokens_json) : "";
  const tokens = tokensText ? tryParseJson(tokensText) : undefined;
  const verifier = row.verifier ? openText(db, sealContext(serverId, "verifier"), row.verifier) : "";
  const discovery = row.discovery_json ? tryParseJson(row.discovery_json) : undefined;
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(discovery !== undefined ? { discovery } : {}),
    ...(verifier ? { verifier } : {}),
    ...(row.oauth_state ? { oauthState: row.oauth_state } : {}),
    ...(row.redirect_uri ? { redirectUri: row.redirect_uri } : {}),
  };
}

export function writePersistedAuth(db: Db, serverId: string, patch: PersistedAuth): void {
  const current = readPersistedAuth(db, serverId);
  const next = { ...current, ...patch };
  db.query(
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
    next.tokens === undefined ? null : sealText(db, sealContext(serverId, "tokens"), JSON.stringify(next.tokens)),
    next.discovery === undefined ? null : JSON.stringify(next.discovery),
    next.verifier ? sealText(db, sealContext(serverId, "verifier"), next.verifier) : null,
    next.oauthState ?? null,
    next.redirectUri ?? null,
  );
}

export function recordMcpStatus(db: Db, id: string, error: string | null, discovered: DiscoveredServer | null): void {
  db.query(
    `UPDATE mcp_servers SET last_error = ?, discovered_json = COALESCE(?, discovered_json), last_checked_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(error, discovered ? JSON.stringify(discovered) : null, nowIso(), nowIso(), id);
}

export type { ElicitationField, ElicitationRequestView, PublicElicitation };

export function createElicitation(
  db: Db,
  input: {
    serverId: string;
    inboxId: string;
    sessionKey: string;
    method: string;
    params: JsonObject;
    manual: JsonObject;
    auto: JsonObject;
    requestState?: string;
  },
): string {
  const id = randomUUID();
  db.query(
    `INSERT INTO mcp_elicitations
      (id, server_id, inbox_id, session_key, method, params_json, manual_json, auto_json, request_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.serverId,
    input.inboxId,
    input.sessionKey,
    input.method,
    JSON.stringify(input.params),
    JSON.stringify(input.manual),
    JSON.stringify(input.auto),
    input.requestState ?? null,
  );
  return id;
}

export function listPendingElicitations(db: Db): PublicElicitation[] {
  releaseStuckElicitations(db);
  const rows = db
    .query<
      {
        id: string;
        server_id: string;
        server_name: string;
        session_key: string;
        created_at: string;
        error: string | null;
        manual_json: string;
      },
      []
    >(
      `SELECT e.id, e.server_id, s.name AS server_name, e.session_key, e.created_at, e.error, e.manual_json
     FROM mcp_elicitations e JOIN mcp_servers s ON s.id = e.server_id
     WHERE e.status = 'pending' ORDER BY e.created_at ASC LIMIT 20`,
    )
    .all();
  return rows.map((row) => ({
    id: row.id,
    serverId: row.server_id,
    serverName: row.server_name,
    sessionKey: row.session_key,
    createdAt: row.created_at,
    error: row.error,
    requests: viewsFor(parseJsonObject(row.manual_json)),
  }));
}

export function claimElicitation(
  db: Db,
  id: string,
): {
  id: string;
  serverId: string;
  inboxId: string;
  sessionKey: string;
  method: string;
  params: JsonObject;
  manual: JsonObject;
  auto: JsonObject;
  requestState?: string;
} | null {
  releaseStuckElicitations(db);
  const now = nowIso();
  const row = db
    .query<
      {
        id: string;
        server_id: string;
        inbox_id: string;
        session_key: string;
        method: string;
        params_json: string;
        manual_json: string;
        auto_json: string;
        request_state: string | null;
      },
      [string, string]
    >(
      `UPDATE mcp_elicitations SET status = 'submitting', updated_at = ?
     WHERE id = ? AND status = 'pending'
     RETURNING *`,
    )
    .get(now, id);
  if (!row) return null;
  return {
    id: row.id,
    serverId: row.server_id,
    inboxId: row.inbox_id,
    sessionKey: row.session_key,
    method: row.method,
    params: parseJsonObject(row.params_json),
    manual: parseJsonObject(row.manual_json),
    auto: parseJsonObject(row.auto_json),
    ...(row.request_state ? { requestState: row.request_state } : {}),
  };
}

export function restoreElicitation(db: Db, id: string, error: string): void {
  db.query(
    `UPDATE mcp_elicitations SET status = 'pending', error = ?, updated_at = ? WHERE id = ? AND status = 'submitting'`,
  ).run(error.slice(0, 300), nowIso(), id);
}

/** Nobody waits for the answer any more, so the operator is not asked for it either. */
export function closeElicitation(db: Db, id: string, reason: string): void {
  db.query(
    `UPDATE mcp_elicitations SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending','submitting')`,
  ).run(reason.slice(0, 300), nowIso(), id);
}

export function buildInputResponses(manual: JsonObject, answers: unknown): JsonObject {
  if (!isRecord(answers)) throw new McpConfigError("answers must be an object");
  const responses: JsonObject = {};
  for (const [key, request] of Object.entries(manual)) {
    if (!isRecord(request)) throw new McpConfigError("elicitation request is invalid");
    const { method, params: rawParams } = request;
    const { mode, requestedSchema } = recordOrEmpty(rawParams);
    const answerRecord = recordOrEmpty(answers[key]);
    const { action, text } = answerRecord;
    if (method === "elicitation/create" && mode === "url") {
      if (action !== "accept" && action !== "decline" && action !== "cancel") {
        throw new McpConfigError("URL elicitation needs accept, decline, or cancel");
      }
      responses[key] = { action };
      continue;
    }
    if (method === "elicitation/create") {
      if (action === "decline" || action === "cancel") {
        responses[key] = { action };
        continue;
      }
      const content: JsonObject = {};
      for (const field of fieldsFor(requestedSchema)) {
        const fieldValue = answerRecord[field.name];
        if (fieldValue === undefined || fieldValue === "" || (Array.isArray(fieldValue) && fieldValue.length === 0)) {
          if (field.required && field.type !== "boolean") throw new McpConfigError(`${field.name} is required`);
          // An unticked box that the server did not require is no answer, not "no".
          if (!field.required) continue;
        }
        content[field.name] = coerceField(field, fieldValue);
      }
      responses[key] = { action: "accept", content };
      continue;
    }
    if (method === "sampling/createMessage") {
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
    if (field.type === "integer" && !Number.isInteger(number))
      throw new McpConfigError(`${field.name} must be an integer`);
    return number;
  }
  if (field.multiple) {
    if (!isStringArray(value)) throw new McpConfigError(`${field.name} must be a list`);
    if (field.enumValues && !value.every((item) => field.enumValues?.includes(item)))
      throw new McpConfigError(`${field.name} has a value that is not allowed`);
    return value;
  }
  if (typeof value !== "string") throw new McpConfigError(`${field.name} must be a string`);
  if (field.enumValues && !field.enumValues.includes(value))
    throw new McpConfigError(`${field.name} is not an allowed value`);
  return value.slice(0, 4000);
}

export function finishElicitation(db: Db, id: string, result: unknown): void {
  db.query(
    `UPDATE mcp_elicitations SET status = 'done', result_json = ?, error = NULL, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(result), nowIso(), id);
}

function releaseStuckElicitations(db: Db): void {
  const cutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  db.query(
    `UPDATE mcp_elicitations SET status = 'pending', updated_at = ? WHERE status = 'submitting' AND updated_at <= ?`,
  ).run(nowIso(), cutoff);
}

function hydrate(db: Db, row: ServerRow): RuntimeMcpServer {
  const secrets = readSecrets(db, row.id);
  const token = readToken(db, row.id);
  return {
    ...toPublic(
      row,
      {
        bearer: Boolean(secrets.token),
        clientSecret: Boolean(secrets.clientSecret),
        privateKey: Boolean(secrets.privateKeyPem),
      },
      Boolean(token),
    ),
    secretsMaterial: secrets,
    token,
  };
}

function toPublicFromRuntime(server: RuntimeMcpServer): PublicMcpServer {
  const { secretsMaterial: _secrets, token: _token, ...publicServer } = server;
  return publicServer;
}

function toPublic(row: ServerRow, secrets: PublicMcpServer["secrets"], hasToken: boolean): PublicMcpServer {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled === 1,
    authType: stored(row.auth_type, AUTH_TYPES, "none"),
    clientId: row.client_id,
    scopes: row.scopes,
    issuer: row.issuer,
    algorithm: stored(row.algorithm, JWT_ALGS, "RS256"),
    // A value this version does not know falls back to the most careful mode.
    approval: stored(row.approval, APPROVAL_MODES, "always"),
    logLevel: row.log_level === "" ? "" : stored<LogLevel | "">(row.log_level, LOG_LEVELS, ""),
    features: mergeFeatures(parseJsonObject(row.features_json)),
    capabilities: mergeCapabilities(parseJsonObject(row.capabilities_json)),
    roots: parseStoredRoots(row.roots_json),
    secrets,
    hasToken,
    discovered: readDiscovered(row.discovered_json),
    lastError: row.last_error,
    lastCheckedAt: row.last_checked_at,
  };
}

function readSecrets(db: Db, id: string): McpSecrets {
  const row = db
    .query<{ secrets_json: string }, [string]>("SELECT secrets_json FROM mcp_secrets WHERE server_id = ?")
    .get(id);
  const parsed = row ? parseJsonObject(row.secrets_json) : {};
  return {
    token: openText(db, sealContext(id, "token"), stringField(parsed, "token") ?? ""),
    clientSecret: openText(db, sealContext(id, "clientSecret"), stringField(parsed, "clientSecret") ?? ""),
    privateKeyPem: openText(db, sealContext(id, "privateKeyPem"), stringField(parsed, "privateKeyPem") ?? ""),
  };
}

function sealContext(serverId: string, field: string): string {
  return `mcp:${serverId}:${field}`;
}

/** Each value is sealed on its own, so listing servers can tell which are set without the key. */
function sealSecrets(db: Db, id: string, secrets: McpSecrets): McpSecrets {
  return {
    token: sealText(db, sealContext(id, "token"), secrets.token),
    clientSecret: sealText(db, sealContext(id, "clientSecret"), secrets.clientSecret),
    privateKeyPem: sealText(db, sealContext(id, "privateKeyPem"), secrets.privateKeyPem),
  };
}

function readToken(db: Db, id: string): StoredToken | null {
  const row = db
    .query<
      {
        access_token: string;
        refresh_token: string | null;
        expires_at: string | null;
        scope: string;
        issuer: string;
      },
      [string]
    >("SELECT access_token, refresh_token, expires_at, scope, issuer FROM mcp_tokens WHERE server_id = ?")
    .get(id);
  if (!row) return null;
  const accessToken = openText(db, sealContext(id, "accessToken"), row.access_token);
  if (!accessToken) return null;
  const refreshToken = row.refresh_token ? openText(db, sealContext(id, "refreshToken"), row.refresh_token) : "";
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    scope: row.scope,
    issuer: row.issuer,
  };
}

export function viewsFor(manual: JsonObject): ElicitationRequestView[] {
  const views: ElicitationRequestView[] = [];
  for (const [key, request] of Object.entries(manual)) {
    if (!isRecord(request)) continue;
    const { params: rawParams } = request;
    const params = recordOrEmpty(rawParams);
    const { requestedSchema } = params;
    const method = stringField(request, "method") ?? "unknown";
    const message = stringField(params, "message");
    const mode = stringField(params, "mode");
    const url = stringField(params, "url");
    const view: ElicitationRequestView = { key, method };
    if (message !== undefined) view.message = message.slice(0, 1000);
    if (mode !== undefined) view.mode = mode;
    if (url !== undefined) view.url = url.slice(0, 2000);
    if (method === "elicitation/create" && mode !== "url") view.fields = fieldsFor(requestedSchema);
    if (method === "sampling/createMessage") view.prompt = samplingPrompt(params).slice(0, 2000);
    views.push(view);
  }
  return views;
}

const MAX_CHOICES = 40;

/** The values a field allows: a plain `enum`, perhaps with `enumNames`, or titled `oneOf` / `anyOf` entries. */
function choicesOf(schema: JsonObject): Pick<ElicitationField, "enumValues" | "enumTitles"> {
  const { enum: allowed, enumNames: names, oneOf: single, anyOf: several } = schema;
  const titled = Array.isArray(single) ? single : several;
  const all = Array.isArray(allowed)
    ? allowed.map((value: unknown, at) => ({ value, title: Array.isArray(names) ? (names[at] as unknown) : undefined }))
    : Array.isArray(titled)
      ? titled.map((item) => ({ value: recordOrEmpty(item)["const"], title: recordOrEmpty(item)["title"] }))
      : undefined;
  if (!all) return {};
  const choices = all
    .flatMap(({ value, title }) =>
      typeof value === "string" ? [{ value, title: typeof title === "string" ? title.slice(0, 120) : value }] : [],
    )
    .slice(0, MAX_CHOICES);
  return {
    enumValues: choices.map((choice) => choice.value),
    ...(choices.some((choice) => choice.title !== choice.value)
      ? { enumTitles: choices.map((choice) => choice.title) }
      : {}),
  };
}

function fieldsFor(schema: unknown): ElicitationField[] {
  const { properties, required: requiredNames } = recordOrEmpty(schema);
  if (!isRecord(properties)) return [];
  const required = new Set(
    Array.isArray(requiredNames) ? requiredNames.filter((item): item is string => typeof item === "string") : [],
  );
  const fields: ElicitationField[] = [];
  for (const [name, property] of Object.entries(properties)) {
    if (!isRecord(property)) continue;
    const title = stringField(property, "title");
    const multiple = stringField(property, "type") === "array";
    const choices = choicesOf(multiple ? recordOrEmpty(property["items"]) : property);
    fields.push({
      name,
      type: stringField(property, "type") ?? "string",
      required: required.has(name),
      ...(title !== undefined ? { title: title.slice(0, 120) } : {}),
      ...choices,
      ...(multiple ? { multiple } : {}),
    });
  }
  return fields;
}

function samplingPrompt(params: JsonObject): string {
  const { messages } = params;
  const bits: string[] = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const { content } = recordOrEmpty(message);
    const text = typeof content === "string" ? content : stringField(recordOrEmpty(content), "text");
    if (text !== undefined) bits.push(text);
  }
  return bits.join("\n");
}

function readDiscovered(raw: string | null): DiscoveredServer | null {
  if (!raw) return null;
  const parsed = discoveredServerSchema.safeParse(tryParseJson(raw));
  return parsed.success ? parsed.data : null;
}

function parseStoredRoots(raw: string): McpRoot[] {
  const parsed = tryParseJson(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item: unknown): McpRoot[] => {
    const record = asRecord(item);
    const uri = record ? stringField(record, "uri") : undefined;
    if (!record || uri === undefined) return [];
    const name = stringField(record, "name");
    return [name ? { uri, name } : { uri }];
  });
}

function parseRoots(value: unknown): McpRoot[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new McpConfigError("roots must be a list");
  if (value.length > 20) throw new McpConfigError("Folders: at most 20");
  return value.map((item: unknown): McpRoot => {
    if (!isRecord(item)) throw new McpConfigError("root is invalid");
    const { uri: rawUri, name: rawName } = item;
    const uri = requiredString(rawUri, "Folders: an address", 2000);
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new McpConfigError("Folders: each line starts with file://");
    }
    if (parsed.protocol !== "file:") assertFetchableUrl(uri);
    const name = optionalString(rawName, 80);
    return name ? { uri, name } : { uri };
  });
}

const FEATURE_KEYS = ["tools", "resources", "prompts"] as const satisfies ReadonlyArray<keyof McpFeatures>;
const CAPABILITY_KEYS = [
  "elicitationForm",
  "elicitationUrl",
  "roots",
  "sampling",
  "samplingTools",
] as const satisfies ReadonlyArray<keyof McpCapabilityConfig>;

/** Overlay the flags that are present on the defaults; only a literal `true` switches one on. */
function mergeFlags<T extends Record<K, boolean>, K extends string>(
  defaults: T,
  keys: readonly K[],
  value: unknown,
  label: string,
): T {
  if (value === undefined) return defaults;
  if (!isRecord(value)) throw new McpConfigError(`${label} are invalid`);
  const flags: Record<string, boolean> = { ...defaults };
  for (const key of keys) {
    if (key in value) flags[key] = value[key] === true;
  }
  return { ...defaults, ...flags };
}

function mergeFeatures(value: unknown): McpFeatures {
  return mergeFlags(defaultFeatures(), FEATURE_KEYS, value, "features");
}

function mergeCapabilities(value: unknown): McpCapabilityConfig {
  return mergeFlags(defaultCapabilities(), CAPABILITY_KEYS, value, "capabilities");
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

function oneOf<const T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const found = allowed.find((item) => item === value);
  if (found === undefined) throw new McpConfigError(`${label} is invalid`);
  return found;
}

/** A stored enum column: the value when this version knows it, otherwise the fallback. */
function stored<T extends string>(value: string, allowed: readonly T[], fallback: NoInfer<T>): T {
  return allowed.find((item) => item === value) ?? fallback;
}
