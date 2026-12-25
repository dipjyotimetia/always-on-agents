import {
  ClientCredentialsProvider,
  type ClientCredentialsProviderOptions,
  PrivateKeyJwtProvider,
  type PrivateKeyJwtProviderOptions,
  resourceUrlFromServerUrl,
  type AuthProvider,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import type { Db } from "../core/db.js";
import { isRecord } from "../util/json.js";
import { EnterpriseProvider } from "./enterprise.js";
import { CLIENT_NAME, McpConfigError } from "./protocol.js";
import { quiet } from "./sdk-options.js";
import { persist, readTokens, RENEW_LATER, rememberTokens } from "./sign-in-state.js";
import { readPersistedAuth, type RuntimeMcpServer } from "./store.js";

/** How each auth type gives the SDK its token. */

/** Only the operator, in the control UI, can sign in to an OAuth server. */
export const CONNECT_FIRST = "Connect this server from the control UI";

export function authProvider(db: Db, server: RuntimeMcpServer): AuthProvider | OAuthClientProvider | undefined {
  // A key in a header of its own is added to each request by the transport.
  if (server.authType === "none" || server.authType === "header") return undefined;
  if (server.authType === "bearer") {
    const token = server.secretsMaterial.token;
    if (!token) throw new McpConfigError("bearer token is not set");
    return { token: async () => token };
  }
  if (server.authType === "oauth") return new InteractiveOAuthProvider(db, server, "");
  if (!server.issuer) throw new McpConfigError("issuer is required for this auth type");
  if (server.authType === "enterprise") return new EnterpriseProvider(db, server);
  if (server.authType === "client_credentials") {
    return new RememberingCredentials(db, server, {
      clientId: server.clientId,
      clientSecret: server.secretsMaterial.clientSecret,
      expectedIssuer: server.issuer,
      ...(server.scopes ? { scope: server.scopes } : {}),
      logger: quiet,
    });
  }
  return new RememberingPrivateKey(db, server, {
    clientId: server.clientId,
    privateKey: server.secretsMaterial.privateKeyPem,
    algorithm: server.algorithm,
    expectedIssuer: server.issuer,
    ...(server.scopes ? { scope: server.scopes } : {}),
    logger: quiet,
  });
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

/** A client ID that is the address of a document about the client, which the authorization server reads itself. */
function isMetadataDocumentUrl(clientId: string): boolean {
  if (!clientId.startsWith("https://")) return false;
  try {
    return new URL(clientId).pathname !== "/";
  } catch {
    return false;
  }
}

/** What an authorization server or a metadata document is told about this runtime. */
export function clientMetadataFor(redirectUri: string, withSecret: boolean) {
  return {
    client_name: CLIENT_NAME,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: withSecret ? ("client_secret_basic" as const) : ("none" as const),
  };
}

/** The registration an authorization server gave, the redirect address it holds for, and when that was. */
type RegisteredClient = StoredOAuthClientInformation & {
  registeredRedirect: string;
  registeredAt?: number;
  /** A newer registration, for a sign-in that is not finished. The tokens in use belong to the one it stands in. */
  next?: unknown;
};

/** Whether the newest stored registration is from before a time in ms; one without a time is. */
export function registeredBefore(client: unknown, time: number): boolean {
  if (!isRegisteredClient(client)) return false;
  return isRegisteredClient(client.next) ? registeredBefore(client.next, time) : (client.registeredAt ?? 0) < time;
}

/** What a sign-in does with this provider: begin it, for which ONREDIRECT gets the address, or finish it. A run does neither. */
type SignInStep = { onRedirect?: (url: URL) => void; registerAgain?: boolean; finishing?: boolean };

function isRegisteredClient(value: unknown): value is RegisteredClient {
  if (!isRecord(value)) return false;
  const { client_id: id, issuer, registeredRedirect } = value;
  return typeof id === "string" && id !== "" && typeof issuer === "string" && typeof registeredRedirect === "string";
}

/**
 * OAuth in the operator's browser. The client is, in the order the MCP specification
 * gives: the one the operator registered, a client ID metadata document, or one the
 * authorization server registers on request.
 */
export class InteractiveOAuthProvider implements OAuthClientProvider {
  readonly sdkLogger = quiet;
  readonly #db: Db;
  readonly #server: RuntimeMcpServer;
  readonly #redirect: string;
  readonly #onRedirect: ((url: URL) => void) | undefined;
  readonly #signingIn: boolean;
  /** Until the service has registered this client anew. */
  #registerAgain: boolean;
  /** Set when the client ID is the address of a document that says who this client is. */
  readonly clientMetadataUrl?: string;
  #discovery: OAuthDiscoveryState | undefined;
  #tokensRejected = false;
  /** Set only for a server that publishes no resource metadata; otherwise the SDK sends the name found there, as it is written. */
  validateResourceURL?: (serverUrl: string | URL) => Promise<URL>;

  constructor(db: Db, server: RuntimeMcpServer, redirect: string, step: SignInStep = {}) {
    this.#db = db;
    this.#server = server;
    this.#onRedirect = step.onRedirect;
    this.#signingIn = step.onRedirect !== undefined || step.finishing === true;
    this.#registerAgain = step.registerAgain === true;
    if (isMetadataDocumentUrl(server.clientId)) this.clientMetadataUrl = server.clientId;
    const saved = readPersistedAuth(db, server.id);
    this.#redirect = redirect || saved.redirectUri || "";
    if (redirect) persist(db, server, { redirectUri: redirect });
    if (isDiscoveryState(saved.discovery)) this.#discovered(saved.discovery);
  }

  get redirectUrl(): string {
    return this.#redirect;
  }

  get clientMetadata() {
    return {
      ...clientMetadataFor(this.#redirect, this.#server.secretsMaterial.clientSecret !== ""),
      ...(this.#server.scopes ? { scope: this.#server.scopes } : {}),
    };
  }

  /** The first step of a new sign-in. A run must not take it: it would replace the state and verifier of one in progress. */
  state(): string {
    // The SDK gets here also when the service did not answer; a refresh token that was refused is gone by then.
    if (!this.#onRedirect) throw new McpConfigError(this.tokens()?.refresh_token ? RENEW_LATER : CONNECT_FIRST);
    const value = randomUUID();
    persist(this.#db, this.#server, { oauthState: value });
    return value;
  }

  clientInformation(ctx?: { issuer: string }): StoredOAuthClientInformation | undefined {
    const pinned = this.#server.issuer;
    // Checked here for every kind of client: the SDK would register a new one with the other service instead.
    if (pinned && ctx && withoutSlash(pinned) !== withoutSlash(ctx.issuer))
      throw new McpConfigError("pinned issuer is not an authorization server for this MCP resource");
    if (this.#server.clientId && !this.clientMetadataUrl) {
      const issuer = ctx?.issuer ?? pinned;
      const secret = this.#server.secretsMaterial.clientSecret;
      return {
        client_id: this.#server.clientId,
        ...(secret ? { client_secret: secret } : {}),
        ...(issuer ? { issuer } : {}),
      };
    }
    const registered = this.#registered(ctx?.issuer);
    // Registering is part of a sign-in, which only the operator starts.
    if (!registered && !this.#onRedirect) throw new McpConfigError(CONNECT_FIRST);
    return registered;
  }

  /** The stored registration, while it is this issuer's, for this redirect address and not expired. */
  #registered(issuer: string | undefined): StoredOAuthClientInformation | undefined {
    if (this.#registerAgain) return undefined;
    const stored = this.#stored();
    const client = this.#signingIn && isRegisteredClient(stored?.next) ? stored.next : stored;
    if (!client || client.registeredRedirect !== this.#redirect) return undefined;
    if (issuer !== undefined && client.issuer !== issuer) return undefined;
    const { registeredRedirect: _redirect, registeredAt: _at, next: _next, ...information } = client;
    const { client_secret_expires_at: expires } = recordOf(information);
    if (typeof expires === "number" && expires > 0 && expires * 1000 <= Date.now()) return undefined;
    return information;
  }

  #stored(): RegisteredClient | undefined {
    const { client } = readPersistedAuth(this.#db, this.#server.id);
    return isRegisteredClient(client) ? client : undefined;
  }

  saveClientInformation(information: StoredOAuthClientInformation): void {
    if (this.#server.clientId && !this.clientMetadataUrl) return;
    const registered = { ...information, registeredRedirect: this.#redirect, registeredAt: Date.now() };
    const stored = this.#registerAgain ? this.#stored() : undefined;
    this.#registerAgain = false;
    persist(this.#db, this.#server, { client: stored ? { ...stored, next: registered } : registered });
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.#tokensRejected ? undefined : readTokens(this.#db, this.#server.id);
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    const next = this.#signingIn ? this.#stored()?.next : undefined;
    if (next) persist(this.#db, this.#server, { client: next });
    rememberTokens(this.#db, this.#server, tokens);
  }

  /**
   * The refresh token was refused, so a sign-in is needed. The stored tokens stay:
   * another run may just have replaced them. A registration the service no longer
   * knows is forgotten, so that the next sign-in makes a new one.
   */
  invalidateCredentials(scope: string): void {
    if (scope === "tokens" || scope === "all") this.#tokensRejected = true;
    if (scope !== "client" && scope !== "all") return;
    const { next, ...client } = this.#stored() ?? {};
    persist(this.#db, this.#server, { client: this.#signingIn && next ? client : null });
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
    const metadata = state.authorizationServerMetadata;
    // The SDK refuses a list without S256, but not a missing one, which the specification says means no PKCE.
    if (metadata && !metadata.code_challenge_methods_supported)
      throw new McpConfigError("the sign-in service does not say that it supports PKCE, which MCP requires");
    this.#discovered(state);
    persist(this.#db, this.#server, { discovery: state });
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.#discovery;
  }

  #discovered(state: OAuthDiscoveryState): void {
    this.#discovery = state;
    if (state.resourceMetadata) delete this.validateResourceURL;
    else this.validateResourceURL = async (serverUrl) => resourceUrlFromServerUrl(serverUrl);
  }
}

const withoutSlash = (address: string) => address.replace(/\/$/, "");
const recordOf = (value: object): Record<string, unknown> => ({ ...value });

/** Stored discovery JSON must at least name the authorization server it was found for. */
function isDiscoveryState(value: unknown): value is OAuthDiscoveryState {
  if (!isRecord(value)) return false;
  const { authorizationServerUrl } = value;
  return typeof authorizationServerUrl === "string" && authorizationServerUrl !== "";
}
