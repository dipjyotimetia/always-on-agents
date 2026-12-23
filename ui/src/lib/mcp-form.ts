import type {
  ApprovalMode,
  AuthType,
  ElicitationRequestView,
  JwtAlg,
  LogLevel,
  McpCapabilityConfig,
  McpFeatures,
  McpRoot,
  PublicMcpServer,
} from "../../../src/http/ui/types.js";

/** The MCP server form as plain data: what to show, and the body to save. Pure. */

export type McpDraft = {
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
  /** One per line: a URI, then an optional name. */
  roots: string;
  /** Always empty on load: the server never sends stored secrets back, and an empty one keeps what is stored. */
  token: string;
  clientSecret: string;
  privateKeyPem: string;
};

export const AUTH_LABELS: Record<AuthType, string> = {
  none: "No sign-in",
  bearer: "Bearer token",
  oauth: "OAuth sign-in (you approve in the browser)",
  client_credentials: "OAuth client credentials",
  private_key_jwt: "OAuth with a private key",
};

export const APPROVAL_LABELS: Record<ApprovalMode, string> = {
  always: "Ask me before every call",
  writes: "Ask me before calls that change something",
  never: "Never ask",
};

/** Which sign-in fields each type uses. */
export const usesClient = (type: AuthType) =>
  type === "oauth" || type === "client_credentials" || type === "private_key_jwt";
export const usesClientSecret = (type: AuthType) => type === "oauth" || type === "client_credentials";
export const needsIssuer = (type: AuthType) => type === "client_credentials" || type === "private_key_jwt";

export function draftFrom(server: PublicMcpServer | null): McpDraft {
  return {
    id: server?.id ?? "",
    name: server?.name ?? "",
    url: server?.url ?? "",
    enabled: server?.enabled ?? true,
    authType: server?.authType ?? "none",
    clientId: server?.clientId ?? "",
    scopes: server?.scopes ?? "",
    issuer: server?.issuer ?? "",
    algorithm: server?.algorithm ?? "RS256",
    approval: server?.approval ?? "writes",
    logLevel: server?.logLevel ?? "",
    features: server?.features ?? { tools: true, resources: false, prompts: false },
    capabilities: server?.capabilities ?? {
      elicitationForm: true,
      elicitationUrl: false,
      roots: false,
      sampling: false,
      samplingTools: false,
    },
    roots: (server?.roots ?? []).map((root) => (root.name ? `${root.uri} ${root.name}` : root.uri)).join("\n"),
    token: "",
    clientSecret: "",
    privateKeyPem: "",
  };
}

export function parseRootLines(text: string): McpRoot[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [uri = "", ...rest] = line.split(/\s+/);
      const name = rest.join(" ");
      return name ? { uri, name } : { uri };
    });
}

/** The request body: ids and secrets only when set, so an untouched secret keeps its stored value. */
export function saveBody(draft: McpDraft): Record<string, unknown> {
  const { id, token, clientSecret, privateKeyPem, roots, ...settings } = draft;
  return {
    ...settings,
    roots: parseRootLines(roots),
    ...(id ? { id } : {}),
    ...(draft.authType === "bearer" && token ? { token: token.trim() } : {}),
    ...(usesClientSecret(draft.authType) && clientSecret ? { clientSecret } : {}),
    ...(draft.authType === "private_key_jwt" && privateKeyPem ? { privateKeyPem } : {}),
  };
}

export type ElicitationAnswer = Record<string, string | boolean | string[]>;

/** Every request answered the same way for a decline; otherwise the typed values, plus the action a link needs. */
export function elicitationAnswers(
  requests: readonly ElicitationRequestView[],
  values: Readonly<Record<string, ElicitationAnswer>>,
  action: "accept" | "decline",
): Record<string, ElicitationAnswer> {
  return Object.fromEntries(
    requests.map((request) => [
      request.key,
      action === "decline" ? { action } : { ...values[request.key], ...(request.mode === "url" ? { action } : {}) },
    ]),
  );
}

/** A link from a server is shown only when it is a web address. */
export function webUrl(value: string | undefined): string | undefined {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

/** The servers with one that was just saved, so its page can open before the list is read again. */
export function withServer<T extends Pick<PublicMcpServer, "id">>(servers: readonly T[], saved: T): T[] {
  return servers.some((server) => server.id === saved.id)
    ? servers.map((server) => (server.id === saved.id ? saved : server))
    : [...servers, saved];
}
