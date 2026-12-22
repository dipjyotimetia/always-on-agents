/** Geometry of the browser view. Pure. */

import { MAX_PRESS_MS, type BrowserPoint, type BrowserTab } from "../../../src/http/ui/types.js";

type Size = { width: number; height: number };

const clamp = (value: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, value)));

/** The page size to ask for, so a taken-over page is laid out for this screen and shown at full size. */
export function pageSize(available: Size): Size {
  return { width: clamp(available.width, 320, 1_600), height: clamp(available.height, 400, 1_200) };
}

/** Where a click on the picture falls on the page, which may be shown smaller than it is. */
export function pagePoint(
  click: { x: number; y: number },
  box: Size & { left: number; top: number },
  page: Size,
): { x: number; y: number } {
  const scale = (at: number, start: number, shown: number, real: number) =>
    shown <= 0 ? 0 : clamp(((at - start) / shown) * real, 0, Math.max(0, real - 1));
  return { x: scale(click.x, box.left, box.width, page.width), y: scale(click.y, box.top, box.height, page.height) };
}

const MAX_POINTS = 1_000;
const SAMPLE_MS = 20;

/** A press so far with one more point: at most one every 20 ms, except the last, where it was let go. */
export function addPoint(points: readonly BrowserPoint[], next: BrowserPoint, last = false): BrowserPoint[] {
  const before = points.at(-1);
  const at = Math.min(MAX_PRESS_MS, Math.max(before?.at ?? 0, Math.round(next.at)));
  if (!last && (points.length >= MAX_POINTS - 1 || at - (before?.at ?? -SAMPLE_MS) < SAMPLE_MS)) return [...points];
  return [...points, { ...next, at }];
}

/** A press that moved or lasted is a drag or a hold; anything less is a click. */
export function isDrag(points: readonly BrowserPoint[]): boolean {
  const [first] = points;
  const last = points.at(-1);
  if (!first || !last) return false;
  return last.at >= 600 || points.some((point) => Math.hypot(point.x - first.x, point.y - first.y) > 8);
}

/** The tab to show: the one the address names; without one, the tab already on screen (`stay`), then one that waits for the operator. */
export function pickTab(
  tabs: readonly BrowserTab[],
  param: string | null,
  stay: string | null,
): BrowserTab | undefined {
  if (param !== null) return tabs.find((tab) => tab.key === param);
  return tabs.find((tab) => tab.key === stay) ?? tabs.find((tab) => tab.handover) ?? tabs[0];
}
