import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { formatRoute, parseHash, withQuery, type Route } from "./route.js";
import { useDebounced } from "./use-debounced.js";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

const readHash = () => window.location.hash;

/** The current hash route; navigate() pushes a history entry so Back works. */
export function useRoute(): [Route, (route: Route) => void] {
  const hash = useSyncExternalStore(subscribe, readHash);
  const route = useMemo(() => parseHash(hash), [hash]);
  const navigate = useCallback((next: Route) => {
    window.location.hash = formatRoute(next);
  }, []);
  return [route, navigate];
}

/** Changes one part of the query in place: Back leaves the view, and does not undo each filter. */
function setQuery(view: Route["view"], key: string, value: string): void {
  const now = parseHash(readHash());
  // The operator may have gone elsewhere since.
  if (now.view !== view || (now.query?.[key] ?? "") === value) return;
  window.history.replaceState(null, "", formatRoute(withQuery(now, key, value)));
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

/** A tab or filter with a few choices, kept in the address. The one it starts on leaves no trace there. */
export function useChoice<T extends string>(
  route: Route,
  key: string,
  choices: readonly [T, ...T[]],
  start: T = choices[0],
): [T, (next: T) => void] {
  const value = choices.find((choice) => choice === route.query?.[key]) ?? start;
  return [value, (next) => setQuery(route.view, key, next === start ? "" : next)];
}

/** A filter with any value, such as a conversation, kept in the address. Empty is no filter. */
export function useFilter(route: Route, key: string): [string, (next: string) => void] {
  return [route.query?.[key] ?? "", (next) => setQuery(route.view, key, next)];
}

/**
 * A search box: what is typed, what it settled on, and the setter. The address follows, also when an entry of the list
 * is opened, which leaves the search out. A search that comes with a new address, such as a bookmark's, replaces it.
 */
export function useSearch(route: Route): { typed: string; settled: string; search(text: string): void } {
  const asked = route.query?.["q"] ?? "";
  const [typed, search] = useState(asked);
  const settled = useDebounced(typed.trim());
  const [seen, setSeen] = useState(asked);
  if (asked !== seen) {
    setSeen(asked);
    // What this hook wrote itself is what the box settled on; more may be typed by now.
    if (asked && asked !== settled) search(asked);
  }
  const done = typed.trim() === settled;
  useEffect(() => {
    if (done) setQuery(route.view, "q", settled);
  }, [route, settled, done]);
  return { typed, settled, search };
}

/**
 * For a list whose detail replaces it on a narrow screen: the detail opens at
 * its top, and closing it returns to where the list was.
 */
export function useListScroll(detailOpen: boolean): void {
  const listAt = useRef(0);
  const wasOpen = useRef(detailOpen);
  useLayoutEffect(() => {
    if (detailOpen) return;
    const remember = () => {
      listAt.current = window.scrollY;
    };
    window.addEventListener("scroll", remember, { passive: true });
    return () => window.removeEventListener("scroll", remember);
  }, [detailOpen]);
  useLayoutEffect(() => {
    if (wasOpen.current === detailOpen) return;
    wasOpen.current = detailOpen;
    // Beside each other on a wide screen, neither moves.
    if (!window.matchMedia("(max-width: 1000px)").matches) return;
    window.scrollTo(0, detailOpen ? 0 : listAt.current);
  }, [detailOpen]);
}
