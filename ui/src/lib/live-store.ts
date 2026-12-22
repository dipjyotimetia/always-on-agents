import { initialLiveState, liveReducer, type LiveAction, type LiveState } from "./live-reducer.js";

/**
 * Holds the live feed outside React. A busy run changes it on every frame, so
 * a component subscribes to the part it shows (useLiveState) instead of the
 * whole app rendering for each change.
 */
export type LiveStore = {
  get(): LiveState;
  dispatch(action: LiveAction): void;
  subscribe(listener: () => void): () => void;
};

export function createLiveStore(): LiveStore {
  let state = initialLiveState;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    dispatch: (action) => {
      const next = liveReducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
