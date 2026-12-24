import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  Client,
  type RequestOptions,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { networkEnv } from "../core/proxy.js";
import type { ToolDef } from "../agent/types.js";
import { mcpFetch } from "../mcp/fetch.js";
import {
  listingMethod,
  type ListingRequest,
  listingRequest,
  listingTools,
  readListing,
  toolSchema,
} from "../mcp/listings.js";
import { CLIENT_NAME, CLIENT_VERSION, McpConfigError } from "../mcp/protocol.js";
import { resultText } from "../mcp/render.js";
import { quiet, uncheckedOutput } from "../mcp/sdk-options.js";
import { toolDescription } from "../policy/untrusted.js";
import { abortable } from "../util/abort.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { isRecord, parseJsonFile, problemsOf, stringField } from "../util/json.js";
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
export type StdioServerSpec = {
  command: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  /** Given as written: `${NAME}` in it stays as it is. */
  literalEnv?: Record<string, string> | undefined;
  cwd?: string | undefined;
};

/** A server at an address, which only a plugin can name here: its transport is the one declared, with no other tried. */
export type HttpServerSpec = { type: "http" | "sse"; url: string; headers: Record<string, string> };

export type McpServerSpec = StdioServerSpec | HttpServerSpec;

export type McpConfig = { servers: Record<string, McpServerSpec> };

/** Strict: a key such as "disabled" that other programs know would otherwise be ignored, and the server started. */
const mcpServerSpecSchema = z.strictObject({
  /** Written by many programs; stdio is the only kind here. */
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
}) satisfies z.ZodType<StdioServerSpec>;

export function loadMcpConfig(file: string): McpConfig {
  if (!existsSync(file)) return { servers: {} };
  const raw = parseJsonFile(file, readFileSync(file, "utf8"));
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

/** The environment a server is started with, besides what every one gets. */
export function serverEnv(spec: StdioServerSpec): Record<string, string> {
  return { ...expandEnv(spec.env), ...spec.literalEnv };
}

type Offered = {
  tools: ToolDef[];
  /** The server's own name of each of its tools, by the name it is offered under. */
  remote: Map<string, string>;
  /** The runtime's own tools for the server's resources and prompts, by the same. */
  listings: Map<string, ListingRequest["method"]>;
};

type Connected = Offered & { client: Client };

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

/**
 * How long a server may take to say whether it knows the current protocol. The SDK asks a
 * process started only for that, because some older servers exit on a question they do not
 * know. One that stays silent is spoken to as before 2026-07-28.
 */
const PROBE_TIMEOUT_MS = 10_000;

/** How long a run waits for its servers' lists, as for the remote ones. One that starts later is there for the next run. */
const LIST_WAIT_MS = 20_000;
/** For one that runs already: it may be busy with another run's call, and its last list will do. */
const REFRESH_WAIT_MS = 1_500;

function transportFor(spec: McpServerSpec) {
  if ("command" in spec) {
    return new StdioClientTransport({
      command: spec.command,
      args: spec.args ?? [],
      env: { ...networkEnv({ credentials: true }), ...serverEnv(spec) },
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      stderr: "ignore",
    });
  }
  const url = new URL(spec.url);
  const shared = { fetch: mcpFetch({ url: spec.url, issuer: "" }), requestInit: { headers: spec.headers } };
  if (spec.type === "sse") return new SSEClientTransport(url, shared);
  return new StreamableHTTPClientTransport(url, { ...shared, redirectPolicy: "same-origin" });
}

export class McpManager {
  private readonly connected = new Map<string, Promise<Connected | undefined>>();

  readonly #config: McpConfig;
  readonly #problems = new Map<string, string>();
  readonly #closed = new AbortController();
  /** Of the servers that have not finished starting. */
  readonly #starting = new Set<ReturnType<typeof transportFor>>();

  constructor(config: McpConfig) {
    this.#config = config;
  }

  get serverNames(): string[] {
    return Object.keys(this.#config.servers);
  }

  /** Why a server could not be reached the last time, or undefined when it could or was not tried. */
  problemOf(name: string): string | undefined {
    return this.#problems.get(name);
  }

  private connect(name: string): Promise<Connected | undefined> {
    const spec = this.#config.servers[name];
    if (!spec) return Promise.resolve(undefined);
    const started = this.connected.get(name);
    if (started) return started;
    const pending = this.open(name, spec).then(
      (connected) => {
        this.#problems.delete(name);
        // A server that exits is started again on its next use, not kept as a dead connection.
        connected.client.onclose = () => {
          if (this.connected.get(name) !== pending) return;
          this.connected.delete(name);
          log.warn("mcp.disconnected", { server: name });
        };
        return connected;
      },
      (error: unknown) => {
        const problem = errorMessage(error);
        this.#problems.set(name, problem.slice(0, 300));
        log.error("mcp.connect_failed", { server: name, error: problem });
        this.connected.delete(name);
        return undefined;
      },
    );
    this.connected.set(name, pending);
    return pending;
  }

  private async open(name: string, spec: McpServerSpec): Promise<Connected> {
    const client = new Client(
      { name: CLIENT_NAME, version: CLIENT_VERSION },
      {
        versionNegotiation: {
          mode: "auto",
          ...("command" in spec ? { probe: { timeoutMs: PROBE_TIMEOUT_MS } } : {}),
        },
        logger: quiet,
        jsonSchemaValidator: uncheckedOutput,
      },
    );
    const { signal } = this.#closed;
    const transport = transportFor(spec);
    this.#starting.add(transport);
    try {
      await client.connect(transport, { signal });
    } finally {
      this.#starting.delete(transport);
    }
    try {
      return { client, ...(await this.offered(name, client, { signal })) };
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  private async offered(name: string, client: Client, options: RequestOptions): Promise<Offered> {
    const tools: ToolDef[] = [];
    const remote = new Map<string, string>();
    const capabilities = client.getServerCapabilities();
    const local = (tool: string) => mcpToolName(name, tool, this.serverNames);
    for (const tool of capabilities?.tools ? (await client.listTools(undefined, options)).tools : []) {
      const offered = local(tool.name);
      // Providers refuse a list that names a tool twice.
      if (remote.has(offered)) continue;
      remote.set(offered, tool.name);
      tools.push({
        name: offered,
        description: `[MCP ${name}] ${toolDescription(tool.description ?? tool.name)}`.slice(0, 1024),
        inputSchema: toolSchema(tool.inputSchema),
      });
    }
    const listings: Offered["listings"] = new Map();
    const nameOf = (tool: string) => {
      const offered = local(tool);
      const method = listingMethod(tool);
      if (method && !remote.has(offered)) listings.set(offered, method);
      return offered;
    };
    const offers = { resources: capabilities?.resources !== undefined, prompts: capabilities?.prompts !== undefined };
    for (const tool of await listingTools(client, name, nameOf, offers, options)) {
      if (listings.has(tool.name)) tools.push(tool);
    }
    return { tools, remote, listings };
  }

  /** What the servers offer now. One that does not answer in time is left out, or keeps the list it gave before. */
  async listTools(signal?: AbortSignal, waitMs = LIST_WAIT_MS): Promise<ToolDef[]> {
    const wait = AbortSignal.any([AbortSignal.timeout(waitMs), ...(signal ? [signal] : [])]);
    const results = await Promise.all(this.serverNames.map((name) => this.current(name, wait)));
    signal?.throwIfAborted();
    return results.flatMap((item) => item?.tools ?? []);
  }

  private async current(name: string, wait: AbortSignal): Promise<Connected | undefined> {
    const running = this.connected.has(name);
    const connected = await abortable(wait, () => this.connect(name)).catch(() => undefined);
    if (!connected || !running) return connected;
    // A server may add and drop tools while it runs.
    const signal = AbortSignal.any([wait, AbortSignal.timeout(REFRESH_WAIT_MS)]);
    const now = await this.offered(name, connected.client, { signal }).catch(() => undefined);
    return Object.assign(connected, now);
  }

  async callTool(
    fullName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; content: string; raw: unknown }> {
    const server = ownerOf(fullName, this.serverNames);
    if (server === undefined) throw new Error(`no MCP server offers ${fullName}`);
    const connected = await this.connect(server);
    if (!connected) throw new Error(`MCP server ${server} is unavailable`);
    const tool = connected.remote.get(fullName);
    const listing = connected.listings.get(fullName);
    const options = { timeout: MCP_CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) };
    try {
      if (listing) {
        const request = listingRequest(listing, args);
        const read = await readListing(connected.client, request, options);
        return { ok: true, content: resultText(read), raw: read };
      }
      if (tool === undefined) throw new McpConfigError(`unknown MCP tool: ${fullName}`);
      const result = await connected.client.callTool({ name: tool, arguments: args }, options);
      return { ok: !result.isError, content: resultText(result), raw: result };
    } catch (error) {
      if (signal?.aborted || error instanceof McpConfigError) throw error;
      // The failure may carry the server's own words.
      throw new UntrustedError(errorMessage(error));
    }
  }

  async close(): Promise<void> {
    this.#closed.abort(new Error("the agent is stopping"));
    // One that is still starting may never answer: the shutdown ends it and does not wait.
    await Promise.allSettled([...this.#starting].map((transport) => transport.close()));
    const started = [...this.connected.values()].map((item) => abortable(AbortSignal.timeout(1_000), () => item));
    const all = await Promise.allSettled(started);
    this.connected.clear();
    await Promise.allSettled(
      all.map((item) => (item.status === "fulfilled" && item.value ? item.value.client.close() : Promise.resolve())),
    );
  }
}
