import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ChangeTopic, LiveEvent } from "../../../src/http/ui/types.js";
import { createBatcher } from "./batch.js";
import type { LiveState } from "./live-reducer.js";
import { createLiveStore, type LiveStore } from "./live-store.js";
import { invalidate } from "./queries.js";
import { RUN_END_KEYS, topicKeys } from "./query-keys.js";
import { StreamStatusContext } from "./stream-status.js";
import { openStream } from "./stream.js";

const LiveContext = createContext<LiveStore | null>(null);

/** At most this often on screen: faster than anyone reads, and a busy run leaves time for clicks. */
const SHOW_EVERY_MS = 120;
/** Flush at least this often when animation frames do not fire (a hidden tab). */
const FLUSH_FALLBACK_MS = 250;
/** Flush at once past this many queued events, so the queue stays bounded. */
const MAX_QUEUED = 1_000;

/**
 * Connects the live feed to its store. Events are queued and applied a
 * few times a second (by a timer when frames stop, as in a hidden tab), so a
 * busy run does not render per token, and only what shows the feed renders.
 */
export function LiveProvider({ children, onUnauthorized }: { children: ReactNode; onUnauthorized(): void }) {
  const [store] = useState(createLiveStore);
  const client = useQueryClient();
  const unauthorized = useEffectEvent(onUnauthorized);

  useEffect(() => {
    const { dispatch } = store;
    let epoch = "";
    let lastSeq = 0;
    let shownAt = 0;
    const batch = createBatcher<LiveEvent>(
      (events) => dispatch({ type: "events", events }),
      {
        frame: (callback) => {
          let frame = 0;
          const wait = setTimeout(
            () => {
              frame = requestAnimationFrame(() => {
                shownAt = performance.now();
                callback();
              });
            },
            Math.max(0, shownAt + SHOW_EVERY_MS - performance.now()),
          );
          return () => {
            clearTimeout(wait);
            cancelAnimationFrame(frame);
          };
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
      since: () => ({ since: lastSeq, epoch }),
      onStatus: (status) => dispatch({ type: "status", status }),
      onUnauthorized: () => unauthorized(),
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
  }, [client, store]);

  const status = useSyncExternalStore(store.subscribe, () => store.get().status);
  return (
    <LiveContext.Provider value={store}>
      <StreamStatusContext.Provider value={status}>{children}</StreamStatusContext.Provider>
    </LiveContext.Provider>
  );
}

function useStore(): LiveStore {
  const store = useContext(LiveContext);
  if (!store) throw new Error("The live feed is used outside LiveProvider");
  return store;
}

/**
 * One part of the live state. The component renders only when that part changes,
 * so `select` must return a value or an object the state already holds, not a new one.
 */
export function useLiveState<T>(select: (state: LiveState) => T): T {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, () => select(store.get()));
}

export const selectFeed = (state: LiveState) => state.feed;
export const selectActive = (state: LiveState) => state.active;
export const selectRunning = (state: LiveState) => state.active.size;

/** Whether a run works on this conversation now, as far as the page can know. */
export function useWorking(sessionKey: string | null): boolean {
  return useLiveState((state) => {
    if (state.status === "offline") return false;
    for (const run of state.active.values()) if (run.sessionKey === sessionKey) return true;
    return false;
  });
}

export function useClearFeed(): () => void {
  const store = useStore();
  return useCallback(() => store.dispatch({ type: "clear" }), [store]);
}
