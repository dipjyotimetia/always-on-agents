/** Operator-facing MCP settings. Protocol I/O belongs to @modelcontextprotocol/client. */

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const CLIENT_NAME = "always-on-agents";
export const CLIENT_VERSION = "0.1.0";
export const OAUTH_CLIENT_CREDENTIALS =
  "io.modelcontextprotocol/oauth-client-credentials";

export const AUTH_TYPES = [
  "none",
  "bearer",
  "oauth",
  "client_credentials",
  "private_key_jwt",
] as const;
export type AuthType = (typeof AUTH_TYPES)[number];

export const APPROVAL_MODES = ["always", "writes", "never"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export const LOG_LEVELS = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const JWT_ALGS = ["RS256", "PS256", "ES256"] as const;
export type JwtAlg = (typeof JWT_ALGS)[number];

export type McpFeatures = {
  tools: boolean;
  resources: boolean;
  prompts: boolean;
};

export type McpCapabilityConfig = {
  elicitationForm: boolean;
  elicitationUrl: boolean;
  roots: boolean;
  sampling: boolean;
  samplingTools: boolean;
};

export type McpRoot = { uri: string; name?: string };

export class McpConfigError extends Error {}

export function defaultFeatures(): McpFeatures {
  return { tools: true, resources: false, prompts: false };
}

export function defaultCapabilities(): McpCapabilityConfig {
  return {
    elicitationForm: true,
    elicitationUrl: false,
    roots: false,
    sampling: false,
    samplingTools: false,
  };
}

export function assertFetchableUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new McpConfigError("URL is invalid");
  }
  if (url.username || url.password || url.hash) {
    throw new McpConfigError("URL cannot include credentials or a fragment");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url;
  throw new McpConfigError("URL must use https, or http on localhost");
}

/** Drop transport annotations before a schema is shown to the model. */
export function stripHeaderAnnotations(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map((item) => stripHeaderAnnotations(item));
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "x-mcp-header") continue;
    copy[key] = stripHeaderAnnotations(value);
  }
  return copy;
}

export function localToolName(serverName: string, remoteName: string): string {
  return `mcp_${serverName}__${remoteName}`;
}

export function parseLocalToolName(name: string): { serverName: string; remoteName: string } | null {
  if (!name.startsWith("mcp_")) return null;
  const body = name.slice(4);
  const split = body.indexOf("__");
  if (split <= 0) return null;
  return { serverName: body.slice(0, split), remoteName: body.slice(split + 2) };
}
