import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type Db, nowIso } from "../core/db.js";
import type { AuthType, DiscoveredServer, PublicMcpServer } from "../http/ui/types.js";
import { asRecord, isRecord, parseJsonObject, stringField, tryParseJson } from "../util/json.js";
import { openText, sealText } from "../vault/seal.js";
import {
  APPROVAL_MODES,
  AUTH_TYPES,
  JWT_ALGS,
  LOG_LEVELS,
  type LogLevel,
  type McpCapabilityConfig,
  McpConfigError,
  type McpFeatures,
  type McpRoot,
  assertFetchableUrl,
  defaultCapabilities,
  defaultFeatures,
} from "./protocol.js";

export type McpSecrets = {
  token: string;
  clientSecret: string;
  privateKeyPem: string;
  idpClientSecret: string;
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
  headerName?: unknown;
  clientId?: unknown;
  scopes?: unknown;
  issuer?: unknown;
  idpIssuer?: unknown;
  idpClientId?: unknown;
  algorithm?: unknown;
  approval?: unknown;
  logLevel?: unknown;
  features?: unknown;
  capabilities?: unknown;
  roots?: unknown;
  token?: unknown;
  clientSecret?: unknown;
  privateKeyPem?: unknown;
  idpClientSecret?: unknown;
};

type ServerRow = {
  id: string;
  name: string;
  url: string;
  enabled: number;
  auth_type: string;
  header_name: string;
  client_id: string;
  scopes: string;
  issuer: string;
  idp_issuer: string;
  idp_client_id: string;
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

const PUBLIC_COLUMNS = `id, name, url, enabled, auth_type, header_name, client_id, scopes, issuer, idp_issuer, idp_client_id,
  algorithm, approval, log_level, features_json, capabilities_json, roots_json, discovered_json,
  last_error, last_checked_at`;

type SecretFlags = {
  has_bearer: number;
  has_secret: number;
  has_key: number;
  has_idp_secret: number;
  has_token: number;
  has_idp: number;
};

export function listMcpServers(db: Db): PublicMcpServer[] {
  const rows = db
    .query<ServerRow & SecretFlags, []>(
      `SELECT ${PUBLIC_COLUMNS},
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.token') != '') AS has_bearer,
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.clientSecret') != '') AS has_secret,
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.privateKeyPem') != '') AS has_key,
       EXISTS(SELECT 1 FROM mcp_secrets WHERE server_id = mcp_servers.id AND json_extract(secrets_json, '$.idpClientSecret') != '') AS has_idp_secret,
       EXISTS(SELECT 1 FROM mcp_tokens WHERE server_id = mcp_servers.id) AS has_token,
       EXISTS(SELECT 1 FROM mcp_auth_state WHERE server_id = mcp_servers.id AND idp_tokens_json IS NOT NULL) AS has_idp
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
        idpClientSecret: row.has_idp_secret === 1,
      },
      (row.auth_type === "enterprise" ? row.has_idp : row.has_token) === 1,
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
  return IDENTITY.every((key) => a[key] === b[key]);
}

const IDENTITY = ["url", "authType", "issuer", "clientId", "idpIssuer", "idpClientId"] as const;
type SignInSettings = Pick<PublicMcpServer, (typeof IDENTITY)[number]>;

/** The settings an operator gives, checked and in the form they are stored in. */
type ServerSettings = {
  name: string;
  url: URL;
  authType: PublicMcpServer["authType"];
  headerName: string;
  clientId: string;
  scopes: string;
  issuer: string;
  idpIssuer: string;
  idpClientId: string;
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
  const headerName = authType === "header" ? checkHeaderName(input.headerName) : "";
  const idpInput = authType === "enterprise" ? requiredString(input.idpIssuer, "company sign-in address", 2000) : "";
  const idpIssuer = idpInput ? normalizeIssuer(idpInput) : "";
  const idpClientId =
    authType === "enterprise" ? requiredString(input.idpClientId, "client id at the company sign-in", 200) : "";
  const algorithm = oneOf(input.algorithm ?? existing?.algorithm ?? "RS256", JWT_ALGS, "algorithm");
  const approval = oneOf(input.approval ?? "writes", APPROVAL_MODES, "approval");
  const logLevelInput = optionalString(input.logLevel, 20);
  const logLevel = logLevelInput ? oneOf(logLevelInput, LOG_LEVELS, "log level") : "";
  const features = mergeFeatures(input.features);
  const capabilities = mergeCapabilities(input.capabilities);
  if (capabilities.samplingTools) capabilities.sampling = true;
  const roots = parseRoots(input.roots);
  // OAuth in the browser can do without: the runtime then registers itself.
  const registered = authType === "client_credentials" || authType === "private_key_jwt" || authType === "enterprise";
  if (registered && !clientId) throw new McpConfigError("client id is required for this auth type");
  if (registered && !issuer) throw new McpConfigError("issuer is required for this auth type");
  return {
    name,
    url,
    authType,
    headerName,
    clientId,
    scopes,
    issuer,
    idpIssuer,
    idpClientId,
    algorithm,
    approval,
    logLevel,
    features,
    capabilities,
    roots,
  };
}

/** Headers the client writes itself, or that say how the request travels. */
const OWN_HEADERS =
  /^(accept|accept-.*|connection|content-.*|cookie|expect|forwarded|host|keep-alive|last-event-id|mcp-.*|origin|proxy-.*|sec-.*|te|trailer|transfer-encoding|upgrade|via|x-forwarded-.*)$/i;

function checkHeaderName(value: unknown): string {
  const name = requiredString(value, "header name", 100);
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new McpConfigError("header name is invalid");
  if (OWN_HEADERS.test(name)) throw new McpConfigError(`the ${name} header cannot carry a key`);
  return name;
}

const NO_SECRETS: McpSecrets = { token: "", clientSecret: "", privateKeyPem: "", idpClientSecret: "" };

const SECRET_FIELDS = ["token", "clientSecret", "privateKeyPem", "idpClientSecret"] as const;
/** What each auth type keeps. The rest is dropped when a server changes its type. */
const SECRETS_OF: Record<AuthType, readonly (typeof SECRET_FIELDS)[number][]> = {
  none: [],
  bearer: ["token"],
  header: ["token"],
  oauth: ["clientSecret"],
  client_credentials: ["clientSecret"],
  private_key_jwt: ["privateKeyPem"],
  enterprise: ["clientSecret", "idpClientSecret"],
};

/** The credentials for the chosen auth type: new ones, or the stored ones where they still belong to this server. */
function checkSecrets(
  input: SaveMcpServerInput,
  { url, authType, issuer, idpIssuer }: ServerSettings,
  existing: RuntimeMcpServer | null,
): McpSecrets {
  const prior = existing?.secretsMaterial ?? NO_SECRETS;
  const secrets: McpSecrets = {
    token: secretValue(input.token, prior.token, 8192),
    clientSecret: secretValue(input.clientSecret, prior.clientSecret, 8192),
    privateKeyPem: secretValue(input.privateKeyPem, prior.privateKeyPem, 16_384),
    idpClientSecret: secretValue(input.idpClientSecret, prior.idpClientSecret, 8192),
  };
  for (const field of SECRET_FIELDS) if (!SECRETS_OF[authType].includes(field)) secrets[field] = "";
  if (secrets.idpClientSecret && !input.idpClientSecret && existing && existing.idpIssuer !== idpIssuer)
    throw new McpConfigError("the company sign-in changed: enter its client secret again");
  if (existing && new URL(existing.url).origin !== url.origin) {
    // A stored credential was given for one address; it must not go to another unseen.
    if (secrets.token && !input.token) throw new McpConfigError("the server's address changed: enter the token again");
    // A client secret goes to the issuer, so it may stay while that is named and the same.
    if (secrets.clientSecret && !input.clientSecret && !(issuer && issuer === existing.issuer)) {
      throw new McpConfigError("the server's address changed: enter the client secret again");
    }
  }
  requireSecrets(authType, secrets);
  return secrets;
}

function requireSecrets(authType: AuthType, secrets: McpSecrets): void {
  if (authType === "bearer" && !secrets.token) throw new McpConfigError("bearer token is required");
  if (authType === "header" && !secrets.token) throw new McpConfigError("the header's value is required");
  if ((authType === "client_credentials" || authType === "enterprise") && !secrets.clientSecret) {
    throw new McpConfigError("client secret is required");
  }
  if (authType === "private_key_jwt") {
    if (!secrets.privateKeyPem.includes("PRIVATE KEY")) throw new McpConfigError("private key PEM is required");
  }
  if (/[^\t\x20-\x7E]/.test(secrets.token))
    throw new McpConfigError(authType === "header" ? "the header's value is invalid" : "bearer token is invalid");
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
      (id, name, url, enabled, auth_type, header_name, client_id, scopes, issuer, idp_issuer, idp_client_id,
       algorithm, approval, log_level,
       features_json, capabilities_json, roots_json, discovered_json, last_error, last_checked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name, url = excluded.url, enabled = excluded.enabled, auth_type = excluded.auth_type,
       header_name = excluded.header_name, client_id = excluded.client_id, scopes = excluded.scopes,
       issuer = excluded.issuer, idp_issuer = excluded.idp_issuer, idp_client_id = excluded.idp_client_id,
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
    server.headerName,
    server.clientId,
    server.scopes,
    server.issuer,
    server.idpIssuer,
    server.idpClientId,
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
  /** The client an authorization server registered for this runtime; null forgets it. */
  client?: unknown;
  /** Scopes a call was refused for: the next sign-in asks for them. */
  wantedScope?: string;
  /** What the company sign-in gave, for enterprise-managed authorization. */
  idpTokens?: unknown;
};

type AuthStateRow = {
  tokens_json: string | null;
  discovery_json: string | null;
  verifier: string | null;
  oauth_state: string | null;
  redirect_uri: string | null;
  client_json: string | null;
  wanted_scope: string | null;
  idp_tokens_json: string | null;
};

export function readPersistedAuth(db: Db, serverId: string): PersistedAuth {
  const row = db
    .query<AuthStateRow, [string]>(
      `SELECT tokens_json, discovery_json, verifier, oauth_state, redirect_uri, client_json, wanted_scope, idp_tokens_json
       FROM mcp_auth_state WHERE server_id = ?`,
    )
    .get(serverId);
  if (!row) return {};
  // A corrupt column reads as absent, which sends the operator back through sign-in.
  const sealedJson = (field: string, value: string | null) => {
    const text = value ? openText(db, sealContext(serverId, field), value) : "";
    return text ? tryParseJson(text) : undefined;
  };
  const tokens = sealedJson("tokens", row.tokens_json);
  const client = sealedJson("client", row.client_json);
  const idpTokens = sealedJson("idpTokens", row.idp_tokens_json);
  const verifier = row.verifier ? openText(db, sealContext(serverId, "verifier"), row.verifier) : "";
  const discovery = row.discovery_json ? tryParseJson(row.discovery_json) : undefined;
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(discovery !== undefined ? { discovery } : {}),
    ...(verifier ? { verifier } : {}),
    ...(row.oauth_state ? { oauthState: row.oauth_state } : {}),
    ...(row.redirect_uri ? { redirectUri: row.redirect_uri } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(row.wanted_scope ? { wantedScope: row.wanted_scope } : {}),
    ...(idpTokens !== undefined ? { idpTokens } : {}),
  };
}

/** The server whose sign-in is under way with this one-time value. */
export function serverForState(db: Db, state: string): string | undefined {
  if (!state) return undefined;
  return db
    .query<{ server_id: string }, [string]>("SELECT server_id FROM mcp_auth_state WHERE oauth_state = ?")
    .get(state)?.server_id;
}

export function writePersistedAuth(db: Db, serverId: string, patch: PersistedAuth): void {
  const next = { ...readPersistedAuth(db, serverId), ...patch };
  const sealJson = (field: string, value: unknown) =>
    value === undefined || value === null ? null : sealText(db, sealContext(serverId, field), JSON.stringify(value));
  db.query(
    `INSERT INTO mcp_auth_state
      (server_id, tokens_json, discovery_json, verifier, oauth_state, redirect_uri, client_json, wanted_scope, idp_tokens_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_id) DO UPDATE SET
       tokens_json = excluded.tokens_json,
       discovery_json = excluded.discovery_json,
       verifier = excluded.verifier,
       oauth_state = excluded.oauth_state,
       redirect_uri = excluded.redirect_uri,
       client_json = excluded.client_json,
       wanted_scope = excluded.wanted_scope,
       idp_tokens_json = excluded.idp_tokens_json`,
  ).run(
    serverId,
    sealJson("tokens", next.tokens),
    next.discovery === undefined || next.discovery === null ? null : JSON.stringify(next.discovery),
    next.verifier ? sealText(db, sealContext(serverId, "verifier"), next.verifier) : null,
    next.oauthState ?? null,
    next.redirectUri ?? null,
    sealJson("client", next.client),
    next.wantedScope || null,
    sealJson("idpTokens", next.idpTokens),
  );
}

export function recordMcpStatus(db: Db, id: string, error: string | null, discovered: DiscoveredServer | null): void {
  db.query(
    `UPDATE mcp_servers SET last_error = ?, discovered_json = COALESCE(?, discovered_json), last_checked_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(error, discovered ? JSON.stringify(discovered) : null, nowIso(), nowIso(), id);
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
        idpClientSecret: Boolean(secrets.idpClientSecret),
      },
      row.auth_type === "enterprise" ? readPersistedAuth(db, row.id).idpTokens !== undefined : Boolean(token),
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
    headerName: row.header_name,
    clientId: row.client_id,
    scopes: row.scopes,
    issuer: row.issuer,
    idpIssuer: row.idp_issuer,
    idpClientId: row.idp_client_id,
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
    idpClientSecret: openText(db, sealContext(id, "idpClientSecret"), stringField(parsed, "idpClientSecret") ?? ""),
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
    idpClientSecret: sealText(db, sealContext(id, "idpClientSecret"), secrets.idpClientSecret),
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

const FEATURE_KEYS = ["tools", "resources", "prompts", "skills"] as const satisfies ReadonlyArray<keyof McpFeatures>;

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
