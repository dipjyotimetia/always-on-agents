import { createContext, useContext } from "react";
import type { LiveStatus } from "./live-reducer.js";

/** The live feed's connection state, provided by LiveProvider. */
export const StreamStatusContext = createContext<LiveStatus>("connecting");

export function useStreamStatus(): LiveStatus {
  return useContext(StreamStatusContext);
}

/**
 * While the live feed is connected, "changed" frames drive refetches and a
 * query polls only as a slow safety net. Without the feed it polls at `ms`.
 */
export const SAFETY_POLL_MS = 60_000;

export function usePollInterval(ms: number): number {
  return useStreamStatus() === "live" ? Math.max(ms, SAFETY_POLL_MS) : ms;
}
