import type { RunServices } from "../agent/run.js";
import type { InboxEvent } from "../inbox/store.js";
import { markEventsDone } from "../inbox/store.js";
import { isTaskStopped } from "../inbox/tasks.js";
import { isStopped } from "../core/stop.js";
import { PLUGIN_SOURCE } from "../plugins/host.js";
import { type BatchRun, runBatch } from "./run-batch.js";

/** What the sessions of one worker pass share. */
export type PassContext = Pick<BatchRun, "db" | "config" | "brain" | "runner" | "inboxId" | "fenced" | "runSignal"> & {
  /** Ends the whole pass once the runtime is stopped. */
  stop: AbortController;
  /** Task sessions running now. A stop is a mark in the database, so another process can set it. */
  taskStops: Map<string, AbortController>;
  /** Whether another run may start: not stopped, and within the budgets. */
  mayRun: () => boolean;
};

/** Run the claimed events of one session in order. Events it does not get to go back to the inbox. */
export async function runSession(
  pass: PassContext,
  sessionKey: string,
  events: InboxEvent[],
  services: RunServices | undefined,
): Promise<void> {
  const { db, config, brain, runner, inboxId, fenced, runSignal, stop, taskStops } = pass;
  const unprocessed = new Set(events.map((event) => event.id));
  /** Events whose run began, so its steps may have taken effect when it is cut off. */
  const begun = new Set<number>();
  const taskStop = sessionKey.startsWith("task:") ? new AbortController() : undefined;
  if (taskStop) taskStops.set(sessionKey, taskStop);
  const sessionSignal = taskStop ? AbortSignal.any([runSignal, taskStop.signal]) : runSignal;
  /** Read in the caller's transaction, so nothing a stopped task does can commit after the stop. */
  const checkTask = () => {
    if (taskStop && !taskStop.signal.aborted && isTaskStopped(db, inboxId, sessionKey))
      taskStop.abort(new Error("task stopped"));
    return taskStop?.signal.aborted === true;
  };
  const guard = <T>(work: () => T) =>
    fenced(() => {
      runSignal.throwIfAborted();
      if (isStopped(config)) {
        stop.abort(new Error("runtime stopped"));
        runSignal.throwIfAborted();
      }
      if (checkTask()) sessionSignal.throwIfAborted();
      return work();
    });

  try {
    for (const batch of splitControlEvents(events)) {
      if (!pass.mayRun()) return;
      const ids = batch.map((event) => event.id);
      const result = await runBatch({
        db,
        config,
        brain,
        runner,
        services,
        inboxId,
        sessionKey,
        batch,
        runSignal,
        sessionSignal,
        fenced,
        guard,
        taskStopped: checkTask,
        onBegin: () => {
          for (const id of ids) begun.add(id);
        },
      });
      if (result === "released") return;
      for (const id of ids) unprocessed.delete(id);
      // Later events wait for the failed one's retry, so they never run out of order.
      if (result === "failed") return;
    }
  } finally {
    taskStops.delete(sessionKey);
    if (unprocessed.size > 0) {
      fenced(() => {
        // Whatever reached a stopped task in the meantime is dropped, not queued again.
        if (checkTask()) return markEventsDone(db, [...unprocessed]);
        const reset = db.query(
          "UPDATE events SET status = 'pending', attempts = attempts - 1, last_error = COALESCE(?, last_error) WHERE id = ? AND status = 'running'",
        );
        for (const id of unprocessed) reset.run(begun.has(id) ? "stopped before the run finished" : null, id);
      });
    }
  }
}

function splitControlEvents(events: InboxEvent[]): InboxEvent[][] {
  const batches: InboxEvent[][] = [];
  let regular: InboxEvent[] = [];
  for (const event of events) {
    // A plugin event can fill the prompt on its own, so each gets a run.
    // One that started a routine has its own instruction.
    if (event.routine !== null || ["approval", "routine", "task", PLUGIN_SOURCE].includes(event.source)) {
      if (regular.length > 0) batches.push(regular);
      batches.push([event]);
      regular = [];
    } else {
      regular.push(event);
    }
  }
  if (regular.length > 0) batches.push(regular);
  return batches;
}
