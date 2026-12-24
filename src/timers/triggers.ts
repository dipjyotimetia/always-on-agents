import * as z from "zod/mini";
import { nowIso, type Db } from "../core/db.js";
import { fromMatches } from "../util/email.js";
import { InputError } from "../util/errors.js";
import { isRecord, tryParseJson } from "../util/json.js";

/**
 * Routines that start on an inbox event instead of a timer. The event keeps its own
 * session and stays untrusted; the routine only adds the operator's instruction, agent
 * and skill to its run (src/agent/routine-run.ts). So a trigger's conditions pick events,
 * they do not vouch for them.
 */
export type EventTrigger = {
  /** The event source: "email", "plugin", or the source a webhook sends. */
  source: string;
  /** All must hold. */
  where: TriggerCondition[];
  /** Runs per hour. More matching events wait for their turn. */
  maxPerHour: number;
};

export type TriggerCondition = {
  /** A field of the event's payload, with dots for nesting: "subject", "issue.title", "labels". */
  field: string;
  /** equals and contains ignore case. */
  op: "equals" | "contains";
  value: string;
};

const DEFAULT_MAX_PER_HOUR = 6;
const MAX_CONDITIONS = 5;
const HOUR_MS = 3_600_000;
/** How far ahead a busy routine's runs may be planned; events past that are set aside. */
const MAX_WAIT_MS = 24 * HOUR_MS;

/** What the operator, the agent or the runtime itself writes. These already say what to do. */
const OWN_SOURCES: ReadonlySet<string> = new Set([
  "cli",
  "chat",
  "operator",
  "routine",
  "timer",
  "approval",
  "task",
  "task_result",
]);

export function canTrigger(source: string): boolean {
  return !OWN_SOURCES.has(source);
}

const triggerSchema = z.object({
  source: z
    .string()
    .check(
      z.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/, "the event source must be a short name such as email or github"),
    ),
  where: z._default(
    z
      .array(
        z.object({
          field: z
            .string()
            .check(
              z.regex(
                /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,5}$/,
                "a condition's field must be a payload field such as subject or issue.title",
              ),
            ),
          op: z._default(z.enum(["equals", "contains"], "a condition is equals or contains"), "contains"),
          value: z
            .string()
            .check(
              z.trim(),
              z.minLength(1, "a condition needs a value"),
              z.maxLength(200, "a condition's value is too long"),
            ),
        }),
      )
      .check(z.maxLength(MAX_CONDITIONS, `at most ${MAX_CONDITIONS} conditions`)),
    [],
  ),
  maxPerHour: z._default(
    z.number().check(z.int(), z.gte(1, "at least 1 run per hour"), z.lte(60, "at most 60 runs per hour")),
    DEFAULT_MAX_PER_HOUR,
  ),
});

export function parseTrigger(value: unknown): EventTrigger {
  const parsed = triggerSchema.safeParse(value);
  if (!parsed.success) throw new InputError(parsed.error.issues[0]?.message ?? "invalid trigger");
  if (!canTrigger(parsed.data.source)) {
    throw new InputError(
      `${parsed.data.source} events are the agent's own; use email, plugin or the source your webhook sends`,
    );
  }
  return parsed.data;
}

export function readTrigger(json: string | null): EventTrigger | null {
  if (json === null) return null;
  const parsed = triggerSchema.safeParse(tryParseJson(json));
  return parsed.success ? parsed.data : null;
}

/** "email where from equals @acme.example and subject contains invoice" */
export function describeTrigger(trigger: EventTrigger): string {
  const where = trigger.where.map(({ field, op, value }) => `${field} ${op} "${value}"`).join(" and ");
  return `${trigger.source} event${where ? ` where ${where}` : ""}, at most ${trigger.maxPerHour} an hour`;
}

/** The plain values at a dotted path. A list stands for each of its items. */
function valuesAt(value: unknown, path: readonly string[]): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => valuesAt(item, path));
  const [key, ...rest] = path;
  if (key === undefined) return ["string", "number", "boolean"].includes(typeof value) ? [String(value)] : [];
  return isRecord(value) && Object.hasOwn(value, key) ? valuesAt(value[key], rest) : [];
}

export function matchesTrigger(trigger: EventTrigger, event: { source: string; payload: unknown }): boolean {
  if (trigger.source !== event.source) return false;
  return trigger.where.every(({ field, op, value }) =>
    valuesAt(event.payload, field.split(".")).some((found) => {
      // A sender's display name can hold anything, so an exact match looks at the address.
      if (op === "equals" && event.source === "email" && ["from", "to", "cc"].includes(field))
        return fromMatches(found, value);
      const [text, wanted] = [found.trim().toLowerCase(), value.toLowerCase()];
      return op === "equals" ? text === wanted : text.includes(wanted);
    }),
  );
}

export type TriggeredRun = {
  routine: string;
  /** When the run may start. */
  at: string;
  /** False when the routine already has a day of runs waiting. */
  accepted: boolean;
};

/** The active routine an incoming event starts, the first by name, and when its hourly limit lets it. */
export function routineForEvent(db: Db, event: { source: string; payload: unknown }): TriggeredRun | undefined {
  if (!canTrigger(event.source)) return undefined;
  const candidates = db
    .query<{ name: string; trigger_json: string }, []>(
      "SELECT name, trigger_json FROM routines WHERE trigger_json IS NOT NULL AND status = 'active' ORDER BY name",
    )
    .all();
  for (const { name, trigger_json: json } of candidates) {
    const trigger = readTrigger(json);
    if (!trigger || !matchesTrigger(trigger, event)) continue;
    const now = Date.now();
    // Runs are spaced so that any hour holds at most maxPerHour of them.
    const earlier = db
      .query<{ routine_at: string }, [string, number]>(
        "SELECT routine_at FROM events WHERE routine = ? AND routine_at IS NOT NULL ORDER BY routine_at DESC LIMIT 1 OFFSET ?",
      )
      .get(name, trigger.maxPerHour - 1);
    const at = earlier ? Math.max(now, Date.parse(earlier.routine_at) + HOUR_MS) : now;
    return { routine: name, at: at === now ? nowIso() : new Date(at).toISOString(), accepted: at - now <= MAX_WAIT_MS };
  }
  return undefined;
}

/** The paused routines these events would have started, by name. */
export function pausedRoutinesFor(db: Db, events: readonly { source: string; payload: string }[]): string[] {
  const paused = db
    .query<{ name: string; trigger_json: string }, []>(
      "SELECT name, trigger_json FROM routines WHERE trigger_json IS NOT NULL AND status <> 'active' ORDER BY name",
    )
    .all();
  return paused
    .filter(({ trigger_json: json }) => {
      const trigger = readTrigger(json);
      return (
        trigger !== null &&
        events.some(({ source, payload }) => matchesTrigger(trigger, { source, payload: tryParseJson(payload) }))
      );
    })
    .map(({ name }) => name);
}

/** Whether any event from this source has ever arrived. */
export function sourceSeen(db: Db, source: string): boolean {
  return db.query<{ id: number }, [string]>("SELECT id FROM events WHERE source = ? LIMIT 1").get(source) !== null;
}
