import { createHash, randomUUID } from "node:crypto";
import { withTransaction } from "../../core/db.js";
import { insertEvent } from "../../inbox/store.js";
import { listTasks, stopTask, taskLine } from "../../inbox/tasks.js";
import { stringField } from "../../util/json.js";
import type { AgentMessage } from "../types.js";
import { type CatalogEntry, argText, defineSchema, defineTool, fail, ok } from "./define.js";

/** Largest parent transcript, in JSON characters, that spawn_task copies into a fork. */
export const MAX_FORK_CHARS = 200_000;

export const TASK_TOOLS: readonly CatalogEntry[] = [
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
            .query(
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
];
