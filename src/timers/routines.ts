import { randomUUID } from "node:crypto";
import { nowIso, withTransaction, type Db } from "../core/db.js";
import { insertEvent, type InboxEvent } from "../inbox/store.js";
import { createSchedule } from "./store.js";
import { nextCronTime } from "./cron.js";
import { InputError } from "../util/errors.js";

export type Routine = {
  name: string;
  instruction: string;
  timer_id: number;
  due_at: string;
  every_s: number | null;
  cron: string | null;
  agent: string | null;
  /** Approved skill whose SKILL.md is put in the run prompt. */
  skill: string | null;
  status: "active" | "cancelled";
};

const selectRoutine = `SELECT r.name, r.instruction, r.agent, r.skill, r.timer_id, t.due_at, t.every_s, t.cron, t.status
  FROM routines r JOIN timers t ON t.id = r.timer_id`;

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

export function saveRoutine(db: Db, opts: {
  name: string;
  instruction: string;
  everySeconds?: number;
  cron?: string;
  agent?: string;
  /** Skill to run; the instruction may then be empty. */
  skill?: string;
}): Routine {
  const { name, everySeconds, cron } = opts;
  const agent = opts.agent?.trim() || null;
  const skill = opts.skill?.trim() || null;
  if (skill && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(skill)) throw new Error("invalid skill name");
  const instruction = opts.instruction.trim() || (skill ? `Follow the ${skill} skill.` : "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw new Error("Routine name must contain 1–64 letters, digits, underscores or hyphens");
  }
  if (!instruction || instruction.length > 8_000) {
    throw new Error("Routine instruction must contain 1–8,000 characters");
  }
  let schedule: { cron: string } | { everyS: number };
  if (cron) {
    nextCronTime(cron, new Date());
    schedule = { cron };
  } else if (everySeconds === undefined || !Number.isSafeInteger(everySeconds) || everySeconds < 1 ||
      everySeconds > 31_536_000) {
    throw new Error("Routine interval must be from 1 second to 1 year");
  } else {
    schedule = { everyS: everySeconds };
  }
  if (agent && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agent)) throw new Error("invalid agent name");
  return withTransaction(db, () => {
    const existing = db.query<{ timer_id: number }, [string]>(
      "SELECT timer_id FROM routines WHERE name = ?",
    ).get(name);
    const dueAt = "cron" in schedule
      ? nextCronTime(schedule.cron, new Date())
      : new Date(Date.now() + schedule.everyS * 1000);
    if (existing) {
      db.prepare("UPDATE routines SET instruction = ?, agent = ?, skill = ? WHERE name = ?").run(instruction, agent, skill, name);
      db.prepare("UPDATE timers SET due_at = ?, every_s = ?, cron = ?, updated_at = ? WHERE id = ?")
        .run(dueAt.toISOString(), "cron" in schedule ? null : schedule.everyS, cron ?? null, nowIso(), existing.timer_id);
    } else {
      const timer = createSchedule(db, {
        dueAt, ...schedule, sessionKey: `routine:${name}`, payload: { name },
      });
      db.prepare("INSERT INTO routines (name, instruction, timer_id, agent, skill) VALUES (?, ?, ?, ?, ?)")
        .run(name, instruction, timer.id, agent, skill);
    }
    return getRoutine(db, name);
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
export function ensureRoutine(db: Db, opts: { name: string; cron: string; instruction: string }): {
  routine: Routine; change: "created" | "updated" | "unchanged";
} {
  return withTransaction(db, () => {
    const existing = findRoutine(db, opts.name);
    if (existing?.cron === opts.cron) return { routine: existing, change: "unchanged" as const };
    saveRoutine(db, { name: opts.name, cron: opts.cron, instruction: opts.instruction });
    const routine = setRoutinePaused(db, opts.name, false);
    return { routine, change: existing ? "updated" as const : "created" as const };
  });
}

export function setRoutinePaused(db: Db, name: string, paused: boolean): Routine {
  return withTransaction(db, () => {
    const routine = getRoutine(db, name);
    const status = paused ? "cancelled" : "active";
    if (routine.status === status) return routine;
    const due = (routine.cron
      ? nextCronTime(routine.cron, new Date())
      : new Date(Date.now() + (routine.every_s ?? 86_400) * 1000)).toISOString();
    db.prepare("UPDATE timers SET status = ?, due_at = ?, updated_at = ? WHERE id = ?")
      .run(status, due, nowIso(), routine.timer_id);
    return getRoutine(db, name);
  });
}

export function testRoutine(db: Db, name: string): InboxEvent {
  const routine = getRoutine(db, name);
  const result = insertEvent(db, {
    source: "routine",
    sourceId: `test:${randomUUID()}`,
    sessionKey: `routine:${routine.name}`,
    payload: {
      name: routine.name, instruction: routine.instruction, trigger: "test",
      ...(routine.agent ? { agent: routine.agent } : {}),
      ...(routine.skill ? { skill: routine.skill } : {}),
    },
  });
  if (!result.event) throw new Error("Could not queue routine test");
  return result.event;
}

export function listRoutineHistory(db: Db, name: string) {
  const routine = getRoutine(db, name);
  return db.query<{
    event_id: number;
    status: InboxEvent["status"];
    attempts: number;
    last_error: string | null;
    outcome: string | null;
    created_at: string;
  }, [string]>(
    `SELECT e.id AS event_id, e.status, e.attempts, e.last_error, e.created_at,
        (SELECT l.outcome FROM run_log l, json_each(l.event_ids) ids
          WHERE l.session_key = e.session_key AND ids.value = e.id ORDER BY l.id DESC LIMIT 1) AS outcome
     FROM events e WHERE e.source = 'routine' AND e.session_key = ? ORDER BY e.id DESC LIMIT 20`,
  ).all(`routine:${routine.name}`);
}
