import { type Db, isSessionTainted } from "../core/db.js";
import {
  claimExecution,
  type DeferredCall,
  getDeferredCall,
  keptOutput,
  markDeferredExecuted,
  markDeferredFailed,
} from "./defer.js";
import { executeSecretFill, executeSecretUse } from "./execute-secrets.js";
import { enqueueOutbox } from "../outbox/store.js";
import { formatExternal, parseExternalArgs } from "../outbox/external.js";
import { loadPolicy, type Policy } from "../policy/policy.js";
import { markRead } from "../memory/store.js";
import { recordToolCall } from "../ops/tool-log.js";
import type { ToolCallOutcome } from "../http/ui/types.js";
import { createHash } from "node:crypto";
import type { Config } from "../core/config.js";
import type { McpManager } from "../tools/mcp.js";
import { SECRET_TOOLS, SYSTEM_TOOLS } from "../agent/tool-sets.js";
import { executeSystemTool, noteWrite, returnsUntrusted } from "../agent/system-tools.js";
import { policyVerdict, targetCheck } from "../agent/verdict.js";
import { resultText } from "../agent/dispatch-context.js";
import { BROWSER_TOOLS, runBrowserTool, storedTarget, type BrowserManager } from "../tools/browser.js";
import { NOT_RUN, type SeenFiles, splitSeen } from "../tools/seen-files.js";
import type { HookContext } from "../plugins/bundle/run-hooks.js";
import type { SecretBroker } from "../secrets/broker.js";
import { PLUGIN_TOOL_PREFIX, type PluginHost } from "../plugins/host.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { executeApprovedMcp } from "../mcp/bridge.js";
import { localToolName } from "../mcp/protocol.js";
import { loadMcpRuntime } from "../mcp/store.js";
import { parseJson, recordOrEmpty, stringField, type JsonObject } from "../util/json.js";
import { saveAttachment, type AttachmentReader } from "../tools/attachments.js";
import { APPROVABLE_RUNTIME_TOOLS, executeTool } from "../agent/tool-registry.js";
import { completeExchanges, parseTranscript } from "../agent/transcript.js";

/**
 * Execute an approved deferred call using the *stored* arguments only.
 * Never regenerates args from the model.
 */
export async function executeApprovedCall(
  opts: ApprovedCallOptions,
): Promise<{ ok: boolean; result: unknown; context?: HookContext[] }> {
  const row = getDeferredCall(opts.db, opts.deferredId);
  // A result that is only read again is not a new call.
  if (row?.status !== "approved" || !opts.config) return await runApprovedCall(opts);
  const { config, secrets } = opts;
  const started = Date.now();
  const tainted = isSessionTainted(opts.db, opts.inboxId, opts.sessionKey);
  const record = (outcome: ToolCallOutcome, reason?: string, output?: string) =>
    recordToolCall(opts.db, config, {
      inboxId: opts.inboxId,
      sessionKey: opts.sessionKey,
      agent: "main",
      tool: row.tool_name,
      args: recordOrEmpty(parseJson(row.arguments_json)),
      outcome,
      tainted,
      durationMs: Date.now() - started,
      output,
      redact: secrets && ((text) => secrets.redact(text)),
      reason: reason ?? `approved by ${row.resolved_by ?? "the operator"}`,
    });
  try {
    const done = await runApprovedCall(opts);
    const { error, output, untrusted } = recordOrEmpty(done.result);
    const quiet = untrusted === true || ["run_command", "run_with_secret"].includes(row.tool_name);
    record(
      done.ok ? "ok" : "failed",
      done.ok || quiet || typeof error !== "string" ? undefined : error,
      untrusted === true && typeof output === "string" ? output : undefined,
    );
    const context = await tellPlugins(opts, row, done);
    return context.length > 0 ? { ...done, context } : done;
  } catch (error) {
    record("stopped");
    throw error;
  }
}

/** The hooks that hear of a call after it ran. They were asked before it waited. */
async function tellPlugins(
  opts: ApprovedCallOptions,
  row: DeferredCall,
  { ok, result }: { ok: boolean; result: unknown },
): Promise<HookContext[]> {
  const hooks = opts.plugins?.bundles.hooks;
  const { error, output } = recordOrEmpty(result);
  const neverRan =
    !ok && typeof error === "string" && (error.startsWith(NOT_RUN) || /^(denied by policy|expired before)/.test(error));
  if (!hooks?.has("PostToolUse") || neverRan) return [];
  const { name, arguments: args } = ruledCall(opts.db, row.tool_name, storedCall(row).args);
  const shown = error ?? output ?? result;
  return await hooks.afterTool(
    opts,
    { id: callIdOf(opts, row), name, args },
    name.startsWith("mcp_") ? { content: [{ type: "text", text: resultText(shown) }], isError: !ok } : shown,
  );
}

/** The model's own id of the call that waited, which its result in the conversation still has. */
function callIdOf({ db }: ApprovedCallOptions, row: DeferredCall): string {
  const stored = db
    .query<{ transcript_json: string }, [string, string]>(
      "SELECT transcript_json FROM sessions WHERE session_key = ? AND inbox_id = ?",
    )
    .get(row.session_key, row.inbox_id);
  const waited = parseTranscript(stored?.transcript_json ?? "[]").find(
    (message) => message.role === "tool" && message.content.startsWith(`deferred:${row.id}`),
  );
  return waited?.role === "tool" ? waited.toolCallId : row.id;
}

type ApprovedCallOptions = {
  db: Db;
  inboxId: string;
  sessionKey: string;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
  deferredId: string;
  config?: Config;
  /** The run's policy, so a broken edit of policy.json keeps the last good copy here too. */
  policy?: Policy;
  mcp?: McpManager;
  plugins?: PluginHost;
  browser?: BrowserManager;
  secrets?: SecretBroker;
  readAttachment?: AttachmentReader;
  /** The run's own, so that a note read by an approved call counts as read. */
  memoryRead?: Map<string, string>;
};

/** The arguments to run a stored call with, and what its files were when the operator was asked. */
const storedCall = (row: DeferredCall) => splitSeen(row.tool_name, recordOrEmpty(parseJson(row.arguments_json)));

/** The tool name and arguments that rules know a stored call by. */
function ruledCall(
  db: Db,
  tool: string,
  args: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } {
  if (tool === "send_external") return { name: "request_approval", arguments: args };
  if (tool === "browser_fill_secrets") return { name: tool, arguments: { url: args["page"] } };
  if (tool !== "mcp_tool") return { name: tool, arguments: args };
  const { method, params } = recordOrEmpty(args["prepared"]);
  const remote =
    method === "resources/read"
      ? "nightporter_read_resource"
      : method === "prompts/get"
        ? "nightporter_get_prompt"
        : (stringField(recordOrEmpty(params), "name") ?? "");
  const server = loadMcpRuntime(db, stringField(args, "serverId") ?? "")?.name ?? "";
  return { name: localToolName(server, remote), arguments: recordOrEmpty(recordOrEmpty(params)["arguments"]) };
}

/**
 * Why a stored call may not run although it was approved: a deny wins, as it does over a grant in the
 * SDK engine. The rule may be newer than the request, or a link may lead somewhere else by now.
 */
function deniedNow(opts: ApprovedCallOptions, tool: string, args: Record<string, unknown>): string | undefined {
  const { db, config, plugins } = opts;
  if (!config) return undefined;
  const verdict = policyVerdict(
    {
      db,
      config,
      policy: opts.policy ?? loadPolicy(config.policyPath),
      taint: { value: false },
      ...(plugins ? { plugins } : {}),
    },
    { id: opts.deferredId, ...ruledCall(db, tool, args) },
  );
  return verdict.decision === "deny" ? `denied by policy: ${verdict.reason}` : undefined;
}

async function runApprovedCall(opts: ApprovedCallOptions): Promise<{ ok: boolean; result: unknown }> {
  const row = getDeferredCall(opts.db, opts.deferredId);
  if (!row || row.inbox_id !== opts.inboxId || row.session_key !== opts.sessionKey)
    throw new Error(`unknown deferred call: ${opts.deferredId}`);
  if (row.status === "executed" || row.status === "failed") {
    return { ok: row.status === "executed", result: parseJson(row.result_json ?? "null") };
  }
  if (row.status !== "approved") {
    throw new Error(`deferred call ${opts.deferredId} is ${row.status}, not approved`);
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    opts.guard(() => markDeferredFailed(opts.db, row.id, "expired before execution"));
    return { ok: false, result: { error: "expired before execution" } };
  }

  const { args, seen } = storedCall(row);
  const { secrets } = opts;
  const denied = deniedNow(opts, row.tool_name, args);
  const failWith = (error: string) => {
    opts.guard(() => markDeferredFailed(opts.db, row.id, error));
    return { ok: false, result: { error } };
  };
  if (SECRET_TOOLS.has(row.tool_name)) {
    if (!secrets) return failWith("no secrets are configured");
    return await executeSecretUse({ ...opts, secrets, row, args, idemKey: idempotencyKey(row), denied });
  }
  if (row.tool_name === "browser_fill_secrets") return await executeSecretFill({ ...opts, row, args, denied });
  if (denied !== undefined) return failWith(denied);

  try {
    // These two commit what they do together with the call's executed mark.
    if (row.tool_name === "send_external") return { ok: true, result: queueExternal(opts, row, args) };
    if (APPROVABLE_RUNTIME_TOOLS.has(row.tool_name)) return { ok: true, result: runRuntimeTool(opts, row, args) };
    const raw =
      row.tool_name === "mcp_tool" ? await callDashboardMcp(opts, row, args) : await runHostTool(opts, row, args, seen);
    const result = secrets ? secrets.redactValue(raw) : raw;
    opts.guard(() => markDeferredExecuted(opts.db, row.id, result));
    return { ok: true, result };
  } catch (err) {
    const raw = errorMessage(err);
    const message = secrets ? secrets.redact(raw) : raw;
    const untrusted = err instanceof UntrustedError;
    opts.guard(() => markDeferredFailed(opts.db, row.id, message, untrusted));
    return { ok: false, result: untrusted ? { error: message, untrusted } : { error: message } };
  }
}

/** The same for every attempt at a stored call, so a receiver can drop a repeat. */
function idempotencyKey(row: DeferredCall): string {
  return createHash("sha256").update(`${row.id}:${row.tool_name}:${row.arguments_json}`).digest("hex").slice(0, 24);
}

/** Hand an approved message to the outbox, which routes it: an email connector, the delivery webhook, or the chat. */
function queueExternal(opts: ApprovedCallOptions, row: DeferredCall, args: JsonObject): JsonObject {
  const message = parseExternalArgs(args);
  if (typeof message === "string") throw new Error(message);
  const to = message.to.join(", ");
  const result = { queued: true, to, subject: message.subject };
  opts.guard(() => {
    enqueueOutbox(opts.db, {
      inboxId: row.inbox_id,
      channel: "external",
      body: formatExternal(message),
      meta: { deferredId: row.id, to, subject: message.subject, external: message },
      idempotencyKey: `exec:${idempotencyKey(row)}`,
    });
    markDeferredExecuted(opts.db, row.id, result);
  });
  return result;
}

/**
 * Run one of the runtime's own tools with the same handler as an allowed call, so an untrusted
 * session still stamps inferred_untrusted provenance and a fork inherits the taint. The call and
 * its executed mark commit together, so a crash cannot run it twice.
 */
function runRuntimeTool(opts: ApprovedCallOptions, row: DeferredCall, args: JsonObject): JsonObject {
  const { db, config, secrets } = opts;
  if (!config) throw new Error("runtime config unavailable for approved tool");
  const { path: note } = args;
  // The operator saw what it says and approved replacing the note.
  if (opts.memoryRead && row.tool_name === "write_memory" && typeof note === "string")
    markRead(opts.memoryRead, config.memoryDir, note);
  return opts.guard(() => {
    const stored = db
      .query<{ transcript_json: string }, [string, string]>(
        "SELECT transcript_json FROM sessions WHERE session_key = ? AND inbox_id = ?",
      )
      .get(row.session_key, row.inbox_id);
    const before = isSessionTainted(db, row.inbox_id, row.session_key);
    const taint = { value: before };
    const output = executeTool(
      {
        db,
        config,
        inboxId: row.inbox_id,
        sessionKey: row.session_key,
        taint,
        ...(secrets ? { secrets } : {}),
        ...(opts.memoryRead ? { memoryRead: opts.memoryRead } : {}),
        eventIds: [],
        // A fork approved later copies the session as it was saved when the call was deferred.
        forkSnapshot: () => completeExchanges(parseTranscript(stored?.transcript_json ?? "[]")),
      },
      { id: `approved-${row.id}`, name: row.tool_name, arguments: args },
    );
    if (!output.ok) throw new Error(output.content);
    // Set when the tool returned what an untrusted session wrote, such as a memory file.
    const value = {
      tool: row.tool_name,
      output: secrets ? secrets.redact(output.content) : output.content,
      ...(taint.value && !before ? { untrusted: true } : {}),
    };
    markDeferredExecuted(db, row.id, value);
    return value;
  });
}

async function callDashboardMcp(opts: ApprovedCallOptions, row: DeferredCall, args: JsonObject): Promise<unknown> {
  if (!opts.guard(() => claimExecution(opts.db, row.id)))
    throw new Error("previous request outcome unknown; verify at the service");
  return await executeApprovedMcp({
    db: opts.db,
    args,
    inboxId: row.inbox_id,
    sessionKey: row.session_key,
    signal: opts.signal,
  });
}

/** Run a tool that reaches outside the database: files, commands, the web, the browser, MCP servers and plugins. */
async function runHostTool(
  opts: ApprovedCallOptions,
  row: DeferredCall,
  args: JsonObject,
  seen?: SeenFiles,
): Promise<JsonObject> {
  const { config } = opts;
  const tool = row.tool_name;
  const run = hostToolRunner(opts, row, args, seen);
  if (!run) throw new Error("unsupported approved action");
  if (!config) throw new Error("runtime config unavailable for approved tool");
  // A crash mid-call needs a fresh decision.
  if (!opts.guard(() => claimExecution(opts.db, row.id)))
    throw new Error("previous attempt outcome unknown; check the workspace before approving again");
  const { output, untrusted } = await run(config);
  // Before the cut, which could go through the middle of a secret.
  return { tool, output: keptOutput(opts.secrets?.redact(output) ?? output), untrusted };
}

type HostToolRunner = (config: Config) => Promise<{ output: string; untrusted: boolean }>;

/** How to run a stored call, by the kind of tool it names; undefined for a tool that approval cannot run. */
function hostToolRunner(
  opts: ApprovedCallOptions,
  row: DeferredCall,
  args: JsonObject,
  seen?: SeenFiles,
): HostToolRunner | undefined {
  const { mcp, browser, plugins, readAttachment, signal } = opts;
  const tool = row.tool_name;
  if (tool.startsWith("mcp__")) {
    return async () => {
      if (!mcp) throw new Error("no MCP servers are configured");
      const result = await mcp.callTool(tool, args, signal);
      if (!result.ok) throw new UntrustedError(result.content.slice(0, 2000));
      return { output: result.content, untrusted: true };
    };
  }
  if (BROWSER_TOOLS.has(tool)) {
    return async (config) => {
      if (!browser) throw new Error("browser control is turned off");
      const target = storedTarget(tool, args);
      const result = await runBrowserTool(config, browser, row.session_key, tool, args, target);
      return { output: result.content, untrusted: result.untrusted };
    };
  }
  if (tool.startsWith(PLUGIN_TOOL_PREFIX)) {
    return async () => {
      if (!plugins) throw new Error("no plugins are running");
      const { idempotencyKey: _ignored, ...input } = args;
      return { output: resultText(await plugins.callTool(tool, input, signal)), untrusted: true };
    };
  }
  if (tool === "read_email_attachment") {
    return async (config) => {
      if (!readAttachment) throw new Error("email is not configured");
      return { output: await saveAttachment(config, readAttachment, args, signal), untrusted: true };
    };
  }
  if (!SYSTEM_TOOLS.has(tool)) return undefined;
  return async (config) => {
    const policy = opts.policy ?? loadPolicy(config.policyPath);
    const refused =
      tool === "search_files" || tool === "web_fetch"
        ? targetCheck({ db: opts.db, config, policy }, tool, true)
        : undefined;
    const output = await executeSystemTool(config, tool, args, signal, refused, seen);
    const { inbox_id: inboxId, session_key: sessionKey } = row;
    noteWrite(opts.db, config, tool, args, { sessionKey, tainted: isSessionTainted(opts.db, inboxId, sessionKey) });
    return { output, untrusted: returnsUntrusted(opts.db, config, tool, args, output) };
  };
}
