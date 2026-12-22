import type { Db } from "../core/db.js";
import { nowIso, withTransaction } from "../core/db.js";
import type { TaskRow, TaskState } from "../http/ui/types.js";
import { InputError } from "../util/errors.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import type { Config } from "../core/config.js";
import { findTaskEvent, insertEvent, type InboxEvent } from "./store.js";

/**
 * Background tasks (spawn_task) as the agent and the operator see them. A task is
 * its `task` event plus whatever is open in its own session, so nothing about it
 * is stored twice. A stopped task keeps a mark in its event's last_error; the
 * worker checks the mark, so stopping works from any process.
 */

const STOPPED = "stopped by ";
/** Newest tasks looked at for a list besides the open ones, and how many are returned. */
const SCAN = 500;
const LISTED = 50;

type Row = {
  task_id: string;
  session_key: string;
  payload: string;
  status: string;
  last_error: string | null;
  created_at: string;
  running: number;
  queued: number;
  approvals: number;
  due_at: string | null;
  dead: number;
  updated_at: string;
};

const SELECT_TASKS = `
  SELECT t.source_id AS task_id, t.session_key, t.payload, t.status, t.last_error, t.created_at,
    EXISTS (SELECT 1 FROM events e WHERE e.session_key = t.session_key AND e.status = 'running') AS running,
    EXISTS (SELECT 1 FROM events e WHERE e.session_key = t.session_key AND e.status IN ('pending','failed')) AS queued,
    EXISTS (SELECT 1 FROM deferred_calls d WHERE d.session_key = t.session_key AND d.status = 'pending') AS approvals,
    (SELECT MIN(f.due_at) FROM timers f WHERE f.session_key = t.session_key AND f.status = 'active') AS due_at,
    EXISTS (SELECT 1 FROM events e WHERE e.session_key = t.session_key AND e.status = 'dead') AS dead,
    (SELECT MAX(e.updated_at) FROM events e WHERE e.session_key = t.session_key) AS updated_at
  FROM events t WHERE t.inbox_id = ?1 AND t.source = 'task'`;

function stateOf(row: Row): TaskState {
  if (row.last_error?.startsWith(STOPPED)) return "stopped";
  if (row.running) return "running";
  if (row.approvals) return "approval";
  if (row.queued) return "queued";
  if (row.due_at) return "waiting";
  return row.dead ? "failed" : "done";
}

const OPEN_STATES: ReadonlySet<TaskState> = new Set(["running", "approval", "queued", "waiting"]);

function taskRow(row: Row): TaskRow {
  const payload = recordOrEmpty(tryParseJson(row.payload));
  const state = stateOf(row);
  return {
    id: row.task_id,
    sessionKey: row.session_key,
    state,
    open: OPEN_STATES.has(state),
    goal: (stringField(payload, "goal") ?? "").slice(0, 500),
    agent: stringField(payload, "agent") ?? "general",
    parentSessionKey: stringField(payload, "parentSessionKey") ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dueAt: state === "waiting" ? row.due_at : null,
  };
}

/** Open tasks first, then the newest finished ones; only those one session started, when given. */
export function listTasks(db: Db, inboxId: string, parentSessionKey?: string): TaskRow[] {
  const mine = parentSessionKey === undefined ? "" : " AND json_extract(t.payload, '$.parentSessionKey') = ?2";
  // The newest, and older ones with something open. Picked by id first: the rest of each row takes seven lookups.
  const tasks = db
    .query<Row, string[]>(
      `${SELECT_TASKS}${mine} AND t.id IN (
       SELECT id FROM (SELECT id FROM events t WHERE t.inbox_id = ?1 AND t.source = 'task'${mine} ORDER BY id DESC LIMIT ${SCAN})
       UNION SELECT id FROM events WHERE session_key LIKE 'task:%' AND session_key IN (
         SELECT session_key FROM timers WHERE status = 'active'
         UNION SELECT session_key FROM deferred_calls WHERE status = 'pending'
         UNION SELECT session_key FROM events WHERE inbox_id = ?1 AND status IN ('pending','running','failed')))
     ORDER BY t.id DESC`,
    )
    .all(inboxId, ...(parentSessionKey === undefined ? [] : [parentSessionKey]))
    .map(taskRow);
  return [...tasks.filter((task) => task.open), ...tasks.filter((task) => !task.open)].slice(0, LISTED);
}

function findTask(db: Db, inboxId: string, taskId: string): TaskRow | undefined {
  const row = db.query<Row, [string, string]>(`${SELECT_TASKS} AND t.source_id = ?2`).get(inboxId, taskId);
  return row ? taskRow(row) : undefined;
}

/** True once a task's session must not run or commit anything more. */
export function isTaskStopped(db: Db, inboxId: string, sessionKey: string): boolean {
  return findTaskEvent(db, inboxId, sessionKey)?.last_error?.startsWith(STOPPED) ?? false;
}

export type StopRequest = {
  inboxId: string;
  taskId: string;
  /** Who stops it, for the record. */
  by: "the operator" | "the agent";
  /** The session asking: it may stop only what it started, and needs no report. */
  from?: string;
};

/**
 * Stop a task and every open task it started. Queued work, follow-ups and pending
 * approvals are dropped here; a run in progress is cut off by the worker, and its
 * commits are refused from this transaction on.
 */
export function stopTask(db: Db, request: StopRequest): TaskRow {
  const { inboxId, taskId, by, from } = request;
  return withTransaction(db, () => {
    const task = findTask(db, inboxId, taskId);
    if (!task || (from !== undefined && task.parentSessionKey !== from)) throw new InputError("unknown task", 404);
    if (!task.open) throw new InputError(`this task is already over (${task.state})`, 409);
    const sessions = [task.sessionKey];
    // The list grows while it is walked, so tasks of tasks are stopped too.
    for (const sessionKey of sessions) {
      for (const child of listOpenChildren(db, inboxId, sessionKey)) sessions.push(child);
      closeSession(db, inboxId, sessionKey, by);
    }
    if (from === undefined && task.parentSessionKey !== null) reportStop(db, inboxId, task);
    return { ...task, state: "stopped", open: false, dueAt: null };
  });
}

function listOpenChildren(db: Db, inboxId: string, sessionKey: string): string[] {
  return db
    .query<Row, [string, string]>(`${SELECT_TASKS} AND json_extract(t.payload, '$.parentSessionKey') = ?2`)
    .all(inboxId, sessionKey)
    .map(taskRow)
    .filter((task) => task.open)
    .map((task) => task.sessionKey);
}

function closeSession(db: Db, inboxId: string, sessionKey: string, by: string): void {
  const now = nowIso();
  const mark = `${STOPPED}${by}`;
  // Dead events too: retrying one from Logs would wake a session that is over.
  db.prepare(
    `UPDATE events SET status = 'done', next_attempt_at = NULL, last_error = ?, updated_at = ?
     WHERE inbox_id = ? AND session_key = ? AND (status <> 'done' OR source = 'task')`,
  ).run(mark, now, inboxId, sessionKey);
  db.prepare(
    "UPDATE timers SET status = 'cancelled', updated_at = ? WHERE inbox_id = ? AND session_key = ? AND status = 'active'",
  ).run(now, inboxId, sessionKey);
  // An approval request that has not gone out yet asks about nothing now.
  db.prepare(
    `UPDATE outbox SET status = 'suppressed', updated_at = ? WHERE inbox_id = ? AND status = 'pending' AND idempotency_key IN (
       SELECT 'approval:' || id FROM deferred_calls WHERE session_key = ? AND status = 'pending')`,
  ).run(now, inboxId, sessionKey);
  db.prepare(
    "UPDATE deferred_calls SET status = 'expired', resolved_at = ?, resolved_by = ? WHERE inbox_id = ? AND session_key = ? AND status = 'pending'",
  ).run(now, by, inboxId, sessionKey);
  // Approved but not finished: the decision stands on record, and the call never completes.
  db.prepare(
    `UPDATE deferred_calls SET status = 'failed', executed_at = ?, result_json = ?
     WHERE inbox_id = ? AND session_key = ? AND status = 'approved'`,
  ).run(
    now,
    JSON.stringify({ error: "the task was stopped; if this call had already started, check what it did" }),
    inboxId,
    sessionKey,
  );
}

/** Deliver what a task's run ended with to the session that started it, unless the task goes on. Both engines commit through this. */
export function reportTask(
  db: Db,
  config: Config,
  run: {
    task: InboxEvent;
    events: readonly InboxEvent[];
    agent: string | undefined;
    outcome: string;
    report: string;
    tainted: boolean;
  },
): void {
  const { task, outcome } = run;
  const payload = recordOrEmpty(tryParseJson(task.payload));
  const parent = stringField(payload, "parentSessionKey");
  if (parent === undefined || outcome === "deferred" || outcome === "error") return;
  const { taskId, goal } = payload;
  insertEvent(db, {
    inboxId: task.inbox_id,
    source: "task_result",
    // One report per batch: a retried task, or one that ran again after a follow-up, reports again.
    sourceId: `${String(taskId ?? task.id)}:${run.events.map((event) => event.id).join(",")}`,
    sessionKey: parent,
    payload: {
      type: "task_result",
      taskId,
      agent: run.agent ?? "general",
      goal,
      outcome,
      report: run.report.slice(0, 20_000),
      tainted: run.tainted,
    },
    maxAttempts: config.eventMaxAttempts,
  });
}

/** The session that started the task is waiting for a report, so it hears that none will come. */
function reportStop(db: Db, inboxId: string, task: TaskRow): void {
  const { tainted } = recordOrEmpty(tryParseJson(findTaskEvent(db, inboxId, task.sessionKey)?.payload ?? ""));
  insertEvent(db, {
    inboxId,
    source: "task_result",
    sourceId: `${task.id}:stopped`,
    sessionKey: task.parentSessionKey,
    payload: {
      type: "task_result",
      taskId: task.id,
      agent: task.agent,
      goal: task.goal,
      outcome: "stopped",
      report:
        "The operator stopped this task. Do not start it again unless they ask. An action it had already started may have finished.",
      tainted: tainted === true,
    },
  });
}

/** One line per task, for the model. */
export function taskLine(task: TaskRow): string {
  const state =
    task.state === "approval"
      ? "waiting for the operator's approval"
      : task.state === "waiting"
        ? `waiting for a follow-up at ${task.dueAt ?? ""}`
        : task.state;
  return `${task.id} (${state}; agent ${task.agent}; started ${task.createdAt}; last activity ${task.updatedAt}): ${task.goal.slice(0, 300)}`;
}
