/** MCP 2026-07-28 protocol constants and request shaping. */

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

const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_SAFE = /^[\x21-\x7E](?:[\x09\x20-\x7E]*[\x21-\x7E])?$/;

/** Encode a header value using the MCP base64 sentinel when it is not header-safe. */
export function encodeHeaderValue(value: string): string {
  const sentinel = value.startsWith("=?base64?") && value.endsWith("?=");
  if (!sentinel && HEADER_SAFE.test(value)) return value;
  return `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export type HeaderBinding = {
  name: string;
  path: string[];
  type: "string" | "integer" | "boolean";
};

const SCHEMA_WALK_SKIP = new Set(["x-mcp-header", "properties"]);

/** Collect x-mcp-header bindings. A misplaced annotation invalidates the tool. */
export function headerBindings(schema: unknown): { ok: true; bindings: HeaderBinding[] } | { ok: false; reason: string } {
  const bindings: HeaderBinding[] = [];
  const seen = new Set<string>();

  const scan = (node: unknown, blocked: boolean, path: string[]): string | null => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const reason = scan(item, true, path);
        if (reason) return reason;
      }
      return null;
    }
    const record = node as Record<string, unknown>;
    if ("x-mcp-header" in record) {
      if (blocked || path.length === 0) return "x-mcp-header is not on a statically reachable property";
      const header = record["x-mcp-header"];
      if (typeof header !== "string" || !HEADER_TOKEN.test(header)) {
        return "x-mcp-header must be an HTTP header token";
      }
      const folded = header.toLowerCase();
      if (seen.has(folded)) return `duplicate x-mcp-header ${header}`;
      const type = record.type;
      if (type !== "string" && type !== "integer" && type !== "boolean") {
        return "x-mcp-header requires a string, integer, or boolean property";
      }
      seen.add(folded);
      bindings.push({ name: header, path: [...path], type });
    }
    for (const [key, child] of Object.entries(record)) {
      if (SCHEMA_WALK_SKIP.has(key)) continue;
      const reason = scan(child, true, path);
      if (reason) return reason;
    }
    const properties = record.properties;
    if (properties && typeof properties === "object" && !Array.isArray(properties)) {
      for (const [key, child] of Object.entries(properties)) {
        const reason = scan(child, blocked, [...path, key]);
        if (reason) return reason;
      }
    }
    return null;
  };

  const reason = scan(schema, false, []);
  if (reason) return { ok: false, reason };
  return { ok: true, bindings };
}

export function valueAt(source: unknown, path: string[]): unknown {
  let current = source;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export function paramHeaderValue(binding: HeaderBinding, args: unknown): string | undefined {
  const value = valueAt(args, binding.path);
  if (value === undefined || value === null) return undefined;
  if (binding.type === "string") {
    if (typeof value !== "string") throw new McpConfigError(`${binding.name} must be a string`);
    return encodeHeaderValue(value);
  }
  if (binding.type === "boolean") {
    if (typeof value !== "boolean") throw new McpConfigError(`${binding.name} must be a boolean`);
    return value ? "true" : "false";
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new McpConfigError(`${binding.name} must be an integer`);
  }
  return String(value);
}

export function clientCapabilities(
  capabilities: McpCapabilityConfig,
  authType: AuthType,
): Record<string, unknown> {
  const advertised: Record<string, unknown> = {};
  const elicitation: Record<string, unknown> = {};
  if (capabilities.elicitationForm) elicitation.form = {};
  if (capabilities.elicitationUrl) elicitation.url = {};
  if (Object.keys(elicitation).length > 0) advertised.elicitation = elicitation;
  if (capabilities.roots) advertised.roots = {};
  if (capabilities.sampling) {
    advertised.sampling = capabilities.samplingTools ? { tools: {} } : {};
  }
  if (authType === "client_credentials" || authType === "private_key_jwt") {
    advertised.extensions = { [OAUTH_CLIENT_CREDENTIALS]: {} };
  }
  return advertised;
}

export function requestMeta(
  capabilities: Record<string, unknown>,
  logLevel: string,
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": {
      name: CLIENT_NAME,
      version: CLIENT_VERSION,
    },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
  if (logLevel) meta["io.modelcontextprotocol/logLevel"] = logLevel;
  return meta;
}

export function canonicalResource(mcpUrl: string): string {
  const url = new URL(mcpUrl);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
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

export function authorizationServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  const suffix = issuer.replace(/\/$/, "");
  return [...new Set([
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${suffix}/.well-known/openid-configuration`,
  ])];
}

export function protectedResourceMetadataUrls(resource: string, advertised?: string): string[] {
  const url = new URL(resource);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  const constructed = [
    `${url.origin}/.well-known/oauth-protected-resource${path}`,
    `${url.origin}/.well-known/oauth-protected-resource`,
  ];
  if (!advertised) return constructed;
  try {
    const advertisedUrl = assertFetchableUrl(advertised);
    if (advertisedUrl.origin !== url.origin) return constructed;
    return [advertisedUrl.href, ...constructed.filter((item) => item !== advertisedUrl.href)];
  } catch {
    return constructed;
  }
}

export function parseWwwAuthenticate(header: string): Record<string, string> {
  const params: Record<string, string> = {};
  const pattern = /([a-zA-Z0-9_]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s,]+)/g;
  for (const match of header.matchAll(pattern)) {
    let value = match[2] ?? "";
    if (value.startsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    params[(match[1] ?? "").toLowerCase()] = value;
  }
  return params;
}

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
