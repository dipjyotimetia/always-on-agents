import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useReducer, useRef, type ReactNode } from "react";
import type { LiveEvent } from "../../../src/http/ui/types.js";
import { bool } from "./guards.js";
import { initialLiveState, liveReducer, type LiveState } from "./live-reducer.js";
import { invalidate, keys, RUN_END_KEYS } from "./queries.js";
import { openStream } from "./stream.js";

type LiveContextValue = { state: LiveState; clear(): void };

const LiveContext = createContext<LiveContextValue>({ state: initialLiveState, clear: () => {} });

/**
 * Holds the live feed for the whole shell. Events are queued and applied once
 * per animation frame, so a busy run does not re-render the app per token.
 */
export function LiveProvider({ children, onUnauthorized }: { children: ReactNode; onUnauthorized(): void }) {
  const [state, dispatch] = useReducer(liveReducer, initialLiveState);
  const client = useQueryClient();
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;

  useEffect(() => {
    let epoch = "";
    let lastSeq = 0;
    let queue: LiveEvent[] = [];
    let frame = 0;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let deferredOnly = true;

    const flush = () => {
      frame = 0;
      if (queue.length === 0) return;
      const events = queue;
      queue = [];
      dispatch({ type: "events", events });
    };
    const scheduleFlush = () => {
      if (frame === 0) frame = requestAnimationFrame(flush);
    };
    // Several runs ending together refresh once.
    const scheduleRefresh = (runEnded: boolean) => {
      if (runEnded) deferredOnly = false;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        invalidate(client, deferredOnly ? [keys.dashboard, keys.approvals, keys.sessions] : RUN_END_KEYS);
        deferredOnly = true;
      }, 400);
    };

    const stop = openStream({
      since: () => lastSeq,
      onStatus: (status) => dispatch({ type: "status", status }),
      onUnauthorized: () => unauthorized.current(),
      onHello: (hello) => {
        flush();
        if (epoch && epoch !== hello.epoch) lastSeq = 0;
        epoch = hello.epoch;
        dispatch({ type: "hello", hello });
      },
      onEvent: (event) => {
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
        queue.push(event);
        scheduleFlush();
        if (event.type === "run.end") scheduleRefresh(true);
        else if (event.type === "tool.end" && bool(event.data, "deferred")) scheduleRefresh(false);
      },
    });
    return () => {
      stop();
      cancelAnimationFrame(frame);
      clearTimeout(refreshTimer);
    };
  }, [client]);

  const value = useMemo(() => ({ state, clear: () => dispatch({ type: "clear" }) }), [state]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export function useLive(): LiveContextValue {
  return useContext(LiveContext);
}
