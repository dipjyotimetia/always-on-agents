/**
 * Reconnect delay that doubles from min to max. The caller resets it as soon
 * as a connection succeeds, not only when one ends cleanly, so a stream that
 * connects and later drops starts again from the minimum.
 */
export type Backoff = { next(): number; reset(): void };

export function createBackoff(minMs: number, maxMs: number): Backoff {
  let delay = minMs;
  return {
    next() {
      const current = delay;
      delay = Math.min(delay * 2, maxMs);
      return current;
    },
    reset() {
      delay = minMs;
    },
  };
}
