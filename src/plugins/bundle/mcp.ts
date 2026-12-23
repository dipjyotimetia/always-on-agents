import { statSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import type { McpServerSpec } from "../../tools/mcp.js";
import { errorMessage } from "../../util/errors.js";
import { isRecord, problemsOf } from "../../util/json.js";
import {
  commandPath,
  expandFolders,
  extensionsSchema,
  insidePlugin,
  readObject,
  schemaUrl,
  type PluginFolders,
} from "./manifest.js";

/** mcp.json of an Agent Plugin: the MCP servers it brings. An entry that breaks the format is left out alone. */

const stdioSchema = z.strictObject({
  type: z.literal("stdio"),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  extensions: extensionsSchema.optional(),
});

const remoteSchema = z.strictObject({
  type: z.enum(["streamable-http", "sse"]),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  extensions: extensionsSchema.optional(),
});

const entrySchema = z.discriminatedUnion("type", [stdioSchema, remoteSchema]);

/** Fixed by the specification, so an entry may not set them. */
const RESERVED_ENV = ["PLUGIN_ROOT", "PLUGIN_DATA"];

export function readServers(folders: PluginFolders): { servers: Map<string, McpServerSpec>; problems: string[] } {
  const servers = new Map<string, McpServerSpec>();
  const problems: string[] = [];
  const { $schema, mcpServers, ...others } = readObject(folders.root, "mcp.json");
  if ($schema !== schemaUrl("mcp")) throw new Error("mcp.json: $schema is not the one that goes with plugin.json");
  const unknown = Object.keys(others);
  if (unknown.length > 0) throw new Error(`mcp.json: ${unknown.join(", ")} is not a known field`);
  if (!isRecord(mcpServers)) throw new Error("mcp.json needs an mcpServers object");
  for (const [name, entry] of Object.entries(mcpServers)) {
    try {
      servers.set(name, serverOf(entry, folders));
    } catch (error) {
      problems.push(`MCP server ${name}: ${errorMessage(error)}`);
    }
  }
  return { servers, problems };
}

function serverOf(entry: unknown, folders: PluginFolders): McpServerSpec {
  const parsed = entrySchema.safeParse(entry);
  if (!parsed.success) throw new Error(problemsOf(parsed.error));
  const server = parsed.data;
  if (server.type !== "stdio") {
    return {
      type: server.type === "sse" ? "sse" : "http",
      url: checkedUrl(server.url),
      headers: checkedHeaders(server.headers ?? {}),
    };
  }
  const env = server.env ?? {};
  const reserved = Object.keys(env).filter((key) => RESERVED_ENV.includes(key));
  if (reserved.length > 0) throw new Error(`env may not set ${reserved.join(", ")}`);
  return {
    command: commandPath(folders.root, server.command),
    args: (server.args ?? []).map((arg) => expandFolders(arg, folders)),
    literalEnv: {
      ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, expandFolders(value, folders)])),
      PLUGIN_ROOT: folders.root,
      PLUGIN_DATA: folders.data,
    },
    cwd: workingFolder(server.cwd, folders),
  };
}

function workingFolder(cwd: string | undefined, folders: PluginFolders): string {
  if (cwd === undefined) return folders.root;
  const [, which, rest = ""] = /^(\.|\$\{PLUGIN_ROOT\}|\$\{PLUGIN_DATA\})((?:\/.*)?)$/.exec(cwd) ?? [];
  if (which === undefined || cwd === ".") throw new Error("cwd must begin with ./, ${PLUGIN_ROOT} or ${PLUGIN_DATA}");
  const base = which === "${PLUGIN_DATA}" ? folders.data : folders.root;
  const folder = insidePlugin(folders.root, `.${rest}`, base);
  if (!statSync(folder).isDirectory()) throw new Error("cwd is not a folder");
  return folder;
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function checkedUrl(raw: string): string {
  if (!URL.canParse(raw)) throw new Error("url must be an absolute address");
  const url = new URL(raw);
  if (url.username || url.password || raw.includes("#")) throw new Error("url may not hold a user name or a # part");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const version = isIP(host);
  const local = host === "localhost" || (version !== 0 && loopback.check(host, version === 6 ? "ipv6" : "ipv4"));
  if (url.protocol === "https:" || (url.protocol === "http:" && local)) return url.href;
  throw new Error("url must use https, or http on this machine");
}

function checkedHeaders(headers: Record<string, string>): Record<string, string> {
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[^\t\x20-\x7E\x80-\xFF]/.test(value))
      throw new Error(`the header ${JSON.stringify(name)} cannot be sent`);
    if (seen.has(name.toLowerCase())) throw new Error(`the header ${name} is there twice`);
    seen.add(name.toLowerCase());
  }
  return headers;
}
