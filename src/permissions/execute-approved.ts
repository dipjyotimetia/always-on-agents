import type { Db } from "../core/db.js";
import type { CredentialStore } from "./proxy.js";
import { proxiedFetch } from "./proxy.js";
import {
  type DeferredCall,
  getDeferredCall,
  markDeferredExecuted,
  markDeferredFailed,
} from "./defer.js";
import { enqueueOutbox } from "../outbox/store.js";
import { formatExternal, parseExternalArgs } from "../outbox/external.js";
import { createHash } from "node:crypto";
import type { Config } from "../core/config.js";
import type { McpManager } from "../tools/mcp.js";
import { executeSystemTool, SYSTEM_TOOLS } from "../agent/dispatch.js";
import { BROWSER_TOOLS, runBrowserTool, type BrowserManager } from "../tools/browser.js";
import { describeUse, parseSecretUse, recordSecretAccess, type SecretBroker } from "../secrets/broker.js";
import { performSecretUse } from "../secrets/use.js";
import { isSessionTainted } from "../core/db.js";
import { errorMessage } from "../util/errors.js";
import { executeApprovedMcp } from "../mcp/bridge.js";
import { parseJson, recordOrEmpty } from "../util/json.js";
import { commandsReachNetwork } from "../tools/sandbox.js";
import { APPROVABLE_RUNTIME_TOOLS, executeTool } from "../agent/tool-registry.js";
import { completeExchanges, parseTranscript } from "../agent/transcript.js";

/** Stored tool arguments; the fields proxied_request reads are named. */
type ProxiedRequestArgs = Record<string, unknown> & {
  credential?: unknown;
  url?: unknown;
  method?: unknown;
  body?: unknown;
};

/**
 * Execute an approved deferred call using the *stored* arguments only.
 * Never regenerates args from the model.
 */
export async function executeApprovedCall(opts: {
  db: Db;
  inboxId: string;
  sessionKey: string;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
  credentials: CredentialStore;
  deferredId: string;
  config?: Config;
  mcp?: McpManager;
  browser?: BrowserManager;
  secrets?: SecretBroker;
}): Promise<{ ok: boolean; result: unknown }> {
  const row = getDeferredCall(opts.db, opts.deferredId);
  if (!row || row.inbox_id !== opts.inboxId || row.session_key !== opts.sessionKey) throw new Error(`unknown deferred call: ${opts.deferredId}`);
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

  const args: ProxiedRequestArgs = recordOrEmpty(parseJson(row.arguments_json));
  const idemKey = createHash("sha256")
    .update(`${row.id}:${row.tool_name}:${row.arguments_json}`)
    .digest("hex")
    .slice(0, 24);

  const secrets = opts.secrets;
  const brokered = secrets && (row.tool_name === "run_with_secret" ||
    (row.tool_name === "proxied_request" && secrets.spec(String(args.credential ?? "api"))));
  if (brokered) return await executeSecretUse({ ...opts, secrets, row, args, idemKey });
  if (row.tool_name === "run_with_secret") {
    opts.guard(() => markDeferredFailed(opts.db, row.id, "no secrets are configured"));
    return { ok: false, result: { error: "no secrets are configured" } };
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
        const claim = opts.guard(() => opts.db.prepare(
          "INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)",
        ).run(row.id).changes);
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
      case "proxied_request": {
        const credential = String(args.credential ?? "api");
        const url = String(args.url ?? "");
        const claim = opts.guard(() => opts.db.prepare(
          "INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)",
        ).run(row.id).changes);
        if (!claim) throw new Error("previous request outcome unknown; verify at the service");
        const response = await proxiedFetch(opts.credentials, {
          credential,
          url,
          method: String(args.method ?? "POST"),
          idempotencyKey: idemKey,
          signal: opts.signal,
          body: args.body ? String(args.body) : undefined,
        });
        result = response;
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
            const stored = opts.db.query<{ transcript_json: string }, [string, string]>(
              "SELECT transcript_json FROM sessions WHERE session_key = ? AND inbox_id = ?",
            ).get(row.session_key, row.inbox_id);
            const output = executeTool({
              db: opts.db, config, inboxId: row.inbox_id, sessionKey: row.session_key, credentials: opts.credentials,
              taint: { value: isSessionTainted(opts.db, row.inbox_id, row.session_key) },
              eventIds: [],
              // A fork approved later copies the session as it was saved when the call was deferred.
              forkSnapshot: () => completeExchanges(parseTranscript(stored?.transcript_json ?? "[]")),
            }, { id: `approved-${row.id}`, name: row.tool_name, arguments: args });
            if (!output.ok) throw new Error(output.content);
            const value = { tool: row.tool_name, output: output.content };
            markDeferredExecuted(opts.db, row.id, value);
            return value;
          });
          return { ok: true, result };
        }
        const isMcp = row.tool_name.startsWith("mcp__");
        const isBrowser = BROWSER_TOOLS.has(row.tool_name);
        if (!SYSTEM_TOOLS.has(row.tool_name) && !isMcp && !isBrowser) throw new Error("unsupported approved action");
        if (!opts.config) throw new Error("runtime config unavailable for approved tool");
        // Side effects run at most once: a crash mid-call needs a fresh decision.
        const claim = opts.guard(() => opts.db.prepare(
          "INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)",
        ).run(row.id).changes);
        if (!claim) throw new Error("previous attempt outcome unknown; check the workspace before approving again");
        if (isMcp) {
          if (!opts.mcp) throw new Error("no MCP servers are configured");
          const output = await opts.mcp.callTool(row.tool_name, args, opts.signal);
          if (!output.ok) throw new Error(output.content.slice(0, 2000));
          result = { tool: row.tool_name, output: output.content.slice(0, 20_000), untrusted: true };
        } else if (isBrowser) {
          if (!opts.browser) throw new Error("browser control is turned off");
          const output = await runBrowserTool(opts.config, opts.browser, row.session_key, row.tool_name, args);
          result = { tool: row.tool_name, output: output.content.slice(0, 20_000), untrusted: output.untrusted };
        } else {
          const output = await executeSystemTool(opts.config, row.tool_name, args, opts.signal);
          result = { tool: row.tool_name, output: output.slice(0, 20_000), untrusted: row.tool_name === "web_fetch" ||
            (row.tool_name === "run_command" && opts.config !== undefined && commandsReachNetwork(opts.config)) };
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
    opts.guard(() => markDeferredFailed(opts.db, row.id, message));
    return { ok: false, result: { error: message } };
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
}): Promise<{ ok: boolean; result: unknown }> {
  const { db, row, secrets } = opts;
  const use = parseSecretUse(row.tool_name, opts.args);
  const audit = (outcome: "used" | "failed" | "denied", detail?: string) => {
    if (typeof use === "string") return;
    opts.guard(() => recordSecretAccess(db, {
      secret: use.secret, inboxId: row.inbox_id, sessionKey: row.session_key, tool: row.tool_name,
      target: describeUse(use), outcome, deferredId: row.id, ...(detail ? { detail } : {}),
    }));
  };
  const failWith = (message: string, outcome: "failed" | "denied" = "failed") => {
    audit(outcome, message);
    opts.guard(() => markDeferredFailed(db, row.id, message));
    return { ok: false, result: { error: message } };
  };
  if (typeof use === "string") return failWith(use);
  if (!opts.config) return failWith("runtime config unavailable for approved tool");
  if (isSessionTainted(db, row.inbox_id, row.session_key)) {
    return failWith("secrets are off for this session because it has read untrusted content", "denied");
  }
  const problem = secrets.check(use);
  if (problem) return failWith(problem, "denied");
  // Side effects run at most once: a crash mid-call needs a fresh decision.
  const claim = opts.guard(() => db.prepare(
    "INSERT OR IGNORE INTO deferred_execution_attempts (deferred_id) VALUES (?)",
  ).run(row.id).changes);
  if (!claim) return failWith("previous attempt outcome unknown; check the service or workspace before approving again");
  try {
    const out = await performSecretUse({
      config: opts.config, broker: secrets, use, signal: opts.signal, idempotencyKey: opts.idemKey,
    });
    const result = { tool: row.tool_name, secret: use.secret, output: out.content.slice(0, 20_000), untrusted: out.untrusted };
    audit("used", out.status !== undefined ? `HTTP ${out.status}` : undefined);
    opts.guard(() => markDeferredExecuted(db, row.id, result));
    return { ok: true, result };
  } catch (err) {
    return failWith(secrets.redact(errorMessage(err)));
  }
}
