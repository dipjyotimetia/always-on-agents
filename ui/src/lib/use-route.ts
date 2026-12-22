import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { formatRoute, parseHash, type Route } from "./route.js";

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
