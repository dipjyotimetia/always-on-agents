/** Geometry of the browser view. Pure. */

type Size = { width: number; height: number };

const clamp = (value: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, value)));

/** The page size to ask for, so a taken-over page is laid out for this screen and shown at full size. */
export function pageSize(available: Size): Size {
  return { width: clamp(available.width, 320, 1_600), height: clamp(available.height, 400, 1_200) };
}

/** Where a click on the picture falls on the page, which may be shown smaller than it is. */
export function pagePoint(click: { x: number; y: number }, box: Size & { left: number; top: number }, page: Size): { x: number; y: number } {
  const scale = (at: number, start: number, shown: number, real: number) =>
    shown <= 0 ? 0 : clamp(((at - start) / shown) * real, 0, Math.max(0, real - 1));
  return { x: scale(click.x, box.left, box.width, page.width), y: scale(click.y, box.top, box.height, page.height) };
}
