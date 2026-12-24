import { z } from "zod";
import type { ToolCall, ToolDef, ToolResult } from "../agent/types.js";
import type { Db } from "../core/db.js";
import type { DiscoveredServer } from "../http/ui/types.js";
import { askOperator } from "../permissions/ask.js";
import { cutText } from "../policy/untrusted.js";
import { UntrustedError } from "../util/errors.js";
import { recordOrEmpty, stringField, type JsonObject } from "../util/json.js";
import { requestMeta, usingServer, type OpenServer } from "./connection.js";
import { extensionCall, followTask, loadServerSkill, SKILL_TOOL, TASK_TOOL, runTaskTool } from "./extensions.js";
import { listingMethod, listingRequest, readListing } from "./listings.js";
import { definitionsFor, describe } from "./offers.js";
import type { McpSession } from "./operator-requests.js";
import { McpConfigError, localToolName, parseLocalToolName } from "./protocol.js";
import { resultText } from "./render.js";
import { safeMcpMessage } from "./sdk.js";
import {
  listEnabledRuntime,
  loadMcpRuntime,
  loadMcpRuntimeByName,
  recordMcpStatus,
  type RuntimeMcpServer,
} from "./store.js";

/**
 * A call as it is stored while it waits for approval. It is read back from the
 * database when the operator approves, so it is parsed again rather than trusted.
 */
const preparedCallSchema = z.object({
  method: z.enum(["tools/call", "resources/read", "prompts/get", "tasks", "skills"]),
  params: z.record(z.string(), z.unknown()),
  label: z.string(),
  readOnly: z.boolean(),
  tool: z
    .object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.unknown().optional(),
    })
    .optional(),
});

type PreparedCall = z.infer<typeof preparedCallSchema>;

/** The session a call runs for, and what the runtime knows about how far to trust it. */
export type McpCallOrigin = {
  inboxId: string;
  sessionKey: string;
  /** True once the session has read untrusted content. */
  tainted?: boolean;
  /** The operator has an "ask first" rule for this tool, whatever the server's approval mode. */
  askFirst?: boolean;
  /** True in a subagent, which may not ask the operator for approval. */
  subagent?: boolean;
};

/** How long a run waits at its start for one server to list its tools. */
const LIST_TIMEOUT_MS = 20_000;

export async function mcpToolDefinitions(db: Db, signal: AbortSignal): Promise<ToolDef[]> {
  const lists = await Promise.all(
    listEnabledRuntime(db).map(async (server) => {
      try {
        return await definitionsFor(db, server, AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]));
      } catch (error) {
        if (signal.aborted) throw error;
        recordMcpStatus(db, server.id, safeMcpMessage(error), null);
        return [];
      }
    }),
  );
  return lists.flat();
}

/**
 * Run a tool of a dashboard-configured server, or defer it for approval. The
 * result is text from a remote server: callers must treat it as untrusted. Throws
 * UntrustedError when the server failed, because its message may be the server's.
 */
export async function executeMcpTool(
  opts: McpCallOrigin & {
    db: Db;
    call: ToolCall;
    signal: AbortSignal;
    guard: <T>(work: () => T) => T;
  },
): Promise<ToolResult | null> {
  const parsed = parseLocalToolName(opts.call.name);
  if (!parsed) return null;
  try {
    const server = loadMcpRuntimeByName(opts.db, parsed.serverName);
    if (!server?.enabled) return fail(opts.call.id, "MCP server is disabled");
    const prepared = await prepare(
      opts.db,
      server,
      opts.call.name,
      parsed.remoteName,
      opts.call.arguments,
      opts.signal,
    );
    if (opts.askFirst === true || needsApproval(server, prepared.readOnly, opts.tainted === true)) {
      if (opts.subagent) {
        return fail(
          opts.call.id,
          "needs operator approval. Do not retry; include this request in your report so the parent agent can ask for approval.",
        );
      }
      const deferredId = opts.guard(() => deferCall(opts.db, server, prepared, opts.inboxId, opts.sessionKey));
      return {
        toolCallId: opts.call.id,
        ok: true,
        content: `deferred:${deferredId}`,
        deferred: true,
        deferredId,
      };
    }
    const result = await invoke(opts.db, server, prepared, opts.signal, opts);
    return ok(opts.call.id, result);
  } catch (error) {
    if (opts.signal.aborted) throw error;
    if (error instanceof McpConfigError) return fail(opts.call.id, error.message);
    throw new UntrustedError(safeMcpMessage(error));
  }
}

export async function executeApprovedMcp(opts: {
  db: Db;
  args: JsonObject;
  inboxId: string;
  sessionKey: string;
  signal: AbortSignal;
}): Promise<{ status: "ok"; result: string; untrusted: true }> {
  const serverId = stringField(opts.args, "serverId") ?? "";
  const { prepared: stored } = opts.args;
  const prepared = preparedCallSchema.safeParse(stored);
  if (!serverId || !prepared.success) throw new McpConfigError("stored MCP call is invalid");
  const server = loadMcpRuntime(opts.db, serverId);
  if (!server?.enabled) throw new McpConfigError("MCP server is disabled");
  const text = await invoke(opts.db, server, prepared.data, opts.signal, opts).catch((error: unknown) => {
    if (opts.signal.aborted || error instanceof McpConfigError) throw error;
    throw new UntrustedError(safeMcpMessage(error));
  });
  // The text comes from the remote server, so the session that reads it becomes tainted.
  return { status: "ok", result: text, untrusted: true };
}

export async function testMcpServer(db: Db, id: string, signal: AbortSignal): Promise<DiscoveredServer> {
  const server = loadMcpRuntime(db, id);
  if (!server) throw new McpConfigError("MCP server was not found");
  try {
    return await usingServer(db, server, signal, async ({ client, options }) => {
      const discovered = describe(client);
      if (server.features.tools) discovered.toolCount = (await client.listTools(undefined, options)).tools.length;
      recordMcpStatus(db, id, null, discovered);
      return discovered;
    });
  } catch (error) {
    if (signal.aborted) throw error;
    const message = safeMcpMessage(error);
    recordMcpStatus(db, id, message, null);
    throw new Error(message);
  }
}

async function prepare(
  db: Db,
  server: RuntimeMcpServer,
  localName: string,
  remoteName: string,
  args: JsonObject,
  signal: AbortSignal,
): Promise<PreparedCall> {
  const listing = listingMethod(remoteName);
  if (listing) {
    if (!(listing === "prompts/get" ? server.features.prompts : server.features.resources))
      throw new McpConfigError(`${listing.split("/")[0]} are disabled for this server`);
    const { method, params } = listingRequest(listing, args);
    return { method, params, label: "uri" in params ? params.uri : params.name, readOnly: true };
  }
  if (remoteName === SKILL_TOOL) {
    if (!server.features.skills) throw new McpConfigError("skills are disabled for this server");
    return extensionCall(remoteName, args);
  }
  if (!server.features.tools) throw new McpConfigError("tools are disabled for this server");
  if (remoteName === TASK_TOOL) return extensionCall(remoteName, args);
  const tool = await usingServer(db, server, signal, async ({ client, options }) =>
    (await client.listTools(undefined, options)).tools.find(
      (item: { name: string }) => localToolName(server.name, item.name) === localName,
    ),
  );
  if (!tool) throw new McpConfigError("MCP tool is not available");
  const description = typeof tool.description === "string" ? tool.description : undefined;
  return {
    method: "tools/call",
    params: { name: tool.name, arguments: args },
    label: tool.name,
    readOnly: tool.annotations?.readOnlyHint === true,
    tool: {
      name: tool.name,
      ...(description !== undefined ? { description } : {}),
      inputSchema: tool.inputSchema,
    },
  };
}

/** The most of one answer that a run reads. */
const MAX_TEXT = 16_000;

async function invoke(
  db: Db,
  server: RuntimeMcpServer,
  prepared: PreparedCall,
  signal: AbortSignal,
  session: McpSession,
): Promise<string> {
  const text = await usingServer(db, server, signal, (open) => send(db, open, prepared, session), session);
  return cutText(text, MAX_TEXT);
}

async function send(db: Db, open: OpenServer, { method, params }: PreparedCall, session: McpSession): Promise<string> {
  const { client, tasks, options } = open;
  switch (method) {
    case "resources/read":
    case "prompts/get":
      return resultText(await readListing(client, listingRequest(method, params), options, requestMeta(open)));
    case "tasks":
      return await runTaskTool(db, open, session, {
        taskId: stringField(params, "taskId") ?? "",
        action: stringField(params, "action") ?? "",
      });
    case "skills":
      return await loadServerSkill(open, session, {
        uri: stringField(params, "uri") ?? "",
        file: stringField(params, "file") ?? "",
      });
    case "tools/call": {
      const name = stringField(params, "name") ?? "";
      const { arguments: args } = params;
      // The SDK mirrors some arguments into headers, as the listed schema says.
      await client.listTools(undefined, options);
      const outcome = await tasks.callTool({ name, arguments: recordOrEmpty(args), ...requestMeta(open) }, options);
      if (outcome.kind === "task") return await followTask(db, open, session, outcome.task.taskId);
      const text = resultText(outcome.result);
      return outcome.result.isError ? `mcp error: ${text}` : text;
    }
  }
}

function deferCall(
  db: Db,
  server: RuntimeMcpServer,
  prepared: PreparedCall,
  inboxId: string,
  sessionKey: string,
): string {
  return askOperator(
    db,
    { inboxId, sessionKey, toolName: "mcp_tool", args: { serverId: server.id, prepared } },
    (id) => `Approval required for MCP ${server.name} ${prepared.label} (${id})`,
    {},
  );
}

/**
 * "writes" trusts the server's read-only hint only while the session is clean:
 * once it has read untrusted content, even a read can carry data out in its
 * arguments, so it waits for the operator like web_fetch does.
 */
function needsApproval(server: RuntimeMcpServer, readOnly: boolean, tainted: boolean): boolean {
  if (server.approval === "never") return false;
  if (server.approval === "always") return true;
  return !readOnly || tainted;
}

function ok(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: true, content };
}

function fail(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: false, content };
}
