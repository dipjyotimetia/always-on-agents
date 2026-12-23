import { randomUUID } from "node:crypto";
import { nowIso, withTransaction, type Db } from "../core/db.js";
import { insertEvent, type InboxEvent } from "../inbox/store.js";
import { isSkillName } from "../memory/skill-format.js";
import { createSchedule } from "./store.js";
import { nextCronTime } from "../util/cron.js";
import { errorMessage, InputError } from "../util/errors.js";
import { parseTrigger, readTrigger, type EventTrigger } from "./triggers.js";

export type Routine = {
  name: string;
  instruction: string;
  /** Null for a routine that starts on an event. */
  timer_id: number | null;
  due_at: string | null;
  every_s: number | null;
  cron: string | null;
  agent: string | null;
  /** Approved skill whose SKILL.md is put in the run prompt. */
  skill: string | null;
  /** The events that start it, as JSON (EventTrigger); null for one on a timer. */
  trigger_json: string | null;
  status: "active" | "cancelled";
};

const selectRoutine = `SELECT r.name, r.instruction, r.agent, r.skill, r.trigger_json, r.timer_id, t.due_at, t.every_s, t.cron,
    COALESCE(t.status, r.status) AS status
  FROM routines r LEFT JOIN timers t ON t.id = r.timer_id`;

export function listRoutines(db: Db): Routine[] {
  return db.query<Routine, []>(`${selectRoutine} ORDER BY r.name`).all();
}

function getRoutine(db: Db, name: string): Routine {
  const routine = db.query<Routine, [string]>(`${selectRoutine} WHERE r.name = ?`).get(name);
  if (!routine) throw new InputError(`Unknown routine: ${name}`);
  return routine;
}

/** Parse "3600", "cron:0 9 * * 1-5" or "@daily" into a schedule. */
export function parseRoutineSchedule(value: string): { everySeconds?: number; cron?: string } {
  const trimmed = value.trim();
  if (trimmed.startsWith("cron:")) return { cron: trimmed.slice(5).trim() };
  if (trimmed.startsWith("@")) return { cron: trimmed };
  return { everySeconds: Number(trimmed) };
}

/** When a routine runs: on a schedule, or on inbox events that match its trigger. */
type RoutineStart = { cron: string } | { everyS: number } | { trigger: EventTrigger };

export type RoutineInput = {
  name: string;
  instruction: string;
  everySeconds?: number;
  cron?: string;
  /** Start on matching events instead of a schedule. */
  trigger?: unknown;
  agent?: string;
  /** Skill to run; the instruction may then be empty. */
  skill?: string;
};

/** Check a routine without saving it. Throws InputError naming what is wrong. */
export function checkRoutine(opts: RoutineInput): {
  name: string;
  instruction: string;
  agent: string | null;
  skill: string | null;
  start: RoutineStart;
} {
  const { name, everySeconds, cron, trigger } = opts;
  const agent = opts.agent?.trim() || null;
  const skill = opts.skill?.trim() || null;
  if (skill && !isSkillName(skill)) throw new InputError("invalid skill name");
  const instruction = opts.instruction.trim() || (skill ? `Follow the ${skill} skill.` : "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw new InputError("Routine name must contain 1–64 letters, digits, underscores or hyphens");
  }
  if (!instruction || instruction.length > 8_000) {
    throw new InputError("Routine instruction must contain 1–8,000 characters");
  }
  let start: RoutineStart;
  if (trigger !== undefined) {
    if (cron !== undefined || everySeconds !== undefined)
      throw new InputError("a routine starts on a schedule or on an event, not both");
    start = { trigger: parseTrigger(trigger) };
  } else if (cron) {
    try {
      nextCronTime(cron, new Date());
    } catch (error) {
      throw new InputError(errorMessage(error));
    }
    start = { cron };
  } else if (
    everySeconds === undefined ||
    !Number.isSafeInteger(everySeconds) ||
    everySeconds < 1 ||
    everySeconds > 31_536_000
  ) {
    throw new InputError("Routine interval must be from 1 second to 1 year");
  } else {
    start = { everyS: everySeconds };
  }
  if (agent && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agent)) throw new InputError("invalid agent name");
  return { name, instruction, agent, skill, start };
}

/** Create a routine, or change the one with this name. A paused one stays paused. */
export function saveRoutine(db: Db, opts: RoutineInput): Routine {
  const { name, instruction, agent, skill, start } = checkRoutine(opts);
  return withTransaction(db, () => {
    const existing = findRoutine(db, name);
    const status = existing?.status ?? "active";
    const timerId = "trigger" in start ? null : saveRoutineTimer(db, name, start, existing?.timer_id ?? null, status);
    db.query(
      `INSERT INTO routines (name, instruction, agent, skill, timer_id, trigger_json, status) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET instruction = excluded.instruction, agent = excluded.agent, skill = excluded.skill,
         timer_id = excluded.timer_id, trigger_json = excluded.trigger_json, status = excluded.status`,
    ).run(name, instruction, agent, skill, timerId, "trigger" in start ? JSON.stringify(start.trigger) : null, status);
    if (timerId === null && existing?.timer_id) db.query("DELETE FROM timers WHERE id = ?").run(existing.timer_id);
    return getRoutine(db, name);
  });
}

function saveRoutineTimer(
  db: Db,
  name: string,
  start: { cron: string } | { everyS: number },
  timerId: number | null,
  status: Routine["status"],
): number {
  const dueAt = "cron" in start ? nextCronTime(start.cron, new Date()) : new Date(Date.now() + start.everyS * 1000);
  const id = timerId ?? createSchedule(db, { dueAt, ...start, sessionKey: `routine:${name}`, payload: { name } }).id;
  db.query("UPDATE timers SET due_at = ?, every_s = ?, cron = ?, status = ?, updated_at = ? WHERE id = ?").run(
    dueAt.toISOString(),
    "cron" in start ? null : start.everyS,
    "cron" in start ? start.cron : null,
    status,
    nowIso(),
    id,
  );
  return id;
}

/** Remove a routine and its timer. Runs already queued still finish. */
export function deleteRoutine(db: Db, name: string): Routine {
  return withTransaction(db, () => {
    const routine = getRoutine(db, name);
    db.query("DELETE FROM routines WHERE name = ?").run(name);
    if (routine.timer_id !== null) db.query("DELETE FROM timers WHERE id = ?").run(routine.timer_id);
    return routine;
  });
}

export function findRoutine(db: Db, name: string): Routine | undefined {
  return db.query<Routine, [string]>(`${selectRoutine} WHERE r.name = ?`).get(name) ?? undefined;
}

/**
 * Make sure a code-provisioned routine (heartbeat, dream) exists with this cron.
 * A missing routine is created; one with another cron gets the new cron and the
 * given instruction and is resumed; one with the same cron is left alone, paused
 * or not, so an operator's pause survives restarts.
 */
export function ensureRoutine(
  db: Db,
  opts: { name: string; cron: string; instruction: string },
): {
  routine: Routine;
  change: "created" | "updated" | "unchanged";
} {
  return withTransaction(db, () => {
    const existing = findRoutine(db, opts.name);
    if (existing?.cron === opts.cron) return { routine: existing, change: "unchanged" as const };
    saveRoutine(db, { name: opts.name, cron: opts.cron, instruction: opts.instruction });
    const routine = setRoutinePaused(db, opts.name, false);
    return { routine, change: existing ? ("updated" as const) : ("created" as const) };
  });
}

export function setRoutinePaused(db: Db, name: string, paused: boolean): Routine {
  return withTransaction(db, () => {
    const routine = getRoutine(db, name);
    const status = paused ? "cancelled" : "active";
    if (routine.status === status) return routine;
    if (routine.timer_id === null) {
      db.query("UPDATE routines SET status = ? WHERE name = ?").run(status, name);
      return getRoutine(db, name);
    }
    const due = (
      routine.cron ? nextCronTime(routine.cron, new Date()) : new Date(Date.now() + (routine.every_s ?? 86_400) * 1000)
    ).toISOString();
    db.query("UPDATE timers SET status = ?, due_at = ?, updated_at = ? WHERE id = ?").run(
      status,
      due,
      nowIso(),
      routine.timer_id,
    );
    return getRoutine(db, name);
  });
}

export function testRoutine(db: Db, name: string): InboxEvent {
  const routine = getRoutine(db, name);
  const trigger = readTrigger(routine.trigger_json);
  if (trigger)
    throw new InputError(
      `${name} starts on ${trigger.source} events, so it has nothing to work on now. Send a matching event to try it.`,
      409,
    );
  const result = insertEvent(db, {
    source: "routine",
    sourceId: `test:${randomUUID()}`,
    sessionKey: `routine:${routine.name}`,
    payload: {
      name: routine.name,
      instruction: routine.instruction,
      trigger: "test",
      ...(routine.agent ? { agent: routine.agent } : {}),
      ...(routine.skill ? { skill: routine.skill } : {}),
    },
  });
  if (!result.event) throw new Error("Could not queue routine test");
  return result.event;
}

export function listRoutineHistory(db: Db, name: string) {
  const routine = getRoutine(db, name);
  return db
    .query<
      {
        event_id: number;
        session_key: string;
        status: InboxEvent["status"];
        attempts: number;
        last_error: string | null;
        outcome: string | null;
        created_at: string;
      },
      [string]
    >(
      `SELECT e.id AS event_id, COALESCE(e.session_key, 'ephemeral:' || e.id) AS session_key, e.status, e.attempts, e.last_error, e.created_at,
        (SELECT l.outcome FROM run_log l, json_each(l.event_ids) ids
          WHERE l.session_key = COALESCE(e.session_key, 'ephemeral:' || e.id) AND ids.value = e.id ORDER BY l.id DESC LIMIT 1) AS outcome
     FROM events e WHERE e.id IN (
       SELECT id FROM events WHERE routine = ?1 OR (source = 'routine' AND session_key = 'routine:' || ?1) ORDER BY id DESC LIMIT 20)
     ORDER BY e.id DESC`,
    )
    .all(routine.name);
}
