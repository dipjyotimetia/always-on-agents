/**
 * The agent's clock as this page knows it. Every time shown was written there, and a phone or a small
 * computer can be minutes off: something that just happened would read "in 3m". Pure.
 */

/** The Date header has whole seconds, and the answer took a moment to get here. */
const TOLERATED_MS = 5_000;
let aheadMs = 0;

/** Takes the Date header of an answer, or null when a proxy dropped it. */
export function noteServerTime(header: string | null, now: number = Date.now()): void {
  const at = Date.parse(header ?? "");
  if (Number.isNaN(at)) return;
  const difference = at - now;
  aheadMs = Math.abs(difference) > TOLERATED_MS ? difference : 0;
}

export const serverNow = (): number => Date.now() + aheadMs;
