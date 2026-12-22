import type { ActiveRun, LiveEvent, LiveEventType, StreamHello } from "../../../src/http/ui/types.js";
import { bool, isRecord, num, str, strings } from "./guards.js";

/** State of the live feed. Pure: no React or DOM here, so it is unit-tested. */

export type LiveStatus = "connecting" | "live" | "offline";

export type LiveState = {
  status: LiveStatus;
  epoch: string;
  lastSeq: number;
  /** The server's sequence at hello. Its active runs already count events up to here. */
  helloSeq: number;
  /** Newest first, capped at FEED_CAP. */
  feed: LiveEvent[];
  /** Active runs by run id. */
  active: Map<string, ActiveRun>;
};

export type LiveAction =
  | { type: "status"; status: LiveStatus }
  | { type: "hello"; hello: StreamHello }
  | { type: "events"; events: LiveEvent[] }
  | { type: "clear" };

export const FEED_CAP = 500;

export const initialLiveState: LiveState = {
  status: "connecting",
  epoch: "",
  lastSeq: 0,
  helloSeq: 0,
  feed: [],
  active: new Map(),
};

const EVENT_TYPES: readonly LiveEventType[] = [
  "run.start",
  "run.agent",
  "turn",
  "text",
  "tool.start",
  "tool.end",
  "run.end",
];

export function isLiveEvent(value: unknown): value is LiveEvent {
  if (!isRecord(value)) return false;
  const type = str(value, "type");
  return (
    num(value, "seq") !== undefined &&
    typeof value["at"] === "string" &&
    typeof value["runId"] === "string" &&
    typeof value["sessionKey"] === "string" &&
    num(value, "depth") !== undefined &&
    isRecord(value["data"]) &&
    EVENT_TYPES.some((known) => known === type)
  );
}

function isActiveRun(value: unknown): value is ActiveRun {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["sessionKey"] === "string" &&
    typeof value["startedAt"] === "string"
  );
}

export function parseHello(value: unknown): StreamHello | undefined {
  if (!isRecord(value)) return undefined;
  const active = Array.isArray(value["active"]) ? value["active"].filter(isActiveRun) : [];
  return { epoch: str(value, "epoch") ?? "", seq: num(value, "seq") ?? 0, active };
}

/** Fold one event into the active run it belongs to. Returns the new run, or undefined when it ended. */
export function applyToRun(run: ActiveRun | undefined, event: LiveEvent): ActiveRun | undefined {
  if (event.type === "run.end") return undefined;
  const { data } = event;
  const base: ActiveRun = run ?? {
    id: event.runId,
    sessionKey: event.sessionKey,
    agent: event.agent ?? "main",
    startedAt: event.at,
    turns: 0,
    tokens: 0,
    toolCalls: 0,
    sources: strings(data["sources"]),
    lastActivityAt: event.at,
  };
  const next: ActiveRun = { ...base, lastActivityAt: event.at };
  switch (event.type) {
    case "run.agent":
      next.agent = str(data, "agent") ?? next.agent;
      break;
    case "turn":
      next.turns = num(data, "turn") ?? next.turns;
      next.tokens = num(data, "tokens") ?? next.tokens;
      break;
    case "tool.start": {
      next.toolCalls += 1;
      const name = str(data, "name");
      if (event.depth === 0 && name) next.current = name;
      break;
    }
    case "tool.end":
      if (event.depth === 0) delete next.current;
      break;
    default:
      break;
  }
  return next;
}

export function liveReducer(state: LiveState, action: LiveAction): LiveState {
  switch (action.type) {
    case "status":
      // Trying again is not being back: "offline" stays until the server answers.
      return action.status === state.status || (action.status === "connecting" && state.status === "offline")
        ? state
        : { ...state, status: action.status };
    case "hello": {
      const { hello } = action;
      // A new epoch means the runtime restarted and its sequence numbers began again.
      const restarted = state.epoch !== "" && state.epoch !== hello.epoch;
      return {
        ...state,
        status: "live",
        epoch: hello.epoch,
        helloSeq: hello.seq,
        lastSeq: restarted ? 0 : state.lastSeq,
        feed: restarted ? [] : state.feed,
        active: new Map(hello.active.map((run) => [run.id, run])),
      };
    }
    case "events": {
      let { lastSeq } = state;
      const fresh: LiveEvent[] = [];
      const active = new Map(state.active);
      for (const event of action.events) {
        if (event.seq <= lastSeq) continue;
        lastSeq = event.seq;
        fresh.push(event);
        // Replayed history: shown in the feed, already counted in the runs hello listed.
        if (event.seq <= state.helloSeq) continue;
        const run = applyToRun(active.get(event.runId), event);
        if (run) active.set(event.runId, run);
        else active.delete(event.runId);
      }
      if (fresh.length === 0) return state;
      const feed = [...fresh.reverse(), ...state.feed].slice(0, FEED_CAP);
      return { ...state, lastSeq, feed, active };
    }
    case "clear":
      return { ...state, feed: [] };
  }
}

/* ---------- feed views ---------- */

export type FeedFilter = "all" | "tools" | "text" | "errors";

function toolKey(event: LiveEvent): string {
  return `${event.runId}:${str(event.data, "id") ?? ""}`;
}

export function isErrorEvent(event: LiveEvent): boolean {
  if (event.type === "tool.end") return bool(event.data, "ok") === false;
  if (event.type === "run.end") {
    const outcome = str(event.data, "outcome");
    return outcome === "error" || outcome === "aborted";
  }
  return false;
}

/**
 * The feed as shown: turn events hidden, a tool.start folded into its tool.end,
 * then filtered by session and kind. Input and output are newest first.
 */
export function visibleFeed(
  feed: readonly LiveEvent[],
  opts: { session?: string; filter?: FeedFilter; limit?: number } = {},
): LiveEvent[] {
  const finished = new Set(feed.filter((event) => event.type === "tool.end").map(toolKey));
  const filter = opts.filter ?? "all";
  const out: LiveEvent[] = [];
  for (const event of feed) {
    if (event.type === "turn") continue;
    if (event.type === "tool.start" && finished.has(toolKey(event))) continue;
    if (opts.session && event.sessionKey !== opts.session) continue;
    if (filter === "tools" && event.type !== "tool.start" && event.type !== "tool.end") continue;
    if (filter === "text" && event.type !== "text") continue;
    if (filter === "errors" && !isErrorEvent(event)) continue;
    out.push(event);
    if (opts.limit !== undefined && out.length >= opts.limit) break;
  }
  return out;
}

/** Finds the tool.start that a tool.end finished, for showing its arguments. Built once per feed. */
export function toolStarts(feed: readonly LiveEvent[]): (end: LiveEvent) => LiveEvent | undefined {
  const starts = new Map<string, LiveEvent>();
  for (const event of feed) if (event.type === "tool.start") starts.set(toolKey(event), event);
  return (end) => (end.type === "tool.end" ? starts.get(toolKey(end)) : undefined);
}

/** Sessions seen in the feed, newest first, for the session filter. */
export function feedSessions(feed: readonly LiveEvent[]): string[] {
  return [...new Set(feed.map((event) => event.sessionKey))];
}
