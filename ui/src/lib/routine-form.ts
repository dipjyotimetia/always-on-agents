import type { CallArgs, ControlRoutes } from "../../../src/http/ui/contract.js";
import type { RoutineRow, RoutineTrigger } from "../../../src/http/ui/types.js";
import { schedule } from "./format.js";

/** The routine form's state and what it sends. Pure. */

export const STARTS = ["cron", "every", "event"] as const;
export type RoutineStart = (typeof STARTS)[number];

export const START_LABELS: Record<RoutineStart, string> = {
  cron: "At set times", every: "Every so often", event: "When an event arrives",
};

export const CONDITION_OPS = ["contains", "equals"] as const;
type Condition = RoutineTrigger["where"][number] & { id: number };

export type RoutineDraft = {
  name: string;
  instruction: string;
  start: RoutineStart;
  cron: string;
  minutes: string;
  source: string;
  where: Condition[];
  maxPerHour: string;
  agent: string;
  skill: string;
};

export function routineDraft(routine?: RoutineRow): RoutineDraft {
  const trigger = routine?.trigger;
  return {
    name: routine?.name ?? "",
    instruction: routine?.instruction ?? "",
    start: trigger ? "event" : routine?.everySeconds ? "every" : "cron",
    cron: routine?.cron ?? "0 9 * * *",
    minutes: routine?.everySeconds ? String(routine.everySeconds / 60) : "60",
    source: trigger?.source ?? "email",
    where: (trigger?.where ?? []).map((condition, id) => ({ ...condition, id })),
    maxPerHour: String(trigger?.maxPerHour ?? 6),
    agent: routine?.agent ?? "",
    skill: routine?.skill ?? "",
  };
}

export function addCondition(where: readonly Condition[], source: string): Condition[] {
  const id = Math.max(-1, ...where.map((item) => item.id)) + 1;
  return [...where, { id, field: source === "email" ? "from" : "", op: source === "email" ? "equals" : "contains", value: "" }];
}

type RoutineBody = CallArgs<ControlRoutes["saveRoutine"]>["body"];

export function routineBody(draft: RoutineDraft, create: boolean): RoutineBody {
  const start = draft.start === "event"
    ? {
      trigger: {
        source: draft.source.trim(),
        where: draft.where.map(({ field, op, value }) => ({ field: field.trim(), op, value })),
        maxPerHour: Number(draft.maxPerHour),
      },
    }
    : { schedule: draft.start === "cron" ? `cron:${draft.cron.trim()}` : String(Math.round(Number(draft.minutes) * 60)) };
  return { name: draft.name.trim(), instruction: draft.instruction, ...start, agent: draft.agent, skill: draft.skill, create };
}

/** When a routine runs, in a few words. */
export function startsWhen(routine: Pick<RoutineRow, "trigger" | "cron" | "everySeconds">): string {
  const { trigger } = routine;
  if (!trigger) return schedule(routine.cron, routine.everySeconds);
  const where = trigger.where.map((item) => `${item.field} ${item.op} “${item.value}”`).join(" and ");
  return `on ${trigger.source}${where ? ` where ${where}` : ""}`;
}
