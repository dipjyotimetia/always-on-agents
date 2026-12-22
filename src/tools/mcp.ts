import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { networkEnv } from "./proxy.js";
import type { ToolDef, ToolInputSchema } from "../agent/types.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { isRecord, isStringArray, parseJson, problemsOf, stringField } from "../util/json.js";
import { log } from "../ops/log.js";

/**
 * MCP servers configured in DATA_DIR/mcp.json:
 *
 *   { "servers": { "github": { "command": "github-mcp", "args": ["stdio"],
 *                              "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } } } }
 *
 * Each server gets the variables listed in its env block (with ${VAR}
 * expanded from the runtime environment), PATH, and the MCP SDK's defaults
 * (HOME, USER, LOGNAME, SHELL, TERM), and the machine's proxy settings, never the runtime's API keys. Servers run
 * as the runtime's user outside the sandbox, so only configure ones you trust.
 * Tools are exposed as mcp__<server>__<tool>; the policy default for them is ask.
 */
export type McpServerSpec = {
  command: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
};

export type McpConfig = { servers: Record<string, McpServerSpec> };

/** Strict: a key such as "disabled" that other programs know would otherwise be ignored, and the server started. */
const mcpServerSpecSchema = z.strictObject({
  /** Written by many programs; stdio is the only kind here. */
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
}) satisfies z.ZodType<McpServerSpec>;

export function loadMcpConfig(file: string): McpConfig {
  if (!existsSync(file)) return { servers: {} };
  const raw = parseJson(readFileSync(file, "utf8"));
  if (!isRecord(raw)) throw new Error(`${file} must hold a JSON object`);
  const { servers: listed, mcpServers, ...others } = raw;
  const unknown = Object.keys(others);
  if (unknown.length > 0) throw new Error(`${file}: unknown ${unknown.join(", ")}; the servers go under "servers"`);
  if (listed !== undefined && mcpServers !== undefined)
    throw new Error(`${file} has both "servers" and "mcpServers"; keep one`);
  const entries = listed ?? mcpServers ?? {};
  if (!isRecord(entries)) throw new Error(`${file}: servers must be an object`);
  const servers: Record<string, McpServerSpec> = {};
  for (const [name, spec] of Object.entries(entries)) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) throw new Error(`invalid MCP server name: ${name}`);
    if (!isRecord(spec) || stringField(spec, "command") === undefined)
      throw new Error(`MCP server ${name} needs a command; add a remote server in the control UI instead`);
    const parsed = mcpServerSpecSchema.safeParse(spec);
    if (!parsed.success) throw new Error(`${file}: MCP server ${name}: ${problemsOf(parsed.error)}`);
    const { type: _stdio, ...server } = parsed.data;
    servers[name] = server;
  }
  return { servers };
}

export function expandEnv(env: Record<string, string> = {}): Record<string, string> {
  const { PATH: systemPath = "/usr/bin:/bin" } = process.env;
  const out: Record<string, string> = { PATH: systemPath };
  for (const [key, value] of Object.entries(env)) {
    out[key] = value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
      const found = process.env[name];
      if (found === undefined)
        log.warn("mcp.variable_unset", {
          variable: name,
          message: `mcp.json gives ${key} the value of ${name}, which is not set`,
        });
      return found ?? "";
    });
  }
  return out;
}

/** `remote` holds the server's own name of each offered tool. */
type Connected = { client: Client; tools: ToolDef[]; remote: Map<string, string> };

/** The longest name that model providers accept. */
const MAX_NAME = 64;

/** The server a tool name belongs to: when one server's name starts another's, the longest that fits. */
function ownerOf(name: string, servers: readonly string[]): string | undefined {
  return servers.filter((server) => name.startsWith(`mcp__${server}__`)).sort((a, b) => b.length - a.length)[0];
}

/**
 * The name a server's tool is offered under. A name that providers would refuse, or that
 * reads as another server's, is rewritten with a hash of the original, so that no two tools
 * share one. It depends only on the names in mcp.json, because approvals and rules store it.
 */
export function mcpToolName(server: string, tool: string, servers: readonly string[]): string {
  const plain = `mcp__${server}__${tool}`;
  const clash = ownerOf(plain, servers) !== server;
  const name = `mcp__${server}__${tool.replace(clash ? /[^A-Za-z0-9-]+/g : /[^A-Za-z0-9_-]/g, "-")}`;
  if (name === plain && name.length <= MAX_NAME) return name;
  const hash = createHash("sha256").update(plain).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_NAME - hash.length - 1)}_${hash}`;
}

const MCP_CALL_TIMEOUT_MS = 120_000;

/** Every tool a server offers, following nextCursor pages. */
async function listAllTools(client: Client) {
  const tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const listed = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...listed.tools);
    cursor = listed.nextCursor;
    if (!cursor) break;
  }
  return tools;
}

export class McpManager {
  private readonly connected = new Map<string, Promise<Connected | undefined>>();

  readonly #config: McpConfig;

  constructor(config: McpConfig) {
    this.#config = config;
  }

  get serverNames(): string[] {
    return Object.keys(this.#config.servers);
  }

  private connect(name: string): Promise<Connected | undefined> {
    let pending = this.connected.get(name);
    const spec = this.#config.servers[name];
    if (!spec) return Promise.resolve(undefined);
    if (!pending) {
      pending = (async () => {
        try {
          const transport = new StdioClientTransport({
            command: spec.command,
            args: spec.args ?? [],
            env: { ...networkEnv({ credentials: true }), ...expandEnv(spec.env) },
            ...(spec.cwd ? { cwd: spec.cwd } : {}),
            stderr: "ignore",
          });
          const client = new Client({ name: "always-on-agents", version: "0.2.0" });
          await client.connect(transport);
          // A server that exits is started again on its next use, not kept as a dead connection.
          client.onclose = () => {
            if (this.connected.get(name) !== pending) return;
            this.connected.delete(name);
            log.warn("mcp.disconnected", { server: name });
          };
          const listed = await listAllTools(client).catch(async (error: unknown) => {
            await client.close().catch(() => undefined);
            throw error;
          });
          const tools: ToolDef[] = [];
          const remote = new Map<string, string>();
          for (const tool of listed) {
            const local = mcpToolName(name, tool.name, this.serverNames);
            // Providers refuse a list that names a tool twice.
            if (remote.has(local)) continue;
            remote.set(local, tool.name);
            tools.push({
              name: local,
              description: `[MCP ${name}] ${tool.description ?? tool.name}`.slice(0, 1024),
              inputSchema: normalizeSchema(tool.inputSchema),
            });
          }
          return { client, tools, remote };
        } catch (error) {
          log.error("mcp.connect_failed", { server: name, error: errorMessage(error) });
          this.connected.delete(name);
          return undefined;
        }
      })();
      this.connected.set(name, pending);
    }
    return pending;
  }

  async listTools(servers?: string[]): Promise<ToolDef[]> {
    const names = (servers ?? this.serverNames).filter((name) => name in this.#config.servers);
    const results = await Promise.all(names.map((name) => this.connect(name)));
    return results.flatMap((item) => item?.tools ?? []);
  }

  async callTool(
    fullName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; content: string }> {
    const server = ownerOf(fullName, this.serverNames);
    if (server === undefined) throw new Error(`no MCP server offers ${fullName}`);
    const connected = await this.connect(server);
    if (!connected) throw new Error(`MCP server ${server} is unavailable`);
    const tool = connected.remote.get(fullName);
    if (tool === undefined) throw new Error(`unknown MCP tool: ${fullName}`);
    // From here on a failure may carry the server's own words.
    const remote = (error: unknown): never => {
      if (signal?.aborted) throw error;
      throw new UntrustedError(errorMessage(error));
    };
    const result = await connected.client
      .callTool({ name: tool, arguments: args }, undefined, {
        timeout: MCP_CALL_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      })
      .catch(remote);
    const content = Array.isArray(result.content)
      ? result.content
          .map((block: { type: string; text?: string }) =>
            block.type === "text" ? (block.text ?? "") : `[${block.type} content]`,
          )
          .join("\n")
      : JSON.stringify(result);
    return { ok: !result.isError, content };
  }

  async close(): Promise<void> {
    const all = await Promise.allSettled(this.connected.values());
    this.connected.clear();
    await Promise.allSettled(
      all.map((item) => (item.status === "fulfilled" && item.value ? item.value.client.close() : Promise.resolve())),
    );
  }
}

function normalizeSchema(schema: unknown): ToolInputSchema {
  if (isRecord(schema)) {
    const { type, properties, required, $defs, definitions } = schema;
    if (type === "object") {
      return {
        type: "object",
        properties: isRecord(properties) ? properties : {},
        ...(isStringArray(required) ? { required } : {}),
        // What a $ref in the properties points to.
        ...(isRecord($defs) ? { $defs } : {}),
        ...(isRecord(definitions) ? { definitions } : {}),
      };
    }
  }
  return { type: "object", properties: {} };
}
