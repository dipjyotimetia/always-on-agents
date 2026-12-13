import { createHash, createSign, randomBytes, randomUUID, constants } from "node:crypto";
import {
  assertFetchableUrl,
  authorizationServerMetadataUrls,
  canonicalResource,
  McpConfigError,
  parseWwwAuthenticate,
  protectedResourceMetadataUrls,
  type JwtAlg,
} from "./protocol.js";

export type AuthorizationServer = {
  issuer: string;
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  scopesSupported: string[];
  issRequired: boolean;
  offlineAccess: boolean;
  resource: string;
};

export type AccessToken = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scope: string;
  issuer: string;
};

const METADATA_LIMIT = 1_000_000;

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export async function discoverAuthorizationServer(opts: {
  mcpUrl: string;
  wwwAuthenticate?: string;
  pinnedIssuer?: string;
  signal: AbortSignal;
}): Promise<AuthorizationServer> {
  const resource = canonicalResource(opts.mcpUrl);
  const challenge = parseWwwAuthenticate(opts.wwwAuthenticate ?? "");
  const advertised = challenge.resource_metadata;
  let authorizationServers: string[] = [];
  let resourceScopes: string[] = [];
  let sawMetadata = false;
  for (const url of protectedResourceMetadataUrls(resource, advertised)) {
    const document = await fetchJsonOptional(url, opts.signal);
    if (!document) continue;
    sawMetadata = true;
    const listed = stringList(document.authorization_servers);
    if (listed.length > 0) authorizationServers = listed;
    resourceScopes = stringList(document.scopes_supported);
    break;
  }

  const pinned = opts.pinnedIssuer?.trim() ?? "";
  if (pinned && sawMetadata && !authorizationServers.includes(pinned)) {
    throw new McpConfigError("pinned issuer is not an authorization server for this MCP resource");
  }
  if (pinned && !sawMetadata) {
    throw new McpConfigError("MCP server did not publish protected resource metadata");
  }
  const issuer = pinned || authorizationServers[0];
  if (!issuer) throw new McpConfigError("MCP server did not advertise an authorization server");
  const metadata = await fetchAuthorizationMetadata(issuer, opts.signal);
  const tokenEndpoint = typeof metadata.token_endpoint === "string" ? metadata.token_endpoint : "";
  if (!tokenEndpoint) throw new McpConfigError("authorization server metadata has no token endpoint");
  assertFetchableUrl(tokenEndpoint);
  const authorizationEndpoint = typeof metadata.authorization_endpoint === "string"
    ? metadata.authorization_endpoint
    : undefined;
  if (authorizationEndpoint) assertFetchableUrl(authorizationEndpoint);
  const scopes = stringList(metadata.scopes_supported);
  const challengeScopes = (challenge.scope ?? "").split(/\s+/).filter(Boolean);
  return {
    issuer,
    ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
    tokenEndpoint,
    scopesSupported: challengeScopes.length > 0 ? challengeScopes : resourceScopes.length > 0 ? resourceScopes : scopes,
    issRequired: metadata.authorization_response_iss_parameter_supported === true,
    offlineAccess: scopes.includes("offline_access"),
    resource,
  };
}

export function authorizeUrl(opts: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  state: string;
  challenge: string;
  scopes: string[];
}): string {
  const url = assertFetchableUrl(opts.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("code_challenge", opts.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", opts.resource);
  url.searchParams.set("state", opts.state);
  if (opts.scopes.length > 0) url.searchParams.set("scope", opts.scopes.join(" "));
  return url.href;
}

export function selectScopes(configured: string, discovered: string[], interactive: boolean): string[] {
  const chosen = configured.split(/\s+/).filter(Boolean);
  if (chosen.length > 0) return unique(chosen);
  if (!interactive) return [];
  return unique(discovered);
}

export async function exchangeAuthorizationCode(opts: {
  tokenEndpoint: string;
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  codeVerifier: string;
  resource: string;
  signal: AbortSignal;
}): Promise<AccessToken> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: opts.clientId,
    code_verifier: opts.codeVerifier,
    resource: opts.resource,
  });
  return tokenRequest(opts.tokenEndpoint, body, opts.clientSecret
    ? { authorization: basicAuth(opts.clientId, opts.clientSecret) }
    : {}, opts.signal, "");
}

export async function refreshAccessToken(opts: {
  tokenEndpoint: string;
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
  resource: string;
  issuer: string;
  signal: AbortSignal;
}): Promise<AccessToken> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
    resource: opts.resource,
  });
  const next = await tokenRequest(opts.tokenEndpoint, body, opts.clientSecret
    ? { authorization: basicAuth(opts.clientId, opts.clientSecret) }
    : {}, opts.signal, opts.issuer);
  if (!next.refreshToken) next.refreshToken = opts.refreshToken;
  return next;
}

export async function clientCredentialsToken(opts: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  resource: string;
  scopes: string[];
  issuer: string;
  signal: AbortSignal;
}): Promise<AccessToken> {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: opts.clientId,
    resource: opts.resource,
  });
  if (opts.scopes.length > 0) body.set("scope", opts.scopes.join(" "));
  return tokenRequest(opts.tokenEndpoint, body, {
    authorization: basicAuth(opts.clientId, opts.clientSecret),
  }, opts.signal, opts.issuer);
}

export async function privateKeyJwtToken(opts: {
  tokenEndpoint: string;
  clientId: string;
  privateKeyPem: string;
  algorithm: JwtAlg;
  resource: string;
  scopes: string[];
  issuer: string;
  signal: AbortSignal;
}): Promise<AccessToken> {
  const assertion = signClientAssertion({
    clientId: opts.clientId,
    audience: opts.issuer,
    privateKeyPem: opts.privateKeyPem,
    algorithm: opts.algorithm,
  });
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: opts.clientId,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: assertion,
    resource: opts.resource,
  });
  if (opts.scopes.length > 0) body.set("scope", opts.scopes.join(" "));
  return tokenRequest(opts.tokenEndpoint, body, {}, opts.signal, opts.issuer);
}

export function signClientAssertion(opts: {
  clientId: string;
  audience: string;
  privateKeyPem: string;
  algorithm: JwtAlg;
  now?: number;
}): string {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: opts.algorithm, typ: "JWT" }));
  const payload = base64url(JSON.stringify({
    iss: opts.clientId,
    sub: opts.clientId,
    aud: opts.audience,
    iat: now,
    exp: now + 300,
    jti: randomUUID(),
  }));
  const data = `${header}.${payload}`;
  const signature = signJwt(opts.algorithm, opts.privateKeyPem, data);
  return `${data}.${base64url(signature)}`;
}

export function validateIssuerResponse(opts: {
  expectedIssuer: string;
  issRequired: boolean;
  iss: string | null;
}): void {
  if (opts.issRequired && !opts.iss) {
    throw new McpConfigError("authorization response is missing the issuer");
  }
  if (opts.iss && opts.iss !== opts.expectedIssuer) {
    throw new McpConfigError("authorization response issuer did not match this server");
  }
}

async function fetchAuthorizationMetadata(issuer: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  let last = "authorization server metadata was not found";
  for (const url of authorizationServerMetadataUrls(issuer)) {
    try {
      const document = await fetchJson(url, signal);
      if (document.issuer !== issuer) {
        last = "authorization server metadata issuer did not match";
        continue;
      }
      return document;
    } catch (error) {
      last = error instanceof Error ? error.message : last;
    }
  }
  throw new McpConfigError(last);
}

async function tokenRequest(
  tokenEndpoint: string,
  body: URLSearchParams,
  headers: Record<string, string>,
  signal: AbortSignal,
  issuer: string,
): Promise<AccessToken> {
  assertFetchableUrl(tokenEndpoint);
  const response = await fetchChecked(tokenEndpoint, {
    method: "POST",
    redirect: "error",
    signal,
    cache: "no-store",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body,
  });
  if (response.status >= 300 && response.status < 400) {
    throw new McpConfigError("token endpoint returned a redirect");
  }
  const text = await readLimited(response, METADATA_LIMIT);
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    throw new McpConfigError(`token request failed (${response.status})`);
  }
  if (!response.ok) {
    const code = typeof parsed.error === "string" ? parsed.error.slice(0, 80) : String(response.status);
    throw new McpConfigError(`token request failed (${code})`);
  }
  const accessToken = parsed.access_token;
  const tokenType = typeof parsed.token_type === "string" ? parsed.token_type : "bearer";
  if (typeof accessToken !== "string" || !accessToken || tokenType.toLowerCase() !== "bearer") {
    throw new McpConfigError("token response did not include a bearer token");
  }
  if (/[\r\n]/.test(accessToken)) throw new McpConfigError("token response was rejected");
  const expiresIn = typeof parsed.expires_in === "number" ? parsed.expires_in : undefined;
  return {
    accessToken,
    ...(typeof parsed.refresh_token === "string" && parsed.refresh_token
      ? { refreshToken: parsed.refresh_token }
      : {}),
    ...(expiresIn !== undefined && Number.isFinite(expiresIn)
      ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }
      : {}),
    scope: typeof parsed.scope === "string" ? parsed.scope : "",
    issuer,
  };
}

async function fetchChecked(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    const message = error instanceof Error ? error.message : "";
    if (/redirect/i.test(message)) throw new McpConfigError("metadata or token endpoint returned a redirect");
    throw new McpConfigError("authorization request failed");
  }
}

async function fetchJson(url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  assertFetchableUrl(url);
  const response = await fetchChecked(url, {
    method: "GET",
    redirect: "error",
    signal,
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  if (response.status >= 300 && response.status < 400) {
    throw new McpConfigError("metadata endpoint returned a redirect");
  }
  if (!response.ok) throw new McpConfigError(`metadata request failed (${response.status})`);
  return parseObject(await readLimited(response, METADATA_LIMIT));
}

async function fetchJsonOptional(url: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    return await fetchJson(url, signal);
  } catch {
    return null;
  }
}

function parseObject(text: string): Record<string, unknown> {
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpConfigError("metadata document is invalid");
  }
  return value as Record<string, unknown>;
}

async function readLimited(response: Response, max: number): Promise<string> {
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > max) throw new McpConfigError("metadata document is too large");
  return buffer.toString("utf8");
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function basicAuth(clientId: string, clientSecret: string): string {
  const encoded = Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString("base64");
  return `Basic ${encoded}`;
}

function formEncode(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, "+");
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function signJwt(algorithm: JwtAlg, pem: string, data: string): Buffer {
  if (algorithm === "PS256") {
    const signer = createSign("SHA256");
    signer.update(data);
    signer.end();
    return signer.sign({
      key: pem,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    });
  }
  const signer = createSign(algorithm === "RS256" ? "RSA-SHA256" : "SHA256");
  signer.update(data);
  signer.end();
  const signature = signer.sign(pem);
  return algorithm === "ES256" ? derToP1363(signature, 32) : signature;
}

function derToP1363(der: Buffer, size: number): Buffer {
  let offset = 0;
  if (der[offset] !== 0x30) throw new McpConfigError("private key signature was rejected");
  offset += 2;
  if ((der[1] ?? 0) & 0x80) offset = 2 + ((der[1] ?? 0) & 0x7f);
  const readInt = (): Buffer => {
    if (der[offset] !== 0x02) throw new McpConfigError("private key signature was rejected");
    const length = der[offset + 1] ?? 0;
    let value = der.subarray(offset + 2, offset + 2 + length);
    offset += 2 + length;
    if (value[0] === 0x00) value = value.subarray(1);
    return value;
  };
  const r = readInt();
  const s = readInt();
  if (r.length > size || s.length > size) throw new McpConfigError("private key signature was rejected");
  const raw = Buffer.alloc(size * 2);
  r.copy(raw, size - r.length);
  s.copy(raw, size * 2 - s.length);
  return raw;
}
