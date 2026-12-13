import { createHash } from "node:crypto";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import {
  readMemoryFile,
  writeMemoryFile,
  type MemoryProvenance,
} from "../memory/store.js";
import { verifyProgressFile } from "../memory/verify.js";
import { enqueueOutbox } from "../outbox/store.js";
import { classifyRisk, createDeferredCall } from "../permissions/defer.js";
import type { CredentialStore } from "../permissions/proxy.js";
import type { SecretBroker } from "../secrets/broker.js";
import { createFollowup } from "../timers/store.js";
import { insertEvent } from "../inbox/store.js";
import { proposeSkill, readSkill } from "../memory/skills.js";
import { searchTranscripts } from "../memory/search.js";
import { randomUUID } from "node:crypto";
import type { ToolCall, ToolDef, ToolInputSchema, ToolResult } from "./types.js";
import { errorMessage } from "../util/errors.js";
import { inboxAccount, walletView } from "../wallet/ledger.js";
import { asRecord, parseJson, stringField } from "../util/json.js";
import { parseExternalArgs } from "../outbox/external.js";

export type ToolContext = {
  db: Db;
  config: Config;
  inboxId: string;
  sessionKey: string;
  credentials: CredentialStore;
  /** Secrets from DATA_DIR/secrets.json (1Password or env); values never reach the model. */
  secrets?: SecretBroker;
  /** Shared by a run and its subagents; set once untrusted content enters the context. */
  taint?: { value: boolean };
  /** Ids of the events this run handles; keeps spawn_task ids stable across retries. */
  eventIds?: number[];
};

const idempotencyKey = {
  type: "string",
  description: "Optional key so a retried call returns the stored result.",
};

function objectSchema(
  properties: Record<string, unknown>,
  required?: string[],
): ToolInputSchema {
  return {
    type: "object",
    properties: { ...properties, idempotencyKey },
    ...(required ? { required } : {}),
    additionalProperties: false,
  };
}

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "read_memory",
    description: "Read a memory file relative to the memory directory.",
    inputSchema: objectSchema(
      {
        path: {
          type: "string",
          description: "Path relative to the memory directory, such as notes/preferences.md.",
        },
      },
      ["path"],
    ),
  },
  {
    name: "write_memory",
    description:
      "Write a memory file (not instructions.md). Set provenance: user|agent|inferred_untrusted|verified.",
    inputSchema: objectSchema(
      {
        path: {
          type: "string",
          description: "Path relative to the memory directory.",
        },
        content: { type: "string", description: "Full file contents to write." },
        provenance: {
          type: "string",
          enum: ["user", "agent", "inferred_untrusted", "verified"],
          description: "Where this memory came from.",
        },
      },
      ["path", "content"],
    ),
  },
  {
    name: "set_followup",
    description: "Schedule a one-shot follow-up that wakes via the inbox.",
    inputSchema: objectSchema({
      inSeconds: {
        type: "number",
        description: "Seconds from now until the follow-up fires.",
      },
      in_seconds: {
        type: "number",
        description: "Alias of inSeconds.",
      },
      note: { type: "string", description: "Why this follow-up exists." },
    }),
  },
  {
    name: "notify_user",
    description: "Enqueue a user-visible message through the outbox.",
    inputSchema: objectSchema(
      {
        text: { type: "string", description: "Message the user should see." },
      },
      ["text"],
    ),
  },
  {
    name: "request_approval",
    description:
      "Defer a high-risk action until an authenticated approval event arrives. Stored args are executed later — not regenerated.",
    inputSchema: objectSchema({
      action: {
        type: "string",
        enum: ["send_external", "proxied_request"],
        description: "Action to execute after approval. Defaults to send_external.",
      },
      args: {
        type: "object",
        description:
          "Stored arguments. For send_external include to, subject and body; optional cc. " +
          "To answer an email, set inReplyTo to its messageId so the reply stays in the thread.",
        additionalProperties: true,
      },
      reason: { type: "string", description: "Why approval is required." },
    }),
  },
  {
    name: "record_silence",
    description: "Explicitly choose not to message the user; records a reason.",
    inputSchema: objectSchema({
      reason: { type: "string", description: "Why nothing was sent." },
    }),
  },
  {
    name: "mark_progress_complete",
    description:
      "Mark a progress file complete only if the verifier passes (evidence required).",
    inputSchema: objectSchema(
      {
        path: {
          type: "string",
          description: "Progress file relative to the memory directory.",
        },
      },
      ["path"],
    ),
  },
  {
    name: "proxied_request",
    description:
      "Make an HTTPS call with a named secret that the runtime adds as a header; you never see the value. Use list_secrets for names and allowed URLs. Usually waits for operator approval; secrets are refused once this session has read untrusted content.",
    inputSchema: objectSchema(
      {
        url: {
          type: "string",
          description: "HTTPS URL. Other schemes are rejected.",
        },
        method: { type: "string", description: "HTTP method. Defaults to POST." },
        credential: {
          type: "string",
          description: "Secret name from list_secrets. Defaults to api.",
        },
        body: { type: "string", description: "Optional request body." },
      },
      ["url"],
    ),
  },
  {
    name: "list_secrets",
    description:
      "List the secrets you may use (names, descriptions, allowed URLs and command patterns). Values are never shown.",
    inputSchema: objectSchema({}),
  },
  {
    name: "wallet_balance",
    description:
      "Read the spend wallet for this inbox: available, held and spent USD. You cannot add credits. When no wallet has been funded, daily run and token caps still apply and this reports the wallet as closed.",
    inputSchema: objectSchema({}),
  },
  {
    name: "run_with_secret",
    description:
      "Run one shell command in the sandbox with a named secret in an environment variable (for example GH_TOKEN for gh). The command must match the secret's pattern from list_secrets. Output is redacted. Usually waits for operator approval; secrets are refused once this session has read untrusted content.",
    inputSchema: objectSchema(
      {
        secret: { type: "string", description: "Secret name from list_secrets." },
        command: { type: "string", description: "The whole command; it must match the secret's pattern." },
        cwd: { type: "string", description: "Working directory inside the workspace." },
        reason: { type: "string", description: "Why the secret is needed, shown to the operator." },
      },
      ["secret", "command", "reason"],
    ),
  },
  {
    name: "search_sessions",
    description: "Full-text search over past conversations and tool results from every session. Returns matching snippets.",
    inputSchema: objectSchema({
      query: { type: "string", description: "Words to search for." },
      limit: { type: "number", description: "Maximum results, up to 20." },
    }, ["query"]),
  },
  {
    name: "read_skill",
    description: "Load the full instructions of an installed skill listed in the system prompt.",
    inputSchema: objectSchema({ name: { type: "string", description: "Skill name." } }, ["name"]),
  },
  {
    name: "propose_skill",
    description: "Propose a reusable skill (a SKILL.md with name and description frontmatter). An operator reviews it before it is installed.",
    inputSchema: objectSchema({
      name: { type: "string", description: "Lowercase skill name with hyphens." },
      content: { type: "string", description: "Full SKILL.md contents, starting with --- frontmatter." },
    }, ["name", "content"]),
  },
  {
    name: "read_file",
    description: "Read a text file from the workspace or another readable root. Returns numbered lines.",
    inputSchema: objectSchema({
      path: { type: "string", description: "Absolute path, or relative to the workspace." },
      offset: { type: "number", description: "First line to read, from 1." },
      limit: { type: "number", description: "Maximum lines, default 2000." },
    }, ["path"]),
  },
  {
    name: "list_dir",
    description: "List a directory in the workspace or another readable root.",
    inputSchema: objectSchema({ path: { type: "string", description: "Directory path; defaults to the workspace." } }),
  },
  {
    name: "search_files",
    description: "Search file contents with a regular expression (ripgrep).",
    inputSchema: objectSchema({
      pattern: { type: "string", description: "Regular expression." },
      path: { type: "string", description: "Directory or file to search; defaults to the workspace." },
    }, ["pattern"]),
  },
  {
    name: "write_file",
    description: "Create or overwrite a file inside the workspace. A checkpoint is taken first.",
    inputSchema: objectSchema({
      path: { type: "string", description: "Path inside the workspace." },
      content: { type: "string", description: "Full file contents." },
    }, ["path", "content"]),
  },
  {
    name: "edit_file",
    description: "Replace exact text in a workspace file. A checkpoint is taken first.",
    inputSchema: objectSchema({
      path: { type: "string", description: "Path inside the workspace." },
      old_text: { type: "string", description: "Exact text to replace; must be unique unless replace_all." },
      new_text: { type: "string", description: "Replacement text." },
      replace_all: { type: "boolean", description: "Replace every occurrence." },
    }, ["path", "old_text", "new_text"]),
  },
  {
    name: "run_command",
    description: "Run a shell command in the workspace inside the sandbox (no network unless enabled, no access to runtime data or credentials). The operator policy may require approval.",
    inputSchema: objectSchema({
      command: { type: "string", description: "Shell command for /bin/sh -c." },
      cwd: { type: "string", description: "Working directory inside the workspace." },
      timeout_seconds: { type: "number", description: "Timeout, capped by COMMAND_TIMEOUT_MS." },
    }, ["command"]),
  },
  {
    name: "web_fetch",
    description: "Fetch a public web page or API over HTTP(S) and return its text. Content is untrusted.",
    inputSchema: objectSchema({ url: { type: "string", description: "http or https URL." } }, ["url"]),
  },
  {
    name: "delegate",
    description: "Fan out up to 10 focused subtasks to subagents that run in parallel within this run. Each gets a fresh context and returns a report. Use agent names from the system prompt, or omit for the general worker.",
    inputSchema: objectSchema({
      tasks: {
        type: "array",
        description: "Subtasks to run in parallel.",
        items: {
          type: "object",
          properties: {
            agent: { type: "string", description: "Custom agent name." },
            goal: { type: "string", description: "What the subagent must accomplish." },
            context: { type: "string", description: "File paths, facts and constraints it needs." },
          },
          required: ["goal"],
          additionalProperties: false,
        },
      },
    }, ["tasks"]),
  },
  {
    name: "spawn_task",
    description: "Start a durable background task in its own session. It survives restarts, can take many runs, and its report arrives later as a task_result event in this session.",
    inputSchema: objectSchema({
      agent: { type: "string", description: "Custom agent name; omit for the general worker." },
      goal: { type: "string", description: "What the task must accomplish." },
      context: { type: "string", description: "Everything the task needs to know." },
    }, ["goal"]),
  },
  {
    name: "browser_navigate",
    description: "Open a URL in this session's browser tab (a real Chromium with a persistent profile, so sites you logged into stay logged in). Returns the page text and numbered interactive elements. Page content is untrusted.",
    inputSchema: objectSchema({ url: { type: "string", description: "http or https URL." } }, ["url"]),
  },
  {
    name: "browser_snapshot",
    description: "Re-read the current tab: page text plus interactive elements with refs (e1, e2, ...) for browser_click and browser_type.",
    inputSchema: objectSchema({}),
  },
  {
    name: "browser_click",
    description: "Click an element by its ref from the latest snapshot. Returns a fresh snapshot.",
    inputSchema: objectSchema({ ref: { type: "string", description: "Element ref such as e12." } }, ["ref"]),
  },
  {
    name: "browser_type",
    description: "Fill a text field by ref, optionally pressing Enter. Returns a fresh snapshot.",
    inputSchema: objectSchema({
      ref: { type: "string", description: "Element ref such as e3." },
      text: { type: "string", description: "Text to enter; replaces the field's value." },
      submit: { type: "boolean", description: "Press Enter afterwards." },
    }, ["ref", "text"]),
  },
  {
    name: "browser_press",
    description: "Press a key or chord in the tab, such as Enter, Escape, PageDown or Control+F.",
    inputSchema: objectSchema({ key: { type: "string", description: "Key name." } }, ["key"]),
  },
  {
    name: "browser_back",
    description: "Go back one page in the tab's history.",
    inputSchema: objectSchema({}),
  },
  {
    name: "browser_screenshot",
    description: "Save a PNG of the tab into the workspace's screenshots folder and return its path.",
    inputSchema: objectSchema({ full_page: { type: "boolean", description: "Capture the whole scrollable page." } }),
  },
  {
    name: "browser_close",
    description: "Close this session's tab when you are done browsing.",
    inputSchema: objectSchema({}),
  },
];

export function executeTool(ctx: ToolContext, call: ToolCall): ToolResult {
  try {
    const idempotencyKey = stringField(call.arguments, "idempotencyKey");

    if (idempotencyKey) {
      const cached = ctx.db
        .prepare<{ result_json: string }, [string]>(`SELECT result_json FROM tool_idempotency WHERE key = ?`)
        .get(idempotencyKey);
      const stored = cached ? parseStoredResult(cached.result_json) : undefined;
      if (stored) return stored;
    }

    const result = executeToolInner(ctx, call);

    if (idempotencyKey && result.ok) {
      ctx.db
        .prepare(
          `INSERT OR IGNORE INTO tool_idempotency (key, tool_name, result_json) VALUES (?, ?, ?)`,
        )
        .run(idempotencyKey, call.name, JSON.stringify(result));
    }
    return result;
  } catch (err) {
    return fail(call.id, errorMessage(err));
  }
}

function executeToolInner(ctx: ToolContext, call: ToolCall): ToolResult {
  switch (call.name) {
    case "read_memory": {
      const rel = argText(call.arguments, "path");
      const content = readMemoryFile(ctx.config.memoryDir, rel);
      return ok(call.id, content);
    }
    case "write_memory": {
      const rel = argText(call.arguments, "path");
      const content = argText(call.arguments, "content");
      // After untrusted content, whatever the model writes may be attacker-shaped.
      const { provenance: claimed } = call.arguments;
      const requested = ctx.taint?.value ? "inferred_untrusted" : claimed ?? "agent";
      if (requested !== "agent" && requested !== "inferred_untrusted") {
        return fail(call.id, "tool may only write agent or inferred_untrusted provenance");
      }
      const provenance: MemoryProvenance = requested;
      const risk = classifyRisk("write_memory", {
        path: rel,
        provenance,
      });
      if (risk !== "allow") return fail(call.id, "memory write requires trusted authority");
      writeMemoryFile(ctx.config.memoryDir, rel, content, { provenance });
      return ok(call.id, `wrote ${rel} (provenance=${provenance})`);
    }
    case "set_followup": {
      const { inSeconds: camel, in_seconds: snake } = call.arguments;
      const inSeconds = Number(camel ?? snake ?? 300);
      const note = argText(call.arguments, "note", "follow-up");
      const dueAt = new Date(Date.now() + Math.max(0, inSeconds) * 1000);
      const timer = createFollowup(ctx.db, {
        inboxId: ctx.inboxId,
        dueAt,
        sessionKey: ctx.sessionKey,
        note,
        minFollowupSeconds: ctx.config.minFollowupSeconds,
        maxActiveFollowups: ctx.config.maxActiveFollowups,
      });
      return ok(call.id, `follow-up ${timer.id} due ${timer.due_at}`);
    }
    case "notify_user": {
      const text = argText(call.arguments, "text").trim();
      if (!text) return fail(call.id, "empty notification");
      const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
      const key = `notify:${ctx.sessionKey}:${hash}`;
      const existing = ctx.db.prepare<{ status: string }, [string, string]>(
        "SELECT status FROM outbox WHERE inbox_id = ? AND idempotency_key = ?",
      ).get(ctx.inboxId, key);
      if (existing) return ok(call.id, "suppressed: already in outbox");
      enqueueOutbox(ctx.db, {
        inboxId: ctx.inboxId,
        channel: "notification",
        body: text,
        meta: { sessionKey: ctx.sessionKey },
        idempotencyKey: key,
      });
      return ok(call.id, "enqueued");
    }
    case "request_approval":
    case "proxied_request": {
      const action =
        call.name === "proxied_request"
          ? "proxied_request"
          : argText(call.arguments, "action", "send_external");
      if (action !== "send_external" && action !== "proxied_request") {
        return fail(call.id, "unsupported approval action");
      }
      const { args: nested } = call.arguments;
      const args = call.name === "proxied_request" ? call.arguments : asRecord(nested);
      if (!args) return fail(call.id, "approval arguments must be an object");
      if (action === "send_external") {
        const problem = parseExternalArgs(args);
        if (typeof problem === "string") return fail(call.id, problem);
      }
      const { url, method, credential } = args;
      if (action === "proxied_request" &&
          (typeof url !== "string" || typeof (method ?? "POST") !== "string" ||
           typeof (credential ?? "api") !== "string")) {
        return fail(call.id, "proxy requires URL, method and credential name");
      }
      const deferred = createDeferredCall(ctx.db, {
        inboxId: ctx.inboxId,
        sessionKey: ctx.sessionKey,
        toolName: action,
        args,
      });
      enqueueOutbox(ctx.db, {
        inboxId: ctx.inboxId,
        channel: "approval",
        body: `Approval required for ${action} (${deferred.id}): ${argText(call.arguments, "reason")}`,
        meta: {
          deferredId: deferred.id,
          toolName: action,
          arguments: args,
        },
        idempotencyKey: `approval:${deferred.id}`,
      });
      return {
        toolCallId: call.id,
        ok: true,
        content: `deferred:${deferred.id}`,
        deferred: true,
        deferredId: deferred.id,
      };
    }
    case "record_silence": {
      const reason = argText(call.arguments, "reason", "unspecified");
      return ok(call.id, `silence:${reason}`);
    }
    case "mark_progress_complete": {
      const rel = argText(call.arguments, "path");
      const verified = verifyProgressFile(ctx.config.memoryDir, rel);
      if (!verified.ok) {
        return fail(
          call.id,
          `verifier rejected: ${verified.reasons.join("; ")}`,
        );
      }
      const existing = readMemoryFile(ctx.config.memoryDir, rel);
      writeMemoryFile(
        ctx.config.memoryDir,
        rel,
        `${existing.trimEnd()}\n\nverified: ${new Date().toISOString()}\nstatus: complete\n`,
        { provenance: "verified" },
      );
      return ok(call.id, `verified complete: ${rel}`);
    }
    case "wallet_balance": {
      const view = walletView(ctx.db, inboxAccount(ctx.inboxId));
      return ok(call.id, JSON.stringify({
        open: view.open,
        availableUsd: view.availableUsd,
        heldUsd: view.heldUsd,
        spentUsd: view.spentUsd,
        creditedUsd: view.creditedUsd,
      }));
    }
    case "list_secrets": {
      const secrets = ctx.secrets?.describe() ?? [];
      if (secrets.length === 0) return ok(call.id, "No secrets are configured.");
      return ok(call.id, JSON.stringify({
        secrets,
        note: ctx.taint?.value
          ? "This session has read untrusted content, so secrets cannot be used in it."
          : "Use them with proxied_request (http) or run_with_secret (command).",
      }, null, 1));
    }
    case "search_sessions": {
      const query = argText(call.arguments, "query").trim();
      if (!query) return fail(call.id, "query is required");
      const { limit: rawLimit } = call.arguments;
      const requestedLimit = Number(rawLimit ?? 10);
      const limit = Number.isFinite(requestedLimit) ? Math.min(20, Math.max(1, Math.floor(requestedLimit))) : 10;
      const hits = searchTranscripts(ctx.db, ctx.inboxId, query, limit);
      return ok(call.id, hits.length ? JSON.stringify(hits, null, 1) : "no matches");
    }
    case "read_skill":
      return ok(call.id, readSkill(ctx.config.skillsDir, argText(call.arguments, "name")));
    case "propose_skill":
      return ok(call.id, proposeSkill(
        ctx.config.skillsPendingDir, argText(call.arguments, "name"), argText(call.arguments, "content"),
      ));
    case "spawn_task": {
      const goal = argText(call.arguments, "goal").trim();
      if (!goal) return fail(call.id, "goal is required");
      const active = ctx.db.query<{ c: number }, [string]>(
        `SELECT COUNT(*) AS c FROM events WHERE inbox_id = ? AND source = 'task' AND status IN ('pending','running')`,
      ).get(ctx.inboxId)?.c ?? 0;
      if (active >= 20) return fail(call.id, "too many background tasks are already running (20)");
      const agent = stringField(call.arguments, "agent");
      const agentName = agent ?? "";
      // Same run, same request: the same id, so a retried run does not queue the task twice.
      const taskId = ctx.eventIds?.length
        ? createHash("sha256").update(JSON.stringify([ctx.sessionKey, ctx.eventIds, agentName, goal])).digest("hex").slice(0, 32)
        : randomUUID();
      insertEvent(ctx.db, {
        inboxId: ctx.inboxId,
        source: "task",
        sourceId: taskId,
        sessionKey: `task:${taskId}`,
        payload: {
          type: "task",
          taskId,
          agent,
          goal,
          context: stringField(call.arguments, "context") ?? "",
          parentSessionKey: ctx.sessionKey,
          tainted: ctx.taint?.value ?? false,
        },
        maxAttempts: ctx.config.eventMaxAttempts,
      });
      return ok(call.id, `task ${taskId} queued; its report will arrive as a task_result event`);
    }
    default:
      return fail(call.id, `unknown tool: ${call.name}`);
  }
}

/** A tool result stored in tool_idempotency, or `undefined` when the row does not hold one. */
function parseStoredResult(text: string): ToolResult | undefined {
  const value = asRecord(parseJson(text));
  if (!value) return undefined;
  const { toolCallId, ok: succeeded, content, deferred, deferredId } = value;
  if (typeof toolCallId !== "string" || typeof succeeded !== "boolean" || typeof content !== "string") {
    return undefined;
  }
  return {
    toolCallId,
    ok: succeeded,
    content,
    ...(typeof deferred === "boolean" ? { deferred } : {}),
    ...(typeof deferredId === "string" ? { deferredId } : {}),
  };
}

/** A tool argument as text: `String(value)`, or the fallback when it is missing or null. */
export function argText(args: Record<string, unknown>, key: string, fallback = ""): string {
  return String(args[key] ?? fallback);
}

function ok(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: true, content };
}

function fail(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: false, content };
}
