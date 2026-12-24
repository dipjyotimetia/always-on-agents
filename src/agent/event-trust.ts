import { OPERATOR_SOURCES, type InboxEvent } from "../inbox/store.js";
import type { RunStarter } from "../policy/policy.js";
import { recordOrEmpty, tryParseJson } from "../util/json.js";
import { SeenLinks } from "./seen-links.js";

/** Event sources written by the operator or the runtime itself. Everything else is untrusted. */
const TRUSTED_SOURCES = new Set(["cli", "routine", "timer", "approval", "chat", "operator"]);

/** True when any event came from an untrusted source or carries untrusted content. */
export function eventsTainted(events: readonly InboxEvent[]): boolean {
  return events.some((event) => {
    if (event.source === "task" || event.source === "task_result") {
      const { tainted } = recordOrEmpty(tryParseJson(event.payload));
      return tainted === true;
    }
    return !TRUSTED_SOURCES.has(event.source);
  });
}

/** Who a run works for: the operator when any event is theirs, and outside when nothing else started it. */
export function startedBy(events: readonly InboxEvent[]): RunStarter {
  if (events.some(({ source }) => OPERATOR_SOURCES.some((own) => own === source))) return "operator";
  const outside = events.every(
    ({ source }) => !TRUSTED_SOURCES.has(source) && source !== "task" && source !== "task_result",
  );
  return outside && events.length > 0 ? "outside" : "runtime";
}

/** Whether someone wrote in the control UI or the terminal, and so reads the last words of the run there. */
export const readsReply = (events: readonly InboxEvent[]): boolean =>
  events.some(({ source }) => source === "operator");

/** Sources whose text the model may have written itself, such as its own follow-up note. */
const MODEL_WRITTEN_SOURCES = new Set(["timer", "task", "task_result", "approval", "routine"]);

/** Addresses in incoming messages; what the model wrote for itself is left out. */
export function eventLinks(events: readonly InboxEvent[]): SeenLinks {
  const links = new SeenLinks();
  for (const event of events) {
    if (event.source === "task") {
      // The parent wrote the goal. It counts when nothing untrusted could have shaped it.
      const { tainted } = recordOrEmpty(tryParseJson(event.payload));
      if (tainted !== true) links.add(event.payload);
    } else if (!MODEL_WRITTEN_SOURCES.has(event.source)) {
      links.add(event.payload);
    }
  }
  return links;
}
