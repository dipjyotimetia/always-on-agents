import { recordAudit } from "../../ops/audit.js";
import { saveRoutineTool } from "../../timers/routine-request.js";
import { listRoutines } from "../../timers/routines.js";
import { createFollowup } from "../../timers/store.js";
import { describeTrigger, readTrigger } from "../../timers/triggers.js";
import { type CatalogEntry, argText, defineTool, ok } from "./define.js";

export const SCHEDULE_TOOLS: readonly CatalogEntry[] = [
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
];
