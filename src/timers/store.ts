import { type Db, nowIso, withTransaction } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
import { InputError } from "../util/errors.js";
import { parseJson } from "../util/json.js";
import { nextCronTime } from "../util/cron.js";
import { setActiveAttributes, spanSync } from "../ops/telemetry/spans.js";

export type TimerKind = "followup" | "schedule";

export type TimerRow = {
  id: number;
  inbox_id: string;
  kind: TimerKind;
  due_at: string;
  every_s: number | null;
  cron?: string | null;
  session_key: string | null;
  payload: string;
  status: "active" | "done" | "cancelled";
  created_at: string;
  updated_at: string;
};

function countActiveFollowups(db: Db, inboxId: string): number {
  const row = db
    .query<{ c: number }, [string]>(
      `SELECT COUNT(*) AS c FROM timers
       WHERE inbox_id = ? AND kind = 'followup' AND status = 'active'`,
    )
    .get(inboxId);
  return row?.c ?? 0;
}

function getTimer(db: Db, id: number): TimerRow | null {
  return db.query<TimerRow, [number]>(`SELECT * FROM timers WHERE id = ?`).get(id);
}

function insertedTimer(db: Db, id: number): TimerRow {
  const timer = getTimer(db, id);
  if (!timer) throw new Error(`timer ${id} missing after insert`);
  return timer;
}

export function createFollowup(
  db: Db,
  opts: {
    inboxId?: string;
    dueAt: Date;
    sessionKey?: string | null;
    note: string;
    minFollowupSeconds: number;
    maxActiveFollowups: number;
  },
): TimerRow {
  const inboxId = opts.inboxId ?? "default";
  const earliest = Date.now() + opts.minFollowupSeconds * 1000;
  const dueMs = Math.max(opts.dueAt.getTime(), earliest);
  if (Number.isNaN(new Date(dueMs).getTime())) throw new InputError("that is too far ahead for a follow-up");
  if (countActiveFollowups(db, inboxId) >= opts.maxActiveFollowups) {
    throw new Error(`follow-up cap reached (${opts.maxActiveFollowups})`);
  }

  const result = db
    .query(
      `INSERT INTO timers (inbox_id, kind, due_at, session_key, payload)
       VALUES (?, 'followup', ?, ?, ?)`,
    )
    .run(inboxId, new Date(dueMs).toISOString(), opts.sessionKey ?? null, JSON.stringify({ note: opts.note }));

  return insertedTimer(db, Number(result.lastInsertRowid));
}

export function createSchedule(
  db: Db,
  opts: {
    inboxId?: string;
    dueAt?: Date;
    everyS?: number;
    cron?: string;
    sessionKey?: string | null;
    payload: unknown;
  },
): TimerRow {
  let dueAt = opts.dueAt;
  if (opts.cron) {
    dueAt = nextCronTime(opts.cron, new Date());
  } else if (
    opts.everyS === undefined ||
    !Number.isSafeInteger(opts.everyS) ||
    opts.everyS < 1 ||
    opts.everyS > 31_536_000
  ) {
    throw new Error("Schedule requires an interval from 1 second to 1 year, or a cron expression");
  }
  dueAt ??= new Date(Date.now() + (opts.everyS ?? 0) * 1000);
  if (!Number.isFinite(dueAt.getTime())) throw new Error("Schedule requires a valid date");
  const result = db
    .query(
      `INSERT INTO timers (inbox_id, kind, due_at, every_s, cron, session_key, payload)
       VALUES (?, 'schedule', ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.inboxId ?? "default",
      dueAt.toISOString(),
      opts.cron ? null : (opts.everyS ?? null),
      opts.cron ?? null,
      opts.sessionKey ?? null,
      JSON.stringify(opts.payload),
    );
  return insertedTimer(db, Number(result.lastInsertRowid));
}

/** What still waits to fire, soonest first, without the timers of routines. */
export function listTimers(db: Db, limit = -1): TimerRow[] {
  return db
    .query<TimerRow, [number]>(
      `SELECT t.* FROM timers t LEFT JOIN routines r ON r.timer_id = t.id
       WHERE r.name IS NULL AND t.status = 'active'
       ORDER BY t.due_at ASC LIMIT ?`,
    )
    .all(limit);
}

/** Stop a timer set by the agent or on the command line. A routine's timer and a background task's follow-up have their own controls. */
export function cancelTimer(db: Db, id: number): void {
  withTransaction(db, () => {
    const timer = getTimer(db, id);
    if (!timer) throw new InputError("unknown timer", 404);
    const routine = db.query<{ name: string }, [number]>("SELECT name FROM routines WHERE timer_id = ?").get(id);
    if (routine)
      throw new InputError(
        `this timer belongs to the routine ${routine.name}; pause or delete the routine (nightporter routine pause ${routine.name})`,
        409,
      );
    if (timer.session_key?.startsWith("task:"))
      throw new InputError("a background task waits for this timer; stop the task instead", 409);
    if (timer.status !== "active") throw new InputError("this timer has already fired or was cancelled", 409);
    db.query("UPDATE timers SET status = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso(), id);
  });
}

/**
 * Work out again when cron schedules run next, because the time zone may have changed since that was stored:
 * "at nine" is nine o'clock where the service is now. In the same zone the answer is the same. What is due
 * already stays due.
 */
export function refreshCronTimes(db: Db, now = new Date()): void {
  withTransaction(db, () => {
    const timers = db
      .query<{ id: number; cron: string; due_at: string }, [string]>(
        "SELECT id, cron, due_at FROM timers WHERE status = 'active' AND cron IS NOT NULL AND due_at > ?",
      )
      .all(now.toISOString());
    for (const { id, cron, due_at: stored } of timers) {
      let next: string;
      try {
        next = nextCronTime(cron, now).toISOString();
      } catch {
        continue; // fireDueTimers ends a schedule that cannot be read
      }
      if (next !== stored)
        db.query("UPDATE timers SET due_at = ?, updated_at = ? WHERE id = ?").run(next, nowIso(), id);
    }
  });
}

/**
 * Fire due timers into the inbox inside one IMMEDIATE transaction per timer.
 * Schedule misfire policy: skip to next slot after now (no backlog storms).
 */
export function fireDueTimers(db: Db, now = new Date()): number {
  const due = db
    .query<TimerRow, [string]>(
      `SELECT * FROM timers
       WHERE status = 'active' AND due_at <= ?
       ORDER BY due_at ASC
       LIMIT 100`,
    )
    .all(now.toISOString());

  let fired = 0;
  for (const timer of due) {
    // A short root span per fire; the event it queues stores this traceparent so the run links back.
    spanSync(
      "nightporter.timer.fire",
      {
        root: true,
        attributes: {
          "nightporter.timer.id": timer.id,
          "nightporter.timer.kind": timer.kind,
          "nightporter.timer.due_at": timer.due_at,
        },
      },
      () =>
        withTransaction(db, () => {
          // Re-read under lock to avoid double-fire
          const fresh = getTimer(db, timer.id);
          if (fresh?.status !== "active") return;
          if (new Date(fresh.due_at).getTime() > now.getTime()) return;

          const routineRow = db
            .query<{ name: string; instruction: string; agent: string | null; skill: string | null }, [number]>(
              "SELECT name, instruction, agent, skill FROM routines WHERE timer_id = ?",
            )
            .get(fresh.id);
          const routine = routineRow
            ? {
                name: routineRow.name,
                instruction: routineRow.instruction,
                ...(routineRow.agent ? { agent: routineRow.agent } : {}),
                ...(routineRow.skill ? { skill: routineRow.skill } : {}),
              }
            : undefined;
          if (routine) setActiveAttributes({ "nightporter.routine": routine.name });
          const sourceId = `${fresh.id}:${fresh.due_at}`;
          insertEvent(db, {
            inboxId: fresh.inbox_id,
            source: routine ? "routine" : "timer",
            sourceId,
            sessionKey: fresh.session_key,
            payload: routine
              ? { ...routine, trigger: "schedule", dueAt: fresh.due_at }
              : {
                  timerId: fresh.id,
                  kind: fresh.kind,
                  dueAt: fresh.due_at,
                  body: parseJson(fresh.payload),
                },
          });

          if (fresh.kind === "followup") {
            db.query(`UPDATE timers SET status = 'done', updated_at = ? WHERE id = ?`).run(nowIso(), fresh.id);
          } else if (fresh.cron) {
            let next: string;
            try {
              next = nextCronTime(fresh.cron, now).toISOString();
            } catch {
              db.query("UPDATE timers SET status = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso(), fresh.id);
              fired += 1;
              return;
            }
            db.query(`UPDATE timers SET due_at = ?, updated_at = ? WHERE id = ?`).run(next, nowIso(), fresh.id);
          } else {
            const seconds = fresh.every_s ?? 86_400;
            const interval = (Number.isSafeInteger(seconds) && seconds >= 1 ? seconds : 86_400) * 1000;
            const previous = Date.parse(fresh.due_at);
            const next = previous + (Math.floor((now.getTime() - previous) / interval) + 1) * interval;
            db.query(`UPDATE timers SET due_at = ?, updated_at = ? WHERE id = ?`).run(
              new Date(next).toISOString(),
              nowIso(),
              fresh.id,
            );
          }
          fired += 1;
        }),
    );
  }
  return fired;
}
