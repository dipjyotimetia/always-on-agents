import { type Db, isSessionTainted } from "../core/db.js";
import { type DeferredCall, getDeferredCall, markDeferredExecuted, markDeferredFailed } from "./defer.js";
import { enqueueOutbox } from "../outbox/store.js";
import { formatExternal, parseExternalArgs } from "../outbox/external.js";
import { loadPolicy, type Policy } from "../policy/policy.js";
import { recordToolCall } from "../ops/tool-log.js";
import type { ToolCallOutcome } from "../http/ui/types.js";
import { createHash } from "node:crypto";
import type { Config } from "../core/config.js";
import type { McpManager } from "../tools/mcp.js";
import { SECRET_TOOLS, SYSTEM_TOOLS } from "../agent/tool-sets.js";
import { executeSystemTool, returnsUntrusted } from "../agent/system-tools.js";
import { policyVerdict, targetCheck } from "../agent/verdict.js";
import { resultText } from "../agent/dispatch-context.js";
import { BROWSER_TOOLS, runBrowserTool, storedTarget, type BrowserManager } from "../tools/browser.js";
import {
  describeUse,
  parseSecretFill,
  parseSecretUse,
  recordSecretAccess,
  type SecretBroker,
} from "../secrets/broker.js";
import { checkSecretFill, performSecretFill, performSecretUse } from "../secrets/use.js";
import { PLUGIN_TOOL_PREFIX, type PluginHost } from "../plugins/host.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { executeApprovedMcp } from "../mcp/bridge.js";
import { localToolName } from "../mcp/protocol.js";
import { loadMcpRuntime } from "../mcp/store.js";
import { isStringArray, parseJson, recordOrEmpty, stringField } from "../util/json.js";
import { saveAttachment, type AttachmentReader } from "../tools/attachments.js";
import { APPROVABLE_RUNTIME_TOOLS, executeTool } from "../agent/tool-registry.js";
import { completeExchanges, parseTranscript } from "../agent/transcript.js";

/**
 * Execute an approved deferred call using the *stored* arguments only.
 * Never regenerates args from the model.
 */
export async function executeApprovedCall(opts: ApprovedCallOptions): Promise<{ ok: boolean; result: unknown }> {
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
    return done;
  } catch (error) {
    record("stopped");
    throw error;
  }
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
};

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
      ? "aoa_read_resource"
      : method === "prompts/get"
        ? "aoa_get_prompt"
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

  const args = recordOrEmpty(parseJson(row.arguments_json));
  const idemKey = createHash("sha256")
    .update(`${row.id}:${row.tool_name}:${row.arguments_json}`)
    .digest("hex")
    .slice(0, 24);

  const secrets = opts.secrets;
  const denied = deniedNow(opts, row.tool_name, args);
  if (SECRET_TOOLS.has(row.tool_name)) {
    if (secrets) return await executeSecretUse({ ...opts, secrets, row, args, idemKey, denied });
    opts.guard(() => markDeferredFailed(opts.db, row.id, "no secrets are configured"));
    return { ok: false, result: { error: "no secrets are configured" } };
  }

  if (row.tool_name === "browser_fill_secrets") return await executeSecretFill({ ...opts, row, args, denied });

  if (denied !== undefined) {
    opts.guard(() => markDeferredFailed(opts.db, row.id, denied));
    return { ok: false, result: { error: denied } };
  }

  try {
    let result: unknown;
    switch (row.tool_name) {
      case "send_external": {
        const message = parseExternalArgs(args);
        if (typeof message === "string") throw new Error(message);
        const to = message.to.join(", ");
        // The outbox routes it: an email connector, the delivery webhook, or the chat.
        result = { queued: true, to, subject: message.subject };
        opts.guard(() => {
          enqueueOutbox(opts.db, {
            inboxId: row.inbox_id,
            channel: "external",
            body: formatExternal(message),
            meta: { deferredId: row.id, to, subject: message.subject, external: message },
            idempotencyKey: `exec:${idemKey}`,
          });
          markDeferredExecuted(opts.db, row.id, result);
        });
        return { ok: true, result };
      }
      case "mcp_tool": {
        const claim = opts.guard(
          () =>
            opts.db.query("INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)").run(row.id)
              .changes,
        );
        if (!claim) throw new Error("previous request outcome unknown; verify at the service");
        result = await executeApprovedMcp({
          db: opts.db,
          args,
          inboxId: row.inbox_id,
          sessionKey: row.session_key,
          signal: opts.signal,
        });
        break;
      }
      default: {
        if (APPROVABLE_RUNTIME_TOOLS.has(row.tool_name)) {
          if (!opts.config) throw new Error("runtime config unavailable for approved tool");
          const config = opts.config;
          // The same handler as an allowed call, so an untrusted session still stamps
          // inferred_untrusted provenance and a fork inherits the taint. The call and
          // its executed mark commit together, so a crash cannot run it twice.
          result = opts.guard(() => {
            const stored = opts.db
              .query<{ transcript_json: string }, [string, string]>(
                "SELECT transcript_json FROM sessions WHERE session_key = ? AND inbox_id = ?",
              )
              .get(row.session_key, row.inbox_id);
            const before = isSessionTainted(opts.db, row.inbox_id, row.session_key);
            const taint = { value: before };
            const output = executeTool(
              {
                db: opts.db,
                config,
                inboxId: row.inbox_id,
                sessionKey: row.session_key,
                taint,
                ...(secrets ? { secrets } : {}),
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
            markDeferredExecuted(opts.db, row.id, value);
            return value;
          });
          return { ok: true, result };
        }
        const isMcp = row.tool_name.startsWith("mcp__");
        const isBrowser = BROWSER_TOOLS.has(row.tool_name);
        const isPlugin = row.tool_name.startsWith(PLUGIN_TOOL_PREFIX);
        const isAttachment = row.tool_name === "read_email_attachment";
        if (!SYSTEM_TOOLS.has(row.tool_name) && !isMcp && !isBrowser && !isPlugin && !isAttachment)
          throw new Error("unsupported approved action");
        if (!opts.config) throw new Error("runtime config unavailable for approved tool");
        // Side effects run at most once: a crash mid-call needs a fresh decision.
        const claim = opts.guard(
          () =>
            opts.db.query("INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)").run(row.id)
              .changes,
        );
        if (!claim) throw new Error("previous attempt outcome unknown; check the workspace before approving again");
        if (isMcp) {
          if (!opts.mcp) throw new Error("no MCP servers are configured");
          const output = await opts.mcp.callTool(row.tool_name, args, opts.signal);
          if (!output.ok) throw new UntrustedError(output.content.slice(0, 2000));
          result = { tool: row.tool_name, output: output.content.slice(0, 20_000), untrusted: true };
        } else if (isBrowser) {
          if (!opts.browser) throw new Error("browser control is turned off");
          const output = await runBrowserTool(
            opts.config,
            opts.browser,
            row.session_key,
            row.tool_name,
            args,
            storedTarget(row.tool_name, args),
          );
          result = { tool: row.tool_name, output: output.content.slice(0, 20_000), untrusted: output.untrusted };
        } else if (isPlugin) {
          if (!opts.plugins) throw new Error("no plugins are running");
          const { idempotencyKey: _ignored, ...input } = args;
          const output = resultText(await opts.plugins.callTool(row.tool_name, input, opts.signal));
          result = { tool: row.tool_name, output: output.slice(0, 20_000), untrusted: true };
        } else if (isAttachment) {
          if (!opts.readAttachment) throw new Error("email is not configured");
          const output = await saveAttachment(opts.config, opts.readAttachment, args, opts.signal);
          result = { tool: row.tool_name, output: output.slice(0, 20_000), untrusted: true };
        } else {
          const { config } = opts;
          const refused =
            row.tool_name === "search_files" || row.tool_name === "web_fetch"
              ? targetCheck(
                  { db: opts.db, config, policy: opts.policy ?? loadPolicy(config.policyPath) },
                  row.tool_name,
                  true,
                )
              : undefined;
          const output = await executeSystemTool(config, row.tool_name, args, opts.signal, refused);
          result = {
            tool: row.tool_name,
            output: output.slice(0, 20_000),
            untrusted: returnsUntrusted(config, row.tool_name, args, output),
          };
        }
        break;
      }
    }
    if (secrets) result = secrets.redactValue(result);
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

/**
 * Run an approved secret use. The catalog is checked again, since it may have changed
 * since the request, and the session must still be free of untrusted content.
 */
async function executeSecretUse(opts: {
  db: Db;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
  config?: Config;
  secrets: SecretBroker;
  row: DeferredCall;
  args: Record<string, unknown>;
  idemKey: string;
  denied: string | undefined;
}): Promise<{ ok: boolean; result: unknown }> {
  const { db, row, secrets } = opts;
  const use = parseSecretUse(row.tool_name, opts.args);
  const audit = (outcome: "used" | "failed" | "denied", detail?: string) => {
    if (typeof use === "string") return;
    opts.guard(() =>
      recordSecretAccess(db, {
        secret: use.secret,
        inboxId: row.inbox_id,
        sessionKey: row.session_key,
        tool: row.tool_name,
        target: describeUse(use),
        outcome,
        deferredId: row.id,
        ...(detail ? { detail } : {}),
      }),
    );
  };
  const failWith = (message: string, outcome: "failed" | "denied" = "failed") => {
    audit(outcome, message);
    opts.guard(() => markDeferredFailed(db, row.id, message));
    return { ok: false, result: { error: message } };
  };
  if (typeof use === "string") return failWith(use);
  if (opts.denied !== undefined) return failWith(opts.denied, "denied");
  if (!opts.config) return failWith("runtime config unavailable for approved tool");
  if (isSessionTainted(db, row.inbox_id, row.session_key)) {
    return failWith("secrets are off for this session because it has read untrusted content", "denied");
  }
  const problem = secrets.check(use);
  if (problem) return failWith(problem, "denied");
  // Side effects run at most once: a crash mid-call needs a fresh decision.
  const claim = opts.guard(
    () => db.query("INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)").run(row.id).changes,
  );
  if (!claim)
    return failWith("previous attempt outcome unknown; check the service or workspace before approving again");
  try {
    const out = await performSecretUse({
      config: opts.config,
      broker: secrets,
      use,
      signal: opts.signal,
      idempotencyKey: opts.idemKey,
    });
    const result = {
      tool: row.tool_name,
      secret: use.secret,
      output: out.content.slice(0, 20_000),
      untrusted: out.untrusted,
    };
    audit("used", out.status !== undefined ? `HTTP ${out.status}` : undefined);
    opts.guard(() => markDeferredExecuted(db, row.id, result));
    return { ok: true, result };
  } catch (err) {
    return failWith(secrets.redact(errorMessage(err)));
  }
}

/**
 * Fill secrets into the page the operator approved. The tab must still show that
 * page and those fields, and the catalog must still allow it.
 */
async function executeSecretFill(opts: {
  db: Db;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
  config?: Config;
  secrets?: SecretBroker;
  browser?: BrowserManager;
  row: DeferredCall;
  args: Record<string, unknown>;
  denied: string | undefined;
}): Promise<{ ok: boolean; result: unknown }> {
  const { db, row, args, secrets, browser, config } = opts;
  const fill = parseSecretFill(args);
  const page = stringField(args, "page") ?? "";
  const { elements } = args;
  const audit = (outcome: "used" | "failed" | "denied", detail?: string) => {
    if (typeof fill === "string") return;
    opts.guard(() => {
      for (const { secret } of fill.fields) {
        recordSecretAccess(db, {
          secret,
          inboxId: row.inbox_id,
          sessionKey: row.session_key,
          tool: row.tool_name,
          target: `fill a field on ${page}`,
          outcome,
          deferredId: row.id,
          ...(detail ? { detail } : {}),
        });
      }
    });
  };
  const failWith = (message: string, outcome: "failed" | "denied" = "failed", untrusted = false) => {
    audit(outcome, message);
    opts.guard(() => markDeferredFailed(db, row.id, message, untrusted));
    return { ok: false, result: untrusted ? { error: message, untrusted } : { error: message } };
  };
  if (typeof fill === "string") return failWith(fill);
  if (opts.denied !== undefined) return failWith(opts.denied, "denied");
  if (!config || !secrets || !browser) return failWith("secrets or browser control are turned off");
  if (!isStringArray(elements)) return failWith("the stored request does not name its fields");
  const problem = checkSecretFill(secrets, fill, page);
  if (problem) return failWith(problem, "denied");
  const claim = opts.guard(
    () => db.query("INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)").run(row.id).changes,
  );
  if (!claim) return failWith("previous attempt outcome unknown; look at the page before asking again");
  try {
    const out = await performSecretFill({
      config,
      broker: secrets,
      browser,
      key: row.session_key,
      fill,
      expected: { page, elements },
    });
    const result = { tool: row.tool_name, output: out.content.slice(0, 20_000), untrusted: out.untrusted };
    audit("used");
    opts.guard(() => markDeferredExecuted(db, row.id, result));
    return { ok: true, result };
  } catch (error) {
    return failWith(secrets.redact(errorMessage(error)), "failed", error instanceof UntrustedError);
  }
}
