import { existsSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { networkEnv } from "./proxy.js";
import type { ToolDef, ToolInputSchema } from "../agent/types.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { isRecord, isStringArray, parseJson, stringField } from "../util/json.js";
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

const mcpServerSpecSchema = z.object({
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
}) satisfies z.ZodType<McpServerSpec>;

export function loadMcpConfig(file: string): McpConfig {
  if (!existsSync(file)) return { servers: {} };
  const raw = parseJson(readFileSync(file, "utf8"));
  if (!isRecord(raw)) throw new Error(`${file} must hold a JSON object`);
  const { servers: listed, mcpServers } = raw;
  const entries = listed ?? mcpServers ?? {};
  if (!isRecord(entries)) throw new Error(`${file}: servers must be an object`);
  const servers: Record<string, McpServerSpec> = {};
  for (const [name, spec] of Object.entries(entries)) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) throw new Error(`invalid MCP server name: ${name}`);
    if (!isRecord(spec) || stringField(spec, "command") === undefined) throw new Error(`MCP server ${name} needs a command`);
    const parsed = mcpServerSpecSchema.safeParse(spec);
    if (!parsed.success) throw new Error(`invalid MCP server ${name}: ${parsed.error.message.slice(0, 200)}`);
    servers[name] = parsed.data;
  }
  return { servers };
}

export function expandEnv(env: Record<string, string> = {}): Record<string, string> {
  const { PATH: systemPath = "/usr/bin:/bin" } = process.env;
  const out: Record<string, string> = { PATH: systemPath };
  for (const [key, value] of Object.entries(env)) {
    out[key] = value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => process.env[name] ?? "");
  }
  return out;
}

type Connected = { client: Client; tools: ToolDef[] };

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
  private connected = new Map<string, Promise<Connected | undefined>>();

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
          const tools: ToolDef[] = listed.map((tool) => ({
            name: `mcp__${name}__${tool.name}`.slice(0, 64),
            description: `[MCP ${name}] ${tool.description ?? tool.name}`.slice(0, 1024),
            inputSchema: normalizeSchema(tool.inputSchema),
          }));
          return { client, tools };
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

  async callTool(fullName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; content: string }> {
    const match = fullName.match(/^mcp__([a-zA-Z0-9_-]+)__(.+)$/);
    if (!match) throw new Error(`not an MCP tool: ${fullName}`);
    const [, server, toolPrefix] = match;
    if (server === undefined || toolPrefix === undefined) throw new Error(`not an MCP tool: ${fullName}`);
    const connected = await this.connect(server);
    if (!connected) throw new Error(`MCP server ${server} is unavailable`);
    // From here on a failure may carry the server's own words.
    const remote = (error: unknown): never => {
      if (signal?.aborted) throw error;
      throw new UntrustedError(errorMessage(error));
    };
    const listed = await listAllTools(connected.client).catch(remote);
    const tool = listed.find((item) => `mcp__${server}__${item.name}`.slice(0, 64) === fullName) ??
      listed.find((item) => item.name === toolPrefix);
    if (!tool) throw new Error(`unknown MCP tool: ${fullName}`);
    const result = await connected.client.callTool(
      { name: tool.name, arguments: args },
      undefined,
      { timeout: MCP_CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    ).catch(remote);
    const content = Array.isArray(result.content)
      ? result.content.map((block: { type: string; text?: string }) =>
        block.type === "text" ? block.text ?? "" : `[${block.type} content]`).join("\n")
      : JSON.stringify(result);
    return { ok: !result.isError, content };
  }

  async close(): Promise<void> {
    const all = await Promise.allSettled([...this.connected.values()]);
    this.connected.clear();
    await Promise.allSettled(all.map((item) =>
      item.status === "fulfilled" && item.value ? item.value.client.close() : Promise.resolve()));
  }
}

function normalizeSchema(schema: unknown): ToolInputSchema {
  if (isRecord(schema)) {
    const { type, properties, required } = schema;
    if (type === "object") {
      return {
        type: "object",
        properties: isRecord(properties) ? properties : {},
        ...(isStringArray(required) ? { required } : {}),
      };
    }
  }
  return { type: "object", properties: {} };
}
