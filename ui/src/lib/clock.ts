import { useSyncExternalStore } from "react";

/** One timer for every relative time on the page. It rests while the page is hidden. */
const TICK_MS = 15_000;
const listeners = new Set<() => void>();
let ticks = 0;
let timer: ReturnType<typeof setInterval> | undefined;

function tick(): void {
  if (document.hidden) return;
  ticks += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    timer = setInterval(tick, TICK_MS);
    document.addEventListener("visibilitychange", tick);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
  };
}

const readTicks = () => ticks;

/** Render again every quarter of a minute, for text that depends on the current time. */
export function useTick(): void {
  useSyncExternalStore(subscribe, readTicks);
}
