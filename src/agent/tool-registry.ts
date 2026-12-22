import { recordAudit } from "../ops/audit.js";
import { listRoutines } from "../timers/routines.js";
import { saveRoutineTool } from "../timers/routine-request.js";
import { describeTrigger, readTrigger } from "../timers/triggers.js";
import { createHash, randomUUID } from "node:crypto";
import type { Config } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";
import { readMemoryFile, readProvenance, writeMemoryFile, type MemoryProvenance } from "../memory/store.js";
import { verifyProgressFile } from "../memory/verify.js";
import { enqueueOutbox } from "../outbox/store.js";
import { createDeferredCall } from "../permissions/defer.js";
import type { SecretBroker } from "../secrets/broker.js";
import { createFollowup } from "../timers/store.js";
import { insertEvent } from "../inbox/store.js";
import { listTasks, stopTask, taskLine } from "../inbox/tasks.js";
import { proposeSkill, readSkill } from "../memory/skills.js";
import { searchTranscripts } from "../memory/search.js";
import type { AgentMessage, ToolCall, ToolDef, ToolInputSchema, ToolResult } from "./types.js";
import { wrapUntrusted } from "./injection.js";
import {
  goalLine,
  GOAL_LIMITS,
  GOAL_STATUSES,
  isGoalStatus,
  listGoals,
  MAX_ACTIVE_GOALS,
  readGoalText,
  saveGoal,
} from "../memory/goals.js";
import {
  appendBufferNote,
  appendUntrustedNote,
  BUFFER_KINDS,
  BUFFER_SOURCES,
  dropBufferNotes,
  isBufferKind,
  isBufferSource,
  MAX_BUFFER_TEXT,
} from "../memory/buffer.js";
import { MAX_OFFER_MESSAGE, normalizeTopic, outreachState, recordOffer, resolveOffer } from "../outbox/offers.js";
import { errorMessage } from "../util/errors.js";
import { inboxAccount, walletView } from "../wallet/ledger.js";
import { asRecord, isStringArray, parseJson, recordOrEmpty, stringField } from "../util/json.js";
import { parseExternalArgs } from "../outbox/external.js";

export interface ToolContext {
  db: Db;
  config: Config;
  inboxId: string;
  sessionKey: string;
  /** Secrets from DATA_DIR/secrets.json (1Password or env); values never reach the model. */
  secrets?: SecretBroker;
  /** Shared by a run and its subagents; set once untrusted content enters the context. */
  taint?: { value: boolean };
  /** Ids of the events this run handles; keeps spawn_task ids stable across retries. */
  eventIds?: number[];
  /**
   * The run's conversation so far, with only complete tool exchanges, for
   * spawn_task with fork. Set by the native engine only.
   */
  forkSnapshot?: () => AgentMessage[];
}

/** Largest parent transcript, in JSON characters, that spawn_task copies into a fork. */
export const MAX_FORK_CHARS = 200_000;

function provenanceOf(ctx: ToolContext): MemoryProvenance {
  return ctx.taint?.value ? "inferred_untrusted" : "agent";
}

const idempotencyKey = {
  type: "string",
  description: "Optional key so a retried call returns the stored result.",
};

function objectSchema(properties: Record<string, unknown>, required?: readonly string[]): ToolInputSchema {
  return {
    type: "object",
    properties: { ...properties, idempotencyKey },
    ...(required ? { required: [...required] } : {}),
    additionalProperties: false,
  };
}

interface ToolHandler {
  readonly def: ToolDef;
  execute(ctx: ToolContext, call: ToolCall): ToolResult;
}

function defineTool<const Name extends string>(
  name: Name,
  description: string,
  properties: Record<string, unknown>,
  required: readonly string[] | undefined,
  execute: ToolHandler["execute"],
): ToolHandler & { readonly name: Name } {
  return {
    name,
    def: { name, description, inputSchema: objectSchema(properties, required) },
    execute,
  };
}

function defineSchema<const Name extends string>(
  name: Name,
  description: string,
  properties: Record<string, unknown>,
  required?: readonly string[],
): { readonly name: Name; readonly def: ToolDef } {
  return {
    name,
    def: { name, description, inputSchema: objectSchema(properties, required) },
  };
}

const REF_PROPERTY = { type: "string", description: "Element ref from the latest snapshot, such as e12 or f1e3." };

type CatalogEntry = { readonly def: ToolDef; execute?: ToolHandler["execute"] };

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 500);
}

function deferApproval(ctx: ToolContext, call: ToolCall): ToolResult {
  const action = argText(call.arguments, "action", "send_external");
  if (action !== "send_external") return fail(call.id, "unsupported approval action");
  const { args: nested } = call.arguments;
  const args = asRecord(nested);
  if (!args) return fail(call.id, "approval arguments must be an object");
  const message = parseExternalArgs(args);
  if (typeof message === "string") return fail(call.id, message);
  const deferred = createDeferredCall(ctx.db, {
    inboxId: ctx.inboxId,
    sessionKey: ctx.sessionKey,
    toolName: action,
    args,
  });
  enqueueOutbox(ctx.db, {
    inboxId: ctx.inboxId,
    channel: "approval",
    // Who it goes to comes from the stored call; the reason is only the agent's word.
    body:
      `Approval required for ${action} (${deferred.id}): ${oneLine(`to ${[...message.to, ...message.cc].join(", ")}, subject "${message.subject}"`)}. ` +
      `${ctx.taint?.value ? "Careful: this conversation has read untrusted content. " : ""}The agent's reason: ${oneLine(argText(call.arguments, "reason"))}`,
    meta: { deferredId: deferred.id, toolName: action, arguments: args, sessionKey: ctx.sessionKey },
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

const CATALOG: readonly CatalogEntry[] = [
  defineTool(
    "read_memory",
    "Read a memory file relative to the memory directory.",
    {
      path: {
        type: "string",
        description: "Path relative to the memory directory, such as notes/preferences.md.",
      },
    },
    ["path"],
    (ctx, call) => {
      const content = readMemoryFile(ctx.config.memoryDir, argText(call.arguments, "path"));
      // A file written by a tainted session carries attacker-shaped text: reading it taints this one.
      if (readProvenance(content) !== "inferred_untrusted") return ok(call.id, content);
      if (ctx.taint) ctx.taint.value = true;
      return ok(call.id, wrapUntrusted(content));
    },
  ),
  defineTool(
    "write_memory",
    "Write a memory file (not instructions.md). Set provenance: user|agent|inferred_untrusted|verified.",
    {
      path: { type: "string", description: "Path relative to the memory directory." },
      content: { type: "string", description: "Full file contents to write." },
      provenance: {
        type: "string",
        enum: ["user", "agent", "inferred_untrusted", "verified"],
        description: "Where this memory came from.",
      },
    },
    ["path", "content"],
    (ctx, call) => {
      const rel = argText(call.arguments, "path");
      const content = argText(call.arguments, "content");
      // After untrusted content, whatever the model writes may be attacker-shaped.
      const { provenance: claimed } = call.arguments;
      const requested = ctx.taint?.value ? "inferred_untrusted" : (claimed ?? "agent");
      if (requested !== "agent" && requested !== "inferred_untrusted") {
        return fail(call.id, "tool may only write agent or inferred_untrusted provenance");
      }
      const provenance: MemoryProvenance = requested;
      writeMemoryFile(ctx.config.memoryDir, rel, content, { provenance });
      return ok(call.id, `wrote ${rel} (provenance=${provenance})`);
    },
  ),
  defineTool(
    "set_goal",
    `Create or update a long-horizon goal (memory/goals/<slug>.md). The heartbeat routine advances active goals on its own schedule; do not add timers for them (set_followup is fine for one specific timed check). Recurring work such as a daily brief is a routine, not a goal. Creating needs outcome and done_when; an update changes only the fields you pass. At most ${MAX_ACTIVE_GOALS} goals can be active. Mark a goal completed only when its done-when criteria are verifiably met.`,
    {
      slug: { type: "string", description: "Goal id: lowercase letters, digits and hyphens, such as move-to-new-isp." },
      outcome: {
        type: "string",
        description: `What the operator wants to be true at the end (max ${GOAL_LIMITS.outcome} chars).`,
      },
      done_when: { type: "string", description: `Checkable completion criteria (max ${GOAL_LIMITS.doneWhen} chars).` },
      state: { type: "string", description: `Where things stand now, with evidence (max ${GOAL_LIMITS.state} chars).` },
      next_step: { type: "string", description: `The next concrete action (max ${GOAL_LIMITS.nextStep} chars).` },
      status: { type: "string", enum: [...GOAL_STATUSES], description: "Defaults to active for a new goal." },
    },
    ["slug"],
    (ctx, call) => {
      const args = call.arguments;
      const { status } = args;
      if (status !== undefined && !isGoalStatus(status)) {
        return fail(call.id, `status must be one of ${GOAL_STATUSES.join(", ")}`);
      }
      const { goal, created } = saveGoal(
        ctx.config.memoryDir,
        {
          slug: argText(args, "slug").trim(),
          outcome: stringField(args, "outcome"),
          doneWhen: stringField(args, "done_when"),
          state: stringField(args, "state"),
          nextStep: stringField(args, "next_step"),
          status,
        },
        { provenance: provenanceOf(ctx) },
      );
      return ok(
        call.id,
        `${created ? "created" : "updated"} goal ${goal.slug} [${goal.status}] (provenance=${goal.provenance})`,
      );
    },
  ),
  defineTool(
    "save_routine",
    "Propose a routine: an instruction that runs again and again, on a schedule or whenever a matching event arrives. The operator always decides, so call it only when they asked for recurring work or clearly want it. Write the instruction so that it stands on its own: each run starts fresh. An existing routine with the same name is replaced.",
    {
      name: { type: "string", description: "Short id: letters, digits, hyphens, such as invoice-triage." },
      instruction: { type: "string", description: "What each run does, and when it should stay silent." },
      schedule: {
        type: "string",
        description: 'Seconds between runs, "cron:0 9 * * 1-5" or "@daily". Leave out with on_event.',
      },
      on_event: {
        type: "object",
        description: "Start on inbox events instead of a schedule.",
        properties: {
          source: {
            type: "string",
            description: 'Event source: "email", "plugin", or the source a webhook sends, such as "github".',
          },
          where: {
            type: "array",
            description:
              "Conditions on the event's payload; all must hold. An email has from, to, subject and text; a plugin event has plugin, type and title.",
            items: {
              type: "object",
              properties: {
                field: { type: "string", description: "Payload field, with dots for nesting." },
                op: { type: "string", enum: ["equals", "contains"] },
                value: { type: "string" },
              },
              required: ["field", "value"],
            },
          },
          maxPerHour: { type: "integer", description: "Runs per hour, 1-60 (default 6); further events wait." },
        },
        required: ["source"],
      },
      agent: { type: "string", description: "Custom agent that runs it." },
      skill: { type: "string", description: "Installed skill it follows." },
    },
    ["name", "instruction"],
    (ctx, call) => {
      const routine = saveRoutineTool(ctx.db, ctx.config, call.arguments);
      const trigger = readTrigger(routine.trigger_json);
      recordAudit(ctx.db, {
        actor: "agent",
        action: "routine.save",
        target: routine.name,
        detail: `approved in ${ctx.sessionKey}${trigger ? `; ${describeTrigger(trigger)}` : ""}`,
      });
      return ok(call.id, `saved routine ${routine.name}`);
    },
  ),
  defineTool(
    "list_routines",
    "List the operator's routines: name, when each runs, whether it is paused, and its instruction.",
    {},
    undefined,
    (ctx, call) =>
      ok(
        call.id,
        listRoutines(ctx.db)
          .map((routine) => {
            const trigger = readTrigger(routine.trigger_json);
            const when = trigger
              ? describeTrigger(trigger)
              : routine.cron
                ? `cron ${routine.cron}`
                : `every ${routine.every_s ?? 0} s`;
            return `${routine.name} (${when}${routine.status === "active" ? "" : ", paused"}): ${routine.instruction.slice(0, 300)}`;
          })
          .join("\n") || "no routines",
      ),
  ),
  defineTool(
    "list_goals",
    "List goals. Active goals are returned in full; others as one line each.",
    { status: { type: "string", enum: [...GOAL_STATUSES], description: "Only goals with this status." } },
    undefined,
    (ctx, call) => {
      const { status } = call.arguments;
      if (status !== undefined && !isGoalStatus(status)) {
        return fail(call.id, `status must be one of ${GOAL_STATUSES.join(", ")}`);
      }
      const goals = listGoals(ctx.config.memoryDir, status);
      if (goals.length === 0) return ok(call.id, "no goals");
      const active = goals
        .filter((goal) => goal.status === "active")
        .map((goal) => readGoalText(ctx.config.memoryDir, goal.slug).trim());
      const others = goals.filter((goal) => goal.status !== "active").map(goalLine);
      return ok(call.id, [...active, ...(others.length ? [others.join("\n")] : [])].join("\n\n---\n\n"));
    },
  ),
  defineTool(
    "offer_help",
    "The only way to send the operator an unsolicited suggestion. The runtime enforces an outreach budget (a daily cap, local hours, no repeat of a declined topic, a backoff after an unanswered offer). When it refuses, stay quiet: do not send the suggestion another way.",
    {
      topic: {
        type: "string",
        description: "Short topic label, such as tidy-downloads. Declined topics stay blocked.",
      },
      message: { type: "string", description: `The suggestion, brief and specific (max ${MAX_OFFER_MESSAGE} chars).` },
    },
    ["topic", "message"],
    (ctx, call) => {
      if (ctx.taint?.value) {
        return fail(
          call.id,
          "offer_help is off in sessions that read untrusted content. Do not send the suggestion another way; finish with record_silence.",
        );
      }
      const topic = normalizeTopic(argText(call.arguments, "topic"));
      const message = argText(call.arguments, "message").trim();
      if (!message) return fail(call.id, "message is required");
      if (message.length > MAX_OFFER_MESSAGE)
        return fail(call.id, `message is longer than ${MAX_OFFER_MESSAGE} characters`);
      return withTransaction(ctx.db, () => {
        const state = outreachState(ctx.db, ctx.config, new Date(), { inboxId: ctx.inboxId, topic });
        if (!state.allowed) {
          return fail(
            call.id,
            `offer not sent: ${state.reason ?? "not allowed"}. Stay quiet about it: do not use notify_user for this suggestion; finish with record_silence.`,
          );
        }
        const { offer } = recordOffer(ctx.db, { inboxId: ctx.inboxId, sessionKey: ctx.sessionKey, topic, message });
        return ok(call.id, `offer ${offer.id} sent about ${topic}`);
      });
    },
  ),
  defineTool(
    "resolve_offer",
    "Record the operator's answer to an offer. A declined topic is never offered again unless the operator reopens it.",
    {
      topic: { type: "string", description: "The offer's topic." },
      outcome: { type: "string", enum: ["accepted", "declined"], description: "The operator's answer." },
    },
    ["topic", "outcome"],
    (ctx, call) => {
      const { outcome } = call.arguments;
      if (outcome !== "accepted" && outcome !== "declined")
        return fail(call.id, "outcome must be accepted or declined");
      if (outcome === "accepted" && ctx.taint?.value) {
        return fail(call.id, "an acceptance cannot be recorded in a session that read untrusted content");
      }
      const offer = resolveOffer(ctx.db, {
        inboxId: ctx.inboxId,
        topic: normalizeTopic(argText(call.arguments, "topic")),
        outcome,
      });
      return ok(call.id, `offer ${offer.id} about ${offer.topic} marked ${outcome}`);
    },
  ),
  defineTool(
    "buffer_note",
    "Append one durable fact to the dreaming buffer (memory/buffer.md) as it comes up: a preference, decision, correction, lesson or piece of context. The dream routine later merges it into topic notes. Prefer this to rewriting notes mid-conversation.",
    {
      text: { type: "string", description: `One fact, plainly stated (max ${MAX_BUFFER_TEXT} chars).` },
      kind: { type: "string", enum: [...BUFFER_KINDS], description: "What sort of fact it is." },
      source: {
        type: "string",
        enum: [...BUFFER_SOURCES],
        description: "said: the operator said it; inferred: you concluded it.",
      },
    },
    ["text", "kind", "source"],
    (ctx, call) => {
      const { kind, source } = call.arguments;
      if (!isBufferKind(kind)) return fail(call.id, `kind must be one of ${BUFFER_KINDS.join(", ")}`);
      if (!isBufferSource(source)) return fail(call.id, "source must be said or inferred");
      const note = { text: argText(call.arguments, "text"), kind, source };
      if (ctx.taint?.value)
        return ok(
          call.id,
          `saved to ${appendUntrustedNote(ctx.config.memoryDir, note)}, because this session read untrusted content`,
        );
      const id = appendBufferNote(ctx.config.memoryDir, note);
      return ok(call.id, `buffered note ${id}`);
    },
  ),
  defineTool(
    "drop_buffer_notes",
    "Remove notes from the dreaming buffer by id, after their content was written to a topic note. Only the listed ids are removed.",
    { ids: { type: "array", items: { type: "string" }, description: "Note ids, such as a1b2c3." } },
    ["ids"],
    (ctx, call) => {
      if (ctx.taint?.value)
        return fail(call.id, "buffer notes cannot be dropped from a session that read untrusted content");
      const { ids } = call.arguments;
      if (!isStringArray(ids) || ids.length === 0) return fail(call.id, "ids must be a non-empty array of strings");
      const { dropped, missing } = dropBufferNotes(ctx.config.memoryDir, ids);
      return ok(
        call.id,
        `dropped ${dropped.length} note(s)${missing.length ? `; not found: ${missing.join(", ")}` : ""}`,
      );
    },
  ),
  defineTool(
    "set_followup",
    "Schedule a one-shot follow-up that wakes via the inbox.",
    {
      inSeconds: { type: "number", description: "Seconds from now until the follow-up fires." },
      in_seconds: { type: "number", description: "Alias of inSeconds." },
      note: { type: "string", description: "Why this follow-up exists." },
    },
    undefined,
    (ctx, call) => {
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
    },
  ),
  defineTool(
    "notify_user",
    "Enqueue a user-visible message through the outbox.",
    { text: { type: "string", description: "Message the user should see." } },
    ["text"],
    (ctx, call) => {
      const text = argText(call.arguments, "text").trim();
      if (!text) return fail(call.id, "empty notification");
      const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
      // Scope the key to this run's events: a retried run dedupes, but the same
      // text in a later run (a routine's "nothing new today") is delivered again. An
      // approved call has no events, and its id is that of the approval.
      const runScope = ctx.eventIds?.length ? [...ctx.eventIds].sort((a, b) => a - b).join(",") : call.id;
      const key = `notify:${ctx.sessionKey}:${runScope}:${hash}`;
      const existing = ctx.db
        .prepare<{ status: string }, [string, string]>(
          "SELECT status FROM outbox WHERE inbox_id = ? AND idempotency_key = ?",
        )
        .get(ctx.inboxId, key);
      if (existing) return ok(call.id, "suppressed: already in outbox");
      enqueueOutbox(ctx.db, {
        inboxId: ctx.inboxId,
        channel: "notification",
        body: text,
        meta: { sessionKey: ctx.sessionKey },
        idempotencyKey: key,
      });
      return ok(call.id, "enqueued");
    },
  ),
  defineTool(
    "request_approval",
    "Defer a high-risk action until an authenticated approval event arrives. Stored args are executed later — not regenerated.",
    {
      action: {
        type: "string",
        enum: ["send_external"],
        description: "Action to execute after approval. Defaults to send_external.",
      },
      args: {
        type: "object",
        description:
          "Stored arguments: to, subject and body; optional cc. " +
          "To answer an email, set inReplyTo to its messageId so the reply stays in the thread.",
        additionalProperties: true,
      },
      reason: { type: "string", description: "Why approval is required." },
    },
    undefined,
    deferApproval,
  ),
  defineTool(
    "record_silence",
    "Explicitly choose not to message the user; records a reason.",
    { reason: { type: "string", description: "Why nothing was sent." } },
    undefined,
    (_ctx, call) => ok(call.id, `silence:${argText(call.arguments, "reason", "unspecified")}`),
  ),
  defineTool(
    "mark_progress_complete",
    "Mark a progress file complete only if the verifier passes (evidence required).",
    {
      path: { type: "string", description: "Progress file relative to the memory directory." },
    },
    ["path"],
    (ctx, call) => {
      const rel = argText(call.arguments, "path");
      const verified = verifyProgressFile(ctx.config.memoryDir, rel);
      if (!verified.ok) return fail(call.id, `verifier rejected: ${verified.reasons.join("; ")}`);
      const existing = readMemoryFile(ctx.config.memoryDir, rel);
      writeMemoryFile(
        ctx.config.memoryDir,
        rel,
        `${existing.trimEnd()}\n\nverified: ${new Date().toISOString()}\nstatus: complete\n`,
        { provenance: "verified" },
      );
      return ok(call.id, `verified complete: ${rel}`);
    },
  ),
  defineSchema(
    "proxied_request",
    "Make an HTTPS call with a named secret that the runtime adds as a header; you never see the value. Use list_secrets for names and allowed URLs. Usually waits for operator approval; secrets are refused once this session has read untrusted content.",
    {
      url: { type: "string", description: "HTTPS URL. Other schemes are rejected." },
      method: { type: "string", description: "HTTP method. Defaults to POST." },
      credential: { type: "string", description: "Secret name from list_secrets. Defaults to api." },
      body: { type: "string", description: "Optional request body." },
    },
    ["url"],
  ),
  defineTool(
    "list_secrets",
    "List the secrets you may use (names, descriptions, allowed URLs, sites and command patterns). Values are never shown.",
    {},
    undefined,
    (ctx, call) => {
      const secrets = ctx.secrets?.describe() ?? [];
      if (secrets.length === 0) return ok(call.id, "No secrets are configured.");
      return ok(
        call.id,
        JSON.stringify(
          {
            secrets,
            note: ctx.taint?.value
              ? "This session has read untrusted content, so only browser_fill_secrets works in it, with approval."
              : "Use them with proxied_request (http), run_with_secret (command) or browser_fill_secrets (browser).",
          },
          null,
          1,
        ),
      );
    },
  ),
  defineTool(
    "wallet_balance",
    "Read the spend wallet for this inbox: available, held and spent USD. You cannot add credits. When no wallet has been funded, daily run and token caps still apply and this reports the wallet as closed.",
    {},
    undefined,
    (ctx, call) => {
      const view = walletView(ctx.db, inboxAccount(ctx.inboxId));
      return ok(
        call.id,
        JSON.stringify({
          open: view.open,
          availableUsd: view.availableUsd,
          heldUsd: view.heldUsd,
          spentUsd: view.spentUsd,
          creditedUsd: view.creditedUsd,
        }),
      );
    },
  ),
  defineSchema(
    "run_with_secret",
    "Run one shell command in the sandbox with a named secret in an environment variable (for example GH_TOKEN for gh). The command must match the secret's pattern from list_secrets. Output is redacted. Usually waits for operator approval; secrets are refused once this session has read untrusted content.",
    {
      secret: { type: "string", description: "Secret name from list_secrets." },
      command: { type: "string", description: "The whole command; it must match the secret's pattern." },
      cwd: { type: "string", description: "Working directory inside the workspace." },
      reason: { type: "string", description: "Why the secret is needed, shown to the operator." },
    },
    ["secret", "command", "reason"],
  ),
  defineTool(
    "search_sessions",
    "Full-text search over past conversations and tool results from every session. Returns matching snippets.",
    {
      query: { type: "string", description: "Words to search for." },
      limit: { type: "number", description: "Maximum results, up to 20." },
    },
    ["query"],
    (ctx, call) => {
      const query = argText(call.arguments, "query").trim();
      if (!query) return fail(call.id, "query is required");
      const { limit: rawLimit } = call.arguments;
      const requestedLimit = Number(rawLimit ?? 10);
      const limit = Number.isFinite(requestedLimit) ? Math.min(20, Math.max(1, Math.floor(requestedLimit))) : 10;
      const hits = searchTranscripts(ctx.db, ctx.inboxId, query, limit);
      if (hits.length === 0) return ok(call.id, "no matches");
      const text = JSON.stringify(hits, null, 1);
      // Snippets from sessions that read untrusted content are untrusted here too.
      if (!hits.some((hit) => hit.tainted)) return ok(call.id, text);
      if (ctx.taint) ctx.taint.value = true;
      return ok(call.id, wrapUntrusted(text));
    },
  ),
  defineTool(
    "read_skill",
    "Load the full instructions of an installed skill listed in the system prompt.",
    { name: { type: "string", description: "Skill name." } },
    ["name"],
    (ctx, call) => ok(call.id, readSkill(ctx.config.skillsDir, argText(call.arguments, "name"))),
  ),
  defineTool(
    "propose_skill",
    "Propose a reusable skill (a SKILL.md with name and description frontmatter). An operator reviews it before it is installed.",
    {
      name: { type: "string", description: "Lowercase skill name with hyphens." },
      content: { type: "string", description: "Full SKILL.md contents, starting with --- frontmatter." },
    },
    ["name", "content"],
    (ctx, call) =>
      ok(
        call.id,
        proposeSkill(ctx.config.skillsPendingDir, argText(call.arguments, "name"), argText(call.arguments, "content"), {
          untrusted: ctx.taint?.value === true,
        }),
      ),
  ),
  defineSchema(
    "read_file",
    "Read a text file from the workspace or another readable root. Returns numbered lines.",
    {
      path: { type: "string", description: "Absolute path, or relative to the workspace." },
      offset: { type: "number", description: "First line to read, from 1." },
      limit: { type: "number", description: "Maximum lines, default 2000." },
    },
    ["path"],
  ),
  defineSchema(
    "outline_file",
    "List a source file's declarations (functions, classes, types, headings) with line numbers, without the bodies. Use it to find the part of a large file you need, then read_file just those lines.",
    { path: { type: "string", description: "Absolute path, or relative to the workspace." } },
    ["path"],
  ),
  defineSchema("list_dir", "List a directory in the workspace or another readable root.", {
    path: { type: "string", description: "Directory path; defaults to the workspace." },
  }),
  defineSchema(
    "search_files",
    "Search file contents with a regular expression (ripgrep).",
    {
      pattern: { type: "string", description: "Regular expression." },
      path: { type: "string", description: "Directory or file to search; defaults to the workspace." },
    },
    ["pattern"],
  ),
  defineSchema(
    "write_file",
    "Create or overwrite a file inside the workspace. A checkpoint is taken first.",
    {
      path: { type: "string", description: "Path inside the workspace." },
      content: { type: "string", description: "Full file contents." },
    },
    ["path", "content"],
  ),
  defineSchema(
    "edit_file",
    "Replace exact text in a workspace file. A checkpoint is taken first.",
    {
      path: { type: "string", description: "Path inside the workspace." },
      old_text: { type: "string", description: "Exact text to replace; must be unique unless replace_all." },
      new_text: { type: "string", description: "Replacement text." },
      replace_all: { type: "boolean", description: "Replace every occurrence." },
    },
    ["path", "old_text", "new_text"],
  ),
  defineSchema(
    "run_command",
    "Run a shell command in the workspace inside the sandbox (no network unless enabled, no access to runtime data or credentials). The operator policy may require approval.",
    {
      command: { type: "string", description: "Shell command for /bin/sh -c." },
      cwd: { type: "string", description: "Working directory inside the workspace." },
      timeout_seconds: { type: "number", description: "Timeout, capped by COMMAND_TIMEOUT_MS." },
    },
    ["command"],
  ),
  defineSchema(
    "web_fetch",
    "Fetch a public web page or API over HTTP(S) and return its text. Content is untrusted.",
    {
      url: { type: "string", description: "http or https URL." },
      offset: { type: "number", description: "Character to read on from, when a long page was cut." },
    },
    ["url"],
  ),
  defineSchema(
    "web_search",
    "Search the web. Returns titles, addresses and snippets; open the addresses with web_fetch or browser_navigate. Results are untrusted.",
    {
      query: { type: "string", description: "What to search for." },
      count: { type: "number", description: "Results to return, up to 20. Defaults to 8." },
    },
    ["query"],
  ),
  defineSchema(
    "read_email_attachment",
    "Fetch an attachment of a received email, save it in the workspace's attachments folder and return its text when it has any (PDFs and documents included). Content is untrusted.",
    {
      message_id: { type: "string", description: "The email's messageId." },
      attachment_id: { type: "string", description: "The attachment's id from the email event." },
      offset: { type: "number", description: "Character to read on from, when a long text was cut." },
    },
    ["message_id", "attachment_id"],
  ),
  defineSchema(
    "delegate",
    "Fan out up to 10 focused subtasks to subagents that run in parallel within this run. Each gets a fresh context and returns a report. Use agent names from the system prompt, or omit for the general worker. A report's status is only completed when the agent's verify check passed (if it has one) and its diff has no flagged shortcuts; treat needs_review, verify_failed and unverified as not done.",
    {
      tasks: {
        type: "array",
        description: "Subtasks to run in parallel.",
        items: {
          type: "object",
          properties: {
            agent: { type: "string", description: "Custom agent name." },
            goal: { type: "string", description: "What the subagent must accomplish." },
            context: { type: "string", description: "File paths, facts and constraints it needs." },
            workdir: {
              type: "string",
              description:
                "Workspace folder the task works in, such as a cloned repository. An agent's verify check runs there.",
            },
          },
          required: ["goal"],
          additionalProperties: false,
        },
      },
    },
    ["tasks"],
  ),
  defineTool(
    "spawn_task",
    "Start a durable background task in its own session. It survives restarts, can take many runs, and its report arrives later as a task_result event in this session. With fork, the task starts from a copy of this conversation so far instead of only the context you pass.",
    {
      agent: { type: "string", description: "Custom agent name; omit for the general worker." },
      goal: { type: "string", description: "What the task must accomplish." },
      context: { type: "string", description: "Everything the task needs to know." },
      fork: {
        type: "boolean",
        description: "Copy this session's conversation into the task's session (native engine only).",
      },
    },
    ["goal"],
    (ctx, call) => {
      const goal = argText(call.arguments, "goal").trim();
      if (!goal) return fail(call.id, "goal is required");
      const { fork: forkArg } = call.arguments;
      const fork = forkArg === true;
      let snapshot: AgentMessage[] | undefined;
      if (fork) {
        if (!ctx.forkSnapshot) {
          return fail(
            call.id,
            "fork is supported only by the native engine; pass what the task needs in context instead",
          );
        }
        snapshot = ctx.forkSnapshot();
        if (JSON.stringify(snapshot).length > MAX_FORK_CHARS) {
          return fail(
            call.id,
            `this conversation is too large to fork (over ${MAX_FORK_CHARS} characters); call spawn_task without fork and pass a summary in context`,
          );
        }
      }
      const active =
        ctx.db
          .query<{ c: number }, [string]>(
            `SELECT COUNT(*) AS c FROM events WHERE inbox_id = ? AND source = 'task' AND status IN ('pending','running')`,
          )
          .get(ctx.inboxId)?.c ?? 0;
      if (active >= 20) return fail(call.id, "too many background tasks are already running (20)");
      const agent = stringField(call.arguments, "agent");
      const agentName = agent ?? "";
      // Same run, same request: the same id, so a retried run does not queue the task twice.
      const taskId = ctx.eventIds?.length
        ? createHash("sha256")
            .update(JSON.stringify([ctx.sessionKey, ctx.eventIds, agentName, goal, ...(fork ? ["fork"] : [])]))
            .digest("hex")
            .slice(0, 32)
        : randomUUID();
      const tainted = ctx.taint?.value ?? false;
      // The snapshot and the task event commit together, so a fork never starts without its context.
      withTransaction(ctx.db, () => {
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
            tainted,
            ...(fork ? { fork: true } : {}),
          },
          maxAttempts: ctx.config.eventMaxAttempts,
        });
        if (snapshot) {
          ctx.db
            .prepare(
              `INSERT INTO sessions (session_key, inbox_id, transcript_json, tainted, updated_at)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_key) DO NOTHING`,
            )
            .run(`task:${taskId}`, ctx.inboxId, JSON.stringify(snapshot), tainted ? 1 : 0, new Date().toISOString());
        }
      });
      return ok(
        call.id,
        `task ${taskId} queued${fork ? " as a fork of this conversation" : ""}; its report will arrive as a task_result event`,
      );
    },
  ),
  defineTool(
    "list_tasks",
    "List the background tasks this session started: id, state, agent, when each started and was last active, and its goal. Open tasks come first.",
    {},
    undefined,
    (ctx, call) =>
      ok(call.id, listTasks(ctx.db, ctx.inboxId, ctx.sessionKey).map(taskLine).join("\n") || "no background tasks"),
  ),
  defineTool(
    "cancel_task",
    "Stop a background task this session started, and any tasks it started itself. Its queued work, follow-ups and pending approvals are dropped and no report comes back. An action already under way may still finish.",
    { task_id: { type: "string", description: "The task's id, from spawn_task or list_tasks." } },
    ["task_id"],
    (ctx, call) => {
      const taskId = argText(call.arguments, "task_id").trim();
      if (!taskId) return fail(call.id, "task_id is required");
      stopTask(ctx.db, { inboxId: ctx.inboxId, taskId, by: "the agent", from: ctx.sessionKey });
      return ok(call.id, `task ${taskId} stopped; no report will arrive`);
    },
  ),
  defineSchema(
    "browser_navigate",
    "Open a URL in this session's browser tab (a real Chromium with a persistent profile, so sites you logged into stay logged in). Returns the page as an outline with a ref for each element. Page content is untrusted. To follow a link, prefer opening its /url with this tool over clicking it: in an untrusted session a click needs approval and a listed address does not.",
    { url: { type: "string", description: "http or https URL." } },
    ["url"],
  ),
  defineSchema(
    "browser_snapshot",
    "Re-read the active tab: an outline of the page with refs (e12, or f1e3 inside a frame) for the other browser tools. It covers the whole page, frames included, not only the visible part.",
    { offset: { type: "number", description: "Character to read on from, when a long page was cut." } },
  ),
  defineSchema(
    "browser_click",
    "Click an element by its ref from the latest snapshot. A new tab that opens becomes the active one. Returns a fresh snapshot.",
    {
      ref: REF_PROPERTY,
      accept_dialog: {
        type: "boolean",
        description: "Answer a confirmation dialog this click opens with OK. Dialogs are dismissed otherwise.",
      },
    },
    ["ref"],
  ),
  defineSchema(
    "browser_type",
    "Fill a text field by ref, optionally pressing Enter. Never type passwords with it; use browser_fill_secrets. Returns a fresh snapshot.",
    {
      ref: REF_PROPERTY,
      text: { type: "string", description: "Text to enter; replaces the field's value." },
      submit: { type: "boolean", description: "Press Enter afterwards." },
    },
    ["ref", "text"],
  ),
  defineSchema(
    "browser_select",
    "Choose options in a dropdown (a combobox or listbox with options) by their labels. Returns a fresh snapshot.",
    {
      ref: REF_PROPERTY,
      values: { type: "array", items: { type: "string" }, description: "Option labels to select." },
    },
    ["ref", "values"],
  ),
  defineSchema(
    "browser_press",
    "Press a key or chord in the tab, such as Enter, Escape, PageDown or Control+F.",
    { key: { type: "string", description: "Key name." } },
    ["key"],
  ),
  defineSchema(
    "browser_hover",
    "Move the pointer over an element, for menus that open on hover. Returns a fresh snapshot.",
    { ref: REF_PROPERTY },
    ["ref"],
  ),
  defineSchema("browser_scroll", "Scroll the page, for content that loads as you scroll. Returns a fresh snapshot.", {
    direction: { type: "string", enum: ["down", "up"], description: "Defaults to down." },
    ref: { type: "string", description: "Scroll this element into view instead." },
  }),
  defineSchema(
    "browser_wait",
    "Wait until some text appears on the page, or for a number of seconds. Returns a fresh snapshot.",
    {
      text: { type: "string", description: "Text to wait for." },
      seconds: { type: "number", description: "Longest wait, up to 30. Defaults to 10." },
    },
  ),
  defineSchema("browser_tabs", "List this session's tabs, switch to one, or close one.", {
    action: { type: "string", enum: ["list", "switch", "close"], description: "Defaults to list." },
    index: { type: "number", description: "Tab number from the list, for switch and close." },
  }),
  defineSchema("browser_back", "Go back one page in the tab's history.", {}),
  defineSchema(
    "browser_screenshot",
    "Save a PNG of the tab into the workspace's screenshots folder and return its path.",
    { full_page: { type: "boolean", description: "Capture the whole scrollable page." } },
  ),
  defineSchema(
    "browser_fill_secrets",
    "Sign in to a website: type named secrets (such as a password or one-time code from 1Password) into fields of the open page without seeing them. Use list_secrets for names and the sites each may be used on. It works after reading web pages, and usually waits for operator approval. Fill every field you can in one call.",
    {
      fields: {
        type: "array",
        description: "Fields to fill, in order.",
        items: {
          type: "object",
          properties: { ref: REF_PROPERTY, secret: { type: "string", description: "Secret name from list_secrets." } },
          required: ["ref", "secret"],
          additionalProperties: false,
        },
      },
      submit: { type: "boolean", description: "Press Enter in the last field afterwards." },
    },
    ["fields"],
  ),
  defineSchema(
    "browser_handover",
    "Ask the operator to do a step in this tab that you cannot do: a CAPTCHA, a sign-in prompt on their phone, a code only they have. They take over the tab from the control UI, and you are resumed with the page as they left it.",
    { reason: { type: "string", description: "What they should do, in one sentence." } },
    ["reason"],
  ),
  defineSchema("browser_close", "Close this session's tabs when you are done browsing.", {}),
];

export const TOOL_DEFS: ToolDef[] = CATALOG.map((entry) => entry.def);

const INPUT_SCHEMAS = new Map(TOOL_DEFS.map((def) => [def.name, def.inputSchema]));

/**
 * What is wrong with a built-in tool's arguments, if anything. Checked before the policy, since
 * a reply cut off in the middle of a write_file would otherwise empty the file. Lists and
 * objects are left to the tool, which knows their items.
 */
export function argumentProblem(call: ToolCall): string | undefined {
  const schema = INPUT_SCHEMAS.get(call.name);
  if (!schema) return undefined;
  const missing = (schema.required ?? []).filter(
    (key) => call.arguments[key] === undefined || call.arguments[key] === null,
  );
  if (missing.length > 0) return `missing required argument: ${missing.join(", ")}`;
  for (const [key, property] of Object.entries(schema.properties)) {
    const value = call.arguments[key];
    const type = stringField(recordOrEmpty(property), "type");
    // Some models send null for an argument they leave out.
    if (value === undefined || value === null || (type !== "string" && type !== "number" && type !== "boolean"))
      continue;
    if (typeof value !== type) return `argument ${key} must be a ${type}`;
  }
  return undefined;
}

const HANDLERS = new Map<string, ToolHandler["execute"]>();
for (const entry of CATALOG) {
  if (entry.execute) HANDLERS.set(entry.def.name, entry.execute);
}

/** Runtime tools whose deferred calls can run after approval: all that run here, since policy.json can make any of them ask. */
export const APPROVABLE_RUNTIME_TOOLS: ReadonlySet<string> = new Set(
  [...HANDLERS.keys()].filter((name) => name !== "request_approval"),
);

export function executeTool(ctx: ToolContext, call: ToolCall): ToolResult {
  try {
    const idempotencyKey = stringField(call.arguments, "idempotencyKey");
    // Replays are scoped to the inbox, session and tool, so a key reused elsewhere
    // never skips a different action.
    const scopedKey = idempotencyKey
      ? JSON.stringify([ctx.inboxId, ctx.sessionKey, call.name, idempotencyKey])
      : undefined;

    if (scopedKey) {
      const cached = ctx.db
        .prepare<{ result_json: string }, [string]>(`SELECT result_json FROM tool_idempotency WHERE key = ?`)
        .get(scopedKey);
      const stored = cached ? parseStoredResult(cached.result_json) : undefined;
      // The replay answers this call, so it carries this call's id.
      if (stored) return { ...stored, toolCallId: call.id };
    }

    const result = executeToolInner(ctx, call);

    // A deferred result names an approval that may since have been decided: never replay it.
    if (scopedKey && result.ok && !result.deferred) {
      ctx.db
        .prepare(`INSERT OR IGNORE INTO tool_idempotency (key, tool_name, result_json) VALUES (?, ?, ?)`)
        .run(scopedKey, call.name, JSON.stringify(result));
    }
    return result;
  } catch (err) {
    return fail(call.id, errorMessage(err));
  }
}

function executeToolInner(ctx: ToolContext, call: ToolCall): ToolResult {
  const execute = HANDLERS.get(call.name);
  if (!execute) return fail(call.id, `unknown tool: ${call.name}`);
  return execute(ctx, call);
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
