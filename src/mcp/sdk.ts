import {
  AuthorizationServerMismatchError,
  Client,
  ClientCredentialsProvider,
  type ClientCredentialsProviderOptions,
  IssuerMismatchError,
  PrivateKeyJwtProvider,
  type PrivateKeyJwtProviderOptions,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  UnsupportedProtocolVersionError,
  type AuthProvider,
  type ClientCapabilities,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  type jsonSchemaValidator,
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
  loadMcpRuntime,
  readPersistedAuth,
  sameSignIn,
  saveMcpToken,
  writePersistedAuth,
  type PersistedAuth,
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

const anyShape = <T>(_value: unknown): _value is T => true;

/**
 * Results become text for the model, so nothing here relies on a tool's output schema.
 * Checking it would run the server's regular expressions over the server's text, and one
 * such pair can hold up the whole process for good.
 */
const uncheckedOutput: jsonSchemaValidator = {
  getValidator:
    <T>() =>
    (input: unknown) =>
      anyShape<T>(input)
        ? { valid: true, data: input, errorMessage: undefined }
        : { valid: false, data: undefined, errorMessage: "" },
};

export function createMcpClient(server: RuntimeMcpServer): Client {
  return new Client(
    { name: CLIENT_NAME, version: CLIENT_VERSION },
    {
      capabilities: advertisedCapabilities(server.capabilities, server.authType),
      versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } },
      logger: quiet,
      jsonSchemaValidator: uncheckedOutput,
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
export function mcpFetch(
  server: Pick<RuntimeMcpServer, "url" | "issuer">,
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const own = new URL(server.url);
  const entered = new Set([own.origin, ...(server.issuer ? [new URL(server.issuer).origin] : [])]);
  const host = own.hostname.replace(/^\[|\]$/g, "");
  const allowPrivate = host === "localhost" || (isIP(host) !== 0 && isPrivateAddress(host));
  return async (url, init) => {
    const target = new URL(url);
    return await refreshOnce(target, init, async () =>
      capped(
        entered.has(target.origin)
          ? await fetch(target, init)
          : await fetchChecked(target, await assertPublicUrl(target, allowPrivate), init ?? {}),
      ),
    );
  };
}

type Answer = { ok: boolean; status: number; headers: Headers; text: string };
const refreshes = new Map<string, Promise<Answer>>();
/** For a run that read the old token just before the new one was saved. */
const REFRESH_KEPT_MS = 5_000;

/**
 * Runs that find the same token expired share one refresh. A refresh token often works
 * once, so the second run would lose the server, and some services then end the sign-in.
 */
async function refreshOnce(
  target: URL,
  init: RequestInit | undefined,
  send: () => Promise<Response>,
): Promise<Response> {
  const body = init?.body;
  if (!(body instanceof URLSearchParams) || body.get("grant_type") !== "refresh_token") return await send();
  const key = `${target.href} ${body.toString()}`;
  let shared = refreshes.get(key);
  if (!shared) {
    shared = send().then(async (response) => ({
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      text: await response.text(),
    }));
    refreshes.set(key, shared);
    const forget = () => {
      refreshes.delete(key);
    };
    shared.then((answer) => {
      if (answer.ok) setTimeout(forget, REFRESH_KEPT_MS).unref();
      else forget();
    }, forget);
  }
  const { status, headers, text } = await shared;
  return new Response(text, { status, headers });
}

function capped(response: Response): Response {
  if (!response.body) return response;
  let size = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) controller.error(new Error("the MCP server sent more than 16 MB"));
        else controller.enqueue(chunk);
      },
    }),
  );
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
  if (!current(db, server)) throw new McpConfigError("the server's settings changed during the sign-in; sign in again");
  // Used up: opening the callback again must not replace this sign-in with another account's.
  if (readPersistedAuth(db, server.id).oauthState === saved.oauthState)
    writePersistedAuth(db, server.id, { oauthState: "" });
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
    return new RememberingCredentials(db, server, {
      clientId: server.clientId,
      clientSecret: server.secretsMaterial.clientSecret,
      expectedIssuer: server.issuer,
      ...(server.scopes ? { scope: server.scopes } : {}),
      logger: quiet,
    });
  }
  if (server.authType === "private_key_jwt") {
    if (!server.issuer) throw new McpConfigError("issuer is required for this auth type");
    return new RememberingPrivateKey(db, server, {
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
  readonly #server: RuntimeMcpServer;

  constructor(
    db: Db,
    server: RuntimeMcpServer,
    options: ClientCredentialsProviderOptions & { expectedIssuer: string },
  ) {
    super(options);
    this.#db = db;
    this.#server = server;
  }

  override tokens(): StoredOAuthTokens | undefined {
    return super.tokens() ?? readTokens(this.#db, this.#server.id);
  }

  override saveTokens(tokens: StoredOAuthTokens): void {
    super.saveTokens(tokens);
    rememberTokens(this.#db, this.#server, tokens);
  }
}

class RememberingPrivateKey extends PrivateKeyJwtProvider {
  readonly #db: Db;
  readonly #server: RuntimeMcpServer;

  constructor(db: Db, server: RuntimeMcpServer, options: PrivateKeyJwtProviderOptions & { expectedIssuer: string }) {
    super(options);
    this.#db = db;
    this.#server = server;
  }

  override tokens(): StoredOAuthTokens | undefined {
    return super.tokens() ?? readTokens(this.#db, this.#server.id);
  }

  override saveTokens(tokens: StoredOAuthTokens): void {
    super.saveTokens(tokens);
    rememberTokens(this.#db, this.#server, tokens);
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
    if (redirect) persist(db, server, { redirectUri: redirect });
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
        ? ("client_secret_basic" as const)
        : ("none" as const),
      ...(this.#server.scopes ? { scope: this.#server.scopes } : {}),
    };
  }

  /** The first step of a new sign-in. A run must not take it: it would replace the state and verifier of one in progress. */
  state(): string {
    if (!this.#onRedirect) throw new McpConfigError(CONNECT_FIRST);
    const value = randomUUID();
    persist(this.#db, this.#server, { oauthState: value });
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
    rememberTokens(this.#db, this.#server, tokens);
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
    persist(this.#db, this.#server, { verifier: codeVerifier });
  }

  codeVerifier(): string {
    const verifier = readPersistedAuth(this.#db, this.#server.id).verifier;
    if (!verifier) throw new McpConfigError("authorization session expired");
    return verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.#discovery = state;
    persist(this.#db, this.#server, { discovery: state });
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

/** False once the operator has removed the server, or changed what it signs in to. */
function current(db: Db, server: RuntimeMcpServer): boolean {
  const now = loadMcpRuntime(db, server.id);
  return now !== null && sameSignIn(now, server);
}

/** Keeps sign-in state for the settings it was made with: a call still under way must not leave the old address's tokens to the new one. */
function persist(db: Db, server: RuntimeMcpServer, patch: PersistedAuth): boolean {
  if (!current(db, server)) return false;
  writePersistedAuth(db, server.id, patch);
  return true;
}

function rememberTokens(db: Db, server: RuntimeMcpServer, tokens: StoredOAuthTokens): void {
  if (!persist(db, server, { tokens })) return;
  const access = tokens.access_token;
  if (typeof access !== "string" || !access) return;
  // Not a date when the server gives none, or a number past any date for "never".
  const expires = new Date(Date.now() + Number(tokens.expires_in) * 1000);
  saveMcpToken(db, server.id, {
    accessToken: access,
    ...(typeof tokens.refresh_token === "string" ? { refreshToken: tokens.refresh_token } : {}),
    ...(Number.isNaN(expires.getTime()) ? {} : { expiresAt: expires.toISOString() }),
    scope: typeof tokens.scope === "string" ? tokens.scope : "",
    issuer: typeof tokens.issuer === "string" ? tokens.issuer : "",
  });
}
