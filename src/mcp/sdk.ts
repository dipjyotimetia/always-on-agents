import {
  AuthorizationServerMismatchError,
  Client,
  ClientCredentialsProvider,
  IssuerMismatchError,
  PrivateKeyJwtProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  UnsupportedProtocolVersionError,
  type AuthProvider,
  type ClientCapabilities,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { Db } from "../core/db.js";
import { isRecord } from "../util/json.js";
import { assertPublicUrl, fetchChecked, isPrivateAddress } from "../tools/web.js";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  CLIENT_NAME,
  CLIENT_VERSION,
  MCP_PROTOCOL_VERSION,
  McpConfigError,
  OAUTH_CLIENT_CREDENTIALS,
  type McpCapabilityConfig,
} from "./protocol.js";
import {
  readPersistedAuth,
  saveMcpToken,
  writePersistedAuth,
  type RuntimeMcpServer,
} from "./store.js";

export { MCP_PROTOCOL_VERSION };

/** Only the operator, in the control UI, can sign in to an OAuth server. */
export const CONNECT_FIRST = "Connect this server from the control UI";

const quiet = { debug() {}, warn() {}, error() {} };

export function advertisedCapabilities(
  capabilities: McpCapabilityConfig,
  authType: RuntimeMcpServer["authType"],
): ClientCapabilities {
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
  if (authType === "client_credentials" || authType === "private_key_jwt") {
    advertised.extensions = { [OAUTH_CLIENT_CREDENTIALS]: {} };
  }
  return advertised;
}

export { Client, UnauthorizedError };

export function createMcpClient(server: RuntimeMcpServer): Client {
  return new Client(
    { name: CLIENT_NAME, version: CLIENT_VERSION },
    {
      capabilities: advertisedCapabilities(server.capabilities, server.authType),
      versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } },
      logger: quiet,
    },
  );
}

export function transportFor(
  db: Db,
  server: RuntimeMcpServer,
  redirectUri?: string,
  onRedirect?: (url: URL) => void,
): StreamableHTTPClientTransport {
  const provider = authProvider(db, server, redirectUri, onRedirect);
  return new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: mcpFetch(server),
    redirectPolicy: "same-origin",
    ...(provider ? { authProvider: provider } : {}),
  });
}

/** Far more than a run ever reads of one answer; without a limit a server could fill the memory. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Fetch for one server. Its metadata may name any address as its sign-in service, so an
 * origin the operator did not enter must be public, unless the server itself is on this
 * machine or a private address.
 */
export function mcpFetch(server: Pick<RuntimeMcpServer, "url" | "issuer">): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const own = new URL(server.url);
  const entered = new Set([own.origin, ...(server.issuer ? [new URL(server.issuer).origin] : [])]);
  const host = own.hostname.replace(/^\[|\]$/g, "");
  const allowPrivate = host === "localhost" || (isIP(host) !== 0 && isPrivateAddress(host));
  return async (url, init) => {
    const target = new URL(url);
    return capped(entered.has(target.origin) ? await fetch(target, init)
      : await fetchChecked(target, await assertPublicUrl(target, allowPrivate), init ?? {}));
  };
}

function capped(response: Response): Response {
  if (!response.body) return response;
  let size = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) controller.error(new Error("the MCP server sent more than 16 MB"));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export async function finishInteractiveAuth(
  db: Db,
  server: RuntimeMcpServer,
  redirectUri: string,
  params: URLSearchParams,
): Promise<void> {
  const saved = readPersistedAuth(db, server.id);
  if (!saved.oauthState || params.get("state") !== saved.oauthState) {
    throw new McpConfigError("authorization session expired");
  }
  const transport = transportFor(db, server, redirectUri);
  try {
    await transport.finishAuth(params);
  } catch (error) {
    if (error instanceof IssuerMismatchError) {
      throw new McpConfigError("authorization response was rejected");
    }
    throw error;
  }
  // Used up: opening the callback again must not replace this sign-in with another account's.
  if (readPersistedAuth(db, server.id).oauthState === saved.oauthState) writePersistedAuth(db, server.id, { oauthState: "" });
}

export function safeMcpMessage(error: unknown): string {
  if (error instanceof McpConfigError) return error.message;
  if (error instanceof AuthorizationServerMismatchError) {
    return "pinned issuer is not an authorization server for this MCP resource";
  }
  if (error instanceof IssuerMismatchError) return "authorization response was rejected";
  if (error instanceof UnauthorizedError) return "MCP server rejected the credentials";
  if (error instanceof UnsupportedProtocolVersionError) {
    const supported = error.supported?.slice(0, 8).join(", ");
    return supported ? `${error.message}. Supported: ${supported}` : error.message;
  }
  if (error instanceof Error) return error.message.slice(0, 300);
  return "MCP request failed";
}

function authProvider(
  db: Db,
  server: RuntimeMcpServer,
  redirectUri?: string,
  onRedirect?: (url: URL) => void,
): AuthProvider | OAuthClientProvider | undefined {
  if (server.authType === "none") return undefined;
  if (server.authType === "bearer") {
    const token = server.secretsMaterial.token;
    if (!token) throw new McpConfigError("bearer token is not set");
    return { token: async () => token };
  }
  if (server.authType === "client_credentials") {
    if (!server.issuer) throw new McpConfigError("issuer is required for this auth type");
    return new RememberingCredentials(db, server.id, {
      clientId: server.clientId,
      clientSecret: server.secretsMaterial.clientSecret,
      expectedIssuer: server.issuer,
      ...(server.scopes ? { scope: server.scopes } : {}),
      logger: quiet,
    });
  }
  if (server.authType === "private_key_jwt") {
    if (!server.issuer) throw new McpConfigError("issuer is required for this auth type");
    return new RememberingPrivateKey(db, server.id, {
      clientId: server.clientId,
      privateKey: server.secretsMaterial.privateKeyPem,
      algorithm: server.algorithm,
      expectedIssuer: server.issuer,
      ...(server.scopes ? { scope: server.scopes } : {}),
      logger: quiet,
    });
  }
  return new InteractiveOAuthProvider(db, server, redirectUri ?? "", onRedirect);
}

class RememberingCredentials extends ClientCredentialsProvider {
  readonly #db: Db;
  readonly #serverId: string;

  constructor(db: Db, serverId: string, options: ConstructorParameters<typeof ClientCredentialsProvider>[0]) {
    super(options);
    this.#db = db;
    this.#serverId = serverId;
  }

  override tokens(): StoredOAuthTokens | undefined {
    return super.tokens() ?? readTokens(this.#db, this.#serverId);
  }

  override saveTokens(tokens: StoredOAuthTokens): void {
    super.saveTokens(tokens);
    rememberTokens(this.#db, this.#serverId, tokens);
  }
}

class RememberingPrivateKey extends PrivateKeyJwtProvider {
  readonly #db: Db;
  readonly #serverId: string;

  constructor(db: Db, serverId: string, options: ConstructorParameters<typeof PrivateKeyJwtProvider>[0]) {
    super(options);
    this.#db = db;
    this.#serverId = serverId;
  }

  override tokens(): StoredOAuthTokens | undefined {
    return super.tokens() ?? readTokens(this.#db, this.#serverId);
  }

  override saveTokens(tokens: StoredOAuthTokens): void {
    super.saveTokens(tokens);
    rememberTokens(this.#db, this.#serverId, tokens);
  }
}

class InteractiveOAuthProvider implements OAuthClientProvider {
  readonly sdkLogger = quiet;
  readonly #db: Db;
  readonly #server: RuntimeMcpServer;
  readonly #redirect: string;
  readonly #onRedirect: ((url: URL) => void) | undefined;
  #discovery: OAuthDiscoveryState | undefined;
  #tokensRejected = false;

  constructor(db: Db, server: RuntimeMcpServer, redirect: string, onRedirect?: (url: URL) => void) {
    this.#db = db;
    this.#server = server;
    this.#onRedirect = onRedirect;
    const saved = readPersistedAuth(db, server.id);
    this.#redirect = redirect || saved.redirectUri || "";
    if (redirect) writePersistedAuth(db, server.id, { redirectUri: redirect });
    if (isDiscoveryState(saved.discovery)) this.#discovery = saved.discovery;
  }

  get redirectUrl(): string {
    return this.#redirect;
  }

  get clientMetadata() {
    return {
      client_name: CLIENT_NAME,
      redirect_uris: [this.#redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.#server.secretsMaterial.clientSecret
        ? "client_secret_basic" as const
        : "none" as const,
      ...(this.#server.scopes ? { scope: this.#server.scopes } : {}),
    };
  }

  /** The first step of a new sign-in. A run must not take it: it would replace the state and verifier of one in progress. */
  state(): string {
    if (!this.#onRedirect) throw new McpConfigError(CONNECT_FIRST);
    const value = randomUUID();
    writePersistedAuth(this.#db, this.#server.id, { oauthState: value });
    return value;
  }

  clientInformation(ctx?: { issuer: string }): StoredOAuthClientInformation | undefined {
    if (!this.#server.clientId) return undefined;
    // The operator's issuer first: the SDK compares it with the one the server names, and refuses another.
    const issuer = this.#server.issuer || ctx?.issuer;
    return {
      client_id: this.#server.clientId,
      ...(this.#server.secretsMaterial.clientSecret
        ? { client_secret: this.#server.secretsMaterial.clientSecret }
        : {}),
      ...(issuer ? { issuer } : {}),
    };
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.#tokensRejected ? undefined : readTokens(this.#db, this.#server.id);
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    rememberTokens(this.#db, this.#server.id, tokens);
  }

  /**
   * The refresh token was refused, so a sign-in is needed. The stored tokens stay:
   * another run may just have replaced them.
   */
  invalidateCredentials(scope: string): void {
    if (scope === "tokens") this.#tokensRejected = true;
  }

  redirectToAuthorization(url: URL): void {
    this.#onRedirect?.(url);
  }

  saveCodeVerifier(codeVerifier: string): void {
    writePersistedAuth(this.#db, this.#server.id, { verifier: codeVerifier });
  }

  codeVerifier(): string {
    const verifier = readPersistedAuth(this.#db, this.#server.id).verifier;
    if (!verifier) throw new McpConfigError("authorization session expired");
    return verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.#discovery = state;
    writePersistedAuth(this.#db, this.#server.id, { discovery: state });
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.#discovery;
  }
}

function readTokens(db: Db, serverId: string): StoredOAuthTokens | undefined {
  const { tokens } = readPersistedAuth(db, serverId);
  return isStoredTokens(tokens) ? tokens : undefined;
}

/** Stored token JSON is usable only with the two fields every token response has. */
function isStoredTokens(value: unknown): value is StoredOAuthTokens {
  if (!isRecord(value)) return false;
  const { access_token: accessToken, token_type: tokenType } = value;
  return typeof accessToken === "string" && accessToken !== "" && typeof tokenType === "string";
}

/** Stored discovery JSON must at least name the authorization server it was found for. */
function isDiscoveryState(value: unknown): value is OAuthDiscoveryState {
  if (!isRecord(value)) return false;
  const { authorizationServerUrl } = value;
  return typeof authorizationServerUrl === "string" && authorizationServerUrl !== "";
}

function rememberTokens(db: Db, serverId: string, tokens: StoredOAuthTokens): void {
  writePersistedAuth(db, serverId, { tokens });
  const access = tokens.access_token;
  if (typeof access !== "string" || !access) return;
  const expiresIn = typeof tokens.expires_in === "number" ? tokens.expires_in : undefined;
  saveMcpToken(db, serverId, {
    accessToken: access,
    ...(typeof tokens.refresh_token === "string" ? { refreshToken: tokens.refresh_token } : {}),
    ...(expiresIn !== undefined ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() } : {}),
    scope: typeof tokens.scope === "string" ? tokens.scope : "",
    issuer: typeof tokens.issuer === "string" ? tokens.issuer : "",
  });
}
