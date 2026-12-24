import type { ToolDef } from "../agent/types.js";
import type { Db } from "../core/db.js";
import type { DiscoveredServer } from "../http/ui/types.js";
import { needsSignIn, usingServer, type OpenServer } from "./connection.js";
import { extensionTools } from "./extensions.js";
import { toolDescription } from "../policy/untrusted.js";
import { listingTools, toolSchema } from "./listings.js";
import { MCP_PROTOCOL_VERSION, localToolName, stripHeaderAnnotations } from "./protocol.js";
import { recordMcpStatus, type RuntimeMcpServer } from "./store.js";

/** What a server offers, as tools for the model. */

/** The most tools of one server that a run is offered. */
const MAX_TOOLS = 64;

export async function definitionsFor(db: Db, server: RuntimeMcpServer, signal: AbortSignal): Promise<ToolDef[]> {
  if (needsSignIn(server)) return [];
  return await usingServer(db, server, signal, async (open) => {
    const tools = server.features.tools ? (await open.client.listTools(undefined, open.options)).tools : undefined;
    recordMcpStatus(db, server.id, null, { ...describe(open.client), ...(tools ? { toolCount: tools.length } : {}) });
    return [
      ...serverTools(server.name, tools ?? []),
      ...(await listingTools(
        open.client,
        server.name,
        (tool) => localToolName(server.name, tool),
        server.features,
        open.options,
      )),
      ...(await extensionTools(open)),
    ];
  });
}

type ListedTools = Awaited<ReturnType<OpenServer["client"]["listTools"]>>["tools"];

function serverTools(serverName: string, tools: ListedTools): ToolDef[] {
  const defs = new Map<string, ToolDef>();
  for (const tool of tools) {
    if (defs.size >= MAX_TOOLS) break;
    // The runtime's own names, for what is not a tool on the server.
    if (tool.name.startsWith("nightporter_") || !/^[A-Za-z0-9_./-]{1,128}$/.test(tool.name)) continue;
    const name = localToolName(serverName, tool.name);
    // Providers refuse a list that names a tool twice.
    if (defs.has(name)) continue;
    const about = `${tool.annotations?.readOnlyHint ? "Read-only. " : ""}${toolDescription(tool.description ?? tool.title ?? tool.name)}`;
    defs.set(name, {
      name,
      description: `[MCP ${serverName}] ${about}`.slice(0, 2000),
      inputSchema: toolSchema(stripHeaderAnnotations(tool.inputSchema)),
    });
  }
  return [...defs.values()];
}

export function describe(client: OpenServer["client"]): DiscoveredServer {
  const discovered = client.getDiscoverResult();
  const info = client.getServerVersion();
  const capabilities = client.getServerCapabilities();
  const instructions = client.getInstructions();
  return {
    protocolVersion: client.getNegotiatedProtocolVersion() ?? MCP_PROTOCOL_VERSION,
    supportedVersions: discovered?.supportedVersions ?? [],
    ...(info ? { server: { name: info.name, version: info.version } } : {}),
    capabilities: capabilities ? Object.keys(capabilities).filter((key) => key !== "experimental") : [],
    ...(typeof instructions === "string" ? { instructions: instructions.slice(0, 500) } : {}),
  };
}
