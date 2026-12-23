import { createHash } from "node:crypto";
import type { McpCapabilityConfig, McpFeatures } from "../http/ui/types.js";

/** Operator-facing MCP settings. Protocol I/O belongs to @modelcontextprotocol/client. */

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const CLIENT_NAME = "nightporter";
export const CLIENT_VERSION = "0.1.0";
export const OAUTH_CLIENT_CREDENTIALS = "io.modelcontextprotocol/oauth-client-credentials";
export const ENTERPRISE_AUTHORIZATION = "io.modelcontextprotocol/enterprise-managed-authorization";

/** The settings unions are wire types too; they live with the control UI's types. */
export {
  APPROVAL_MODES,
  AUTH_TYPES,
  JWT_ALGS,
  LOG_LEVELS,
  type ApprovalMode,
  type AuthType,
  type JwtAlg,
  type LogLevel,
  type McpCapabilityConfig,
  type McpFeatures,
  type McpRoot,
} from "../http/ui/types.js";

export class McpConfigError extends Error {}

export function defaultFeatures(): McpFeatures {
  return { tools: true, resources: false, prompts: false, skills: false };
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
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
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

/** The longest name that every model provider accepts. */
const MAX_TOOL_NAME = 64;

/**
 * The name a server's tool is offered under. One that providers would refuse is rewritten
 * with a hash of the original, so that no two tools share a name.
 */
export function localToolName(serverName: string, remoteName: string): string {
  const plain = `mcp_${serverName}__${remoteName}`;
  const name = plain.replace(/[^A-Za-z0-9_-]/g, "-");
  if (name === plain && name.length <= MAX_TOOL_NAME) return name;
  const hash = createHash("sha256").update(plain).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_TOOL_NAME - hash.length - 1)}_${hash}`;
}

/** `remoteName` is the server's own name only when `localToolName` left it as it was. */
export function parseLocalToolName(name: string): { serverName: string; remoteName: string } | null {
  if (!name.startsWith("mcp_")) return null;
  const body = name.slice(4);
  const split = body.indexOf("__");
  if (split <= 0) return null;
  return { serverName: body.slice(0, split), remoteName: body.slice(split + 2) };
}
