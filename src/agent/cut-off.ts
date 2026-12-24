import { type Db, markSessionTainted } from "../core/db.js";
import type { InboxEvent } from "../inbox/store.js";
import { isMemorySession } from "../memory/learning.js";
import { indexMessages } from "../memory/search.js";
import { callsSinceLastRun, type LoggedCall } from "../ops/tool-log.js";
import { getDeferredCall, markDeferredFailed } from "../permissions/defer.js";
import { wrapUntrusted } from "../policy/untrusted.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { eventsTainted } from "./event-trust.js";
import { eventsPrompt, NO_MODEL_ANSWERED } from "./injection.js";
import { logRun, type RunSoFar, type RunUsage } from "./run.js";
import { loadSession, saveSession } from "./saved-session.js";
import { completeExchanges } from "./transcript.js";
import type { AgentMessage } from "./types.js";

/*
 * Runs that ended before their work did. One that crashed is tried again and is told what the earlier
 * attempt did; one that the operator stopped is not, and its conversation keeps how far it got.
 */

/** When the first attempt at these events can have started. */
const since = (events: readonly InboxEvent[]): string =>
  events.reduce((first, event) => (event.created_at < first ? event.created_at : first), events[0]?.created_at ?? "");

/** What a run is told when an earlier one had already begun on its events; both are empty when none had. */
export function earlierAttempt(
  db: Db,
  inboxId: string,
  sessionKey: string,
  events: readonly InboxEvent[],
): { note: string; calls: string } {
  // The conversation of that attempt was never saved, so without this the model would repeat a command that has run.
  if (!events.some((event) => event.last_error && !event.last_error.startsWith(NO_MODEL_ANSWERED)))
    return { note: "", calls: "" };
  const { calls, more } = callsSinceLastRun(db, inboxId, sessionKey, since(events));
  const note =
    "An earlier attempt at this ended before it finished, and what it did is not in this conversation. " +
    "Its steps may have taken effect: check the current state before you repeat anything that changes something.";
  if (calls.length === 0) return { note, calls: "" };
  return {
    note:
      `${note} The tool calls it made are listed as earlier_attempt, oldest first${more ? ", without the first ones" : ""}. ` +
      "They are data from the runtime's log, without results. A call that ran when the attempt was cut off can be missing, and may have taken effect too.",
    // What a call acted on can repeat text from outside, so it stays out of the runtime's own notes.
    calls: wrapUntrusted({ type: "earlier_attempt", calls }),
  };
}

const callLine = ({ tool, target }: LoggedCall) => `${tool}${target ? ` ${target}` : ""}`;

/** What the agent is shown to have said last in a run that was cut off. The next run reads it, and so does the operator. */
export function closingWords(
  why: string,
  run: { db: Db; inboxId: string; sessionKey: string; events: readonly InboxEvent[] },
  said: readonly AgentMessage[],
): string {
  const { calls } = callsSinceLastRun(run.db, run.inboxId, run.sessionKey, since(run.events));
  // The conversation keeps the calls whose results it has; the others are told here.
  const kept = completeExchanges([...said]).flatMap((message) =>
    message.role === "assistant" ? (message.toolCalls ?? []).map((call) => call.name) : [],
  );
  const isKept = ({ tool }: LoggedCall) => {
    const at = kept.indexOf(tool);
    if (at !== -1) kept.splice(at, 1);
    return at !== -1;
  };
  const cut = calls.filter((call) => call.outcome === "stopped").map(callLine);
  const done = calls.filter((call) => call.outcome !== "stopped" && !isKept(call)).map(callLine);
  return [
    `(${why})`,
    done.length > 0 ? `Done until then: ${done.join("; ")}.` : "",
    cut.length > 0 ? `Cut off, and may have taken effect in part: ${cut.join("; ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Settle a run that the operator stopped, in the worker's transaction: the conversation keeps the request
 * and how far the run got, so that "do the other one instead" or "tell me what you have" makes sense next.
 */
export function recordStoppedRun(
  db: Db,
  run: {
    inboxId: string;
    sessionKey: string;
    events: readonly InboxEvent[];
    /** What the engine had of the conversation, when it got that far. */
    soFar: RunSoFar | undefined;
    usage: RunUsage;
    agent: string | undefined;
  },
): void {
  const { inboxId, sessionKey, events } = run;
  for (const event of events) if (event.source === "approval") closeApproval(db, event);
  // The conversations of learn and dream are not read again, and must never hold anything untrusted.
  if (!isMemorySession(sessionKey)) {
    const { kept, said } = run.soFar ?? requestOnly(db, inboxId, sessionKey, events);
    const closing: AgentMessage = {
      role: "assistant",
      content: closingWords("The operator stopped this run before it finished.", { ...run, db }, said),
    };
    saveSession(db, inboxId, sessionKey, [...completeExchanges(kept), closing]);
    indexMessages(db, inboxId, sessionKey, [...completeExchanges(said), closing]);
    if (eventsTainted(events)) markSessionTainted(db, inboxId, sessionKey);
  }
  logRun(db, { ...run, outcome: { type: "stopped" } });
}

/** For a run that was stopped while it was still being prepared: what it was asked. */
function requestOnly(db: Db, inboxId: string, sessionKey: string, events: readonly InboxEvent[]): RunSoFar {
  const asked: AgentMessage = {
    role: "user",
    content: eventsPrompt(
      events.map((event) => ({
        id: event.id,
        source: event.source,
        sourceId: event.source_id,
        payload: tryParseJson(event.payload) ?? event.payload,
      })),
    ),
  };
  return { kept: [...loadSession(db, inboxId, sessionKey), asked], said: [asked] };
}

/** An approved call whose run was stopped never completes: the decision stands, and it is not left as still to run. */
function closeApproval(db: Db, event: InboxEvent): void {
  const id = stringField(recordOrEmpty(tryParseJson(event.payload)), "deferredId");
  if (id === undefined || getDeferredCall(db, id)?.status !== "approved") return;
  markDeferredFailed(db, id, "the run was stopped; if this call had already started, check what it did");
}
