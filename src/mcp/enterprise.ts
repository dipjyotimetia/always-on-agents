import {
  CrossAppAccessProvider,
  discoverAndRequestJwtAuthGrant,
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  type FetchLike,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  startAuthorization,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "../core/db.js";
import { tryParseJson } from "../util/json.js";
import { mcpFetch } from "./fetch.js";
import { McpConfigError } from "./protocol.js";
import { quiet } from "./sdk-options.js";
import { persist, readTokens, RENEW_LATER, rememberTokens } from "./sign-in-state.js";
import { readPersistedAuth, type RuntimeMcpServer } from "./store.js";

/**
 * Enterprise-managed authorization: the operator signs in once at the company's identity
 * provider. That provider then decides for each MCP server: it turns the ID token into a
 * grant for the server's authorization server, which turns the grant into an access token.
 */

const SIGN_IN_AGAIN = "The company sign-in has ended: sign in again from the control UI";

const idpTokensSchema = z.object({ idToken: z.string().min(1), refreshToken: z.string().optional() });

const claimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  nonce: z.string().optional(),
});

export class EnterpriseProvider extends CrossAppAccessProvider {
  readonly #db: Db;
  readonly #server: RuntimeMcpServer;

  constructor(db: Db, server: RuntimeMcpServer) {
    super({
      assertion: async (context) => {
        const scope = server.scopes || context.scope;
        const granted = await discoverAndRequestJwtAuthGrant({
          idpUrl: server.idpIssuer,
          audience: context.authorizationServerUrl,
          resource: context.resourceUrl,
          idToken: await currentIdToken(db, server, context.fetchFn),
          clientId: server.idpClientId,
          ...(server.secretsMaterial.idpClientSecret ? { clientSecret: server.secretsMaterial.idpClientSecret } : {}),
          ...(scope ? { scope } : {}),
          fetchFn: context.fetchFn,
        });
        return granted.jwtAuthGrant;
      },
      clientId: server.clientId,
      clientSecret: server.secretsMaterial.clientSecret,
      expectedIssuer: server.issuer,
      logger: quiet,
      fetchFn: mcpFetch(server),
    });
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

const idpClient = (server: RuntimeMcpServer) => ({
  client_id: server.idpClientId,
  ...(server.secretsMaterial.idpClientSecret ? { client_secret: server.secretsMaterial.idpClientSecret } : {}),
});

async function idpMetadata(server: RuntimeMcpServer, fetchFn: FetchLike) {
  const metadata = await discoverAuthorizationServerMetadata(server.idpIssuer, { fetchFn });
  if (!metadata) throw new McpConfigError("the company sign-in address does not describe a sign-in service");
  return metadata;
}

/** Ties the ID token to this sign-in. Made from the verifier, so there is nothing more to store. */
const nonceFor = (verifier: string) => createHash("sha256").update(`nonce:${verifier}`).digest("base64url");

export async function beginEnterpriseSignIn(
  db: Db,
  server: RuntimeMcpServer,
  redirectUri: string,
  fetchFn: FetchLike,
): Promise<URL> {
  const metadata = await idpMetadata(server, fetchFn);
  const state = randomUUID();
  const { authorizationUrl, codeVerifier } = await startAuthorization(server.idpIssuer, {
    metadata,
    clientInformation: idpClient(server),
    redirectUrl: redirectUri,
    scope: metadata.scopes_supported?.includes("offline_access") ? "openid offline_access" : "openid",
    state,
  });
  authorizationUrl.searchParams.set("nonce", nonceFor(codeVerifier));
  persist(db, server, { oauthState: state, verifier: codeVerifier, redirectUri });
  return authorizationUrl;
}

export async function finishEnterpriseSignIn(
  db: Db,
  server: RuntimeMcpServer,
  params: URLSearchParams,
  fetchFn: FetchLike,
): Promise<void> {
  const { verifier, redirectUri } = readPersistedAuth(db, server.id);
  const code = params.get("code");
  const iss = params.get("iss");
  if (!verifier || !redirectUri) throw new McpConfigError("authorization session expired");
  if (params.has("error") || !code) throw new McpConfigError("the company sign-in was refused");
  const tokens = await exchangeAuthorization(server.idpIssuer, {
    metadata: await idpMetadata(server, fetchFn),
    clientInformation: idpClient(server),
    authorizationCode: code,
    ...(iss === null ? {} : { iss }),
    codeVerifier: verifier,
    redirectUri,
    fetchFn,
  });
  const claims = tokens.id_token === undefined ? null : claimsOf(server, tokens.id_token);
  if (tokens.id_token === undefined || claims?.nonce !== nonceFor(verifier))
    throw new McpConfigError("the company sign-in gave no usable ID token");
  persist(db, server, { idpTokens: idpTokens(tokens.id_token, tokens.refresh_token), verifier: "" });
}

const idpTokens = (idToken: string, refreshToken: string | undefined) => ({
  idToken,
  ...(refreshToken ? { refreshToken } : {}),
});

/** The claims of an ID token made for this client; it came straight from the provider, so its signature proves nothing more. */
function claimsOf(server: RuntimeMcpServer, idToken: string): z.infer<typeof claimsSchema> | null {
  const payload = Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8");
  const claims = claimsSchema.safeParse(tryParseJson(payload));
  if (!claims.success) return null;
  const { iss, aud } = claims.data;
  const audience = typeof aud === "string" ? [aud] : aud;
  const sameIssuer = iss.replace(/\/$/, "") === server.idpIssuer.replace(/\/$/, "");
  return sameIssuer && audience.includes(server.idpClientId) ? claims.data : null;
}

/** An ID token that lasts long enough to be exchanged: the stored one, or a new one from the refresh token. */
async function currentIdToken(db: Db, server: RuntimeMcpServer, fetchFn: FetchLike): Promise<string> {
  const saved = idpTokensSchema.safeParse(readPersistedAuth(db, server.id).idpTokens);
  if (!saved.success) throw new McpConfigError(SIGN_IN_AGAIN);
  const { idToken, refreshToken } = saved.data;
  const expires = claimsOf(server, idToken)?.exp ?? 0;
  if (expires * 1000 > Date.now() + 60_000) return idToken;
  if (!refreshToken) throw new McpConfigError(SIGN_IN_AGAIN);
  const renewed = await refreshAuthorization(server.idpIssuer, {
    metadata: await idpMetadata(server, fetchFn),
    clientInformation: idpClient(server),
    refreshToken,
    fetchFn,
  }).catch((error: unknown) => {
    const refused = error instanceof OAuthError && error.code !== OAuthErrorCode.ServerError;
    throw new McpConfigError(refused ? SIGN_IN_AGAIN : RENEW_LATER);
  });
  if (!renewed?.id_token || !claimsOf(server, renewed.id_token)) throw new McpConfigError(SIGN_IN_AGAIN);
  persist(db, server, { idpTokens: idpTokens(renewed.id_token, renewed.refresh_token ?? refreshToken) });
  return renewed.id_token;
}
