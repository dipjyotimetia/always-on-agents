import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useReducer, useRef, type ReactNode } from "react";
import type { ChangeTopic, LiveEvent } from "../../../src/http/ui/types.js";
import { createBatcher } from "./batch.js";
import { initialLiveState, liveReducer, type LiveState } from "./live-reducer.js";
import { invalidate, RUN_END_KEYS, topicKeys } from "./queries.js";
import { StreamStatusContext } from "./stream-status.js";
import { openStream } from "./stream.js";

type LiveContextValue = { state: LiveState; clear(): void };

const LiveContext = createContext<LiveContextValue>({ state: initialLiveState, clear: () => {} });

/** Flush at least this often when animation frames do not fire (a hidden tab). */
const FLUSH_FALLBACK_MS = 250;
/** Flush at once past this many queued events, so the queue stays bounded. */
const MAX_QUEUED = 1_000;

/**
 * Holds the live feed for the whole shell. Events are queued and applied once
 * per animation frame (or by a timer when frames stop, as in a hidden tab), so
 * a busy run does not re-render the app per token.
 */
export function LiveProvider({ children, onUnauthorized }: { children: ReactNode; onUnauthorized(): void }) {
  const [state, dispatch] = useReducer(liveReducer, initialLiveState);
  const client = useQueryClient();
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;

  useEffect(() => {
    let epoch = "";
    let lastSeq = 0;
    const batch = createBatcher<LiveEvent>(
      (events) => dispatch({ type: "events", events }),
      {
        frame: (callback) => {
          const id = requestAnimationFrame(callback);
          return () => cancelAnimationFrame(id);
        },
        timer: (callback, ms) => {
          const id = setTimeout(callback, ms);
          return () => clearTimeout(id);
        },
      },
      { fallbackMs: FLUSH_FALLBACK_MS, maxQueued: MAX_QUEUED },
    );
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Set<ChangeTopic>();
    let runEnded = false;

    // A burst of changes (a run writing events, outbox and usage) refetches once.
    const scheduleRefresh = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        invalidate(client, [...topicKeys([...pending]), ...(runEnded ? RUN_END_KEYS : [])]);
        pending.clear();
        runEnded = false;
      }, 300);
    };
    let connected = false;

    const stop = openStream({
      since: () => lastSeq,
      onStatus: (status) => dispatch({ type: "status", status }),
      onUnauthorized: () => unauthorized.current(),
      onHello: (hello) => {
        batch.flush();
        if (epoch && epoch !== hello.epoch) lastSeq = 0;
        // "changed" frames are not replayed, so a reconnect refetches everything.
        if (connected) void client.invalidateQueries();
        connected = true;
        epoch = hello.epoch;
        dispatch({ type: "hello", hello });
      },
      onEvent: (event) => {
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
        batch.push(event);
        if (event.type === "run.end") {
          runEnded = true;
          scheduleRefresh();
        }
      },
      onChanged: (topics) => {
        for (const topic of topics) pending.add(topic);
        scheduleRefresh();
      },
    });
    return () => {
      stop();
      batch.cancel();
      clearTimeout(refreshTimer);
    };
  }, [client]);

  const value = useMemo(() => ({ state, clear: () => dispatch({ type: "clear" }) }), [state]);
  return (
    <LiveContext.Provider value={value}>
      <StreamStatusContext.Provider value={state.status}>{children}</StreamStatusContext.Provider>
    </LiveContext.Provider>
  );
}

export function useLive(): LiveContextValue {
  return useContext(LiveContext);
}
