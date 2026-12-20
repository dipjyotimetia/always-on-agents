/**
 * A queue flushed in batches. Items wait for the next animation frame, with a
 * timer as a fallback because requestAnimationFrame does not fire in a hidden
 * tab; whichever comes first flushes and cancels the other. A queue that
 * reaches maxQueued flushes at once, so memory stays bounded even if neither
 * fires. The schedulers are injected so the logic has no DOM types.
 */
export type BatchSchedulers = {
  frame(callback: () => void): () => void;
  timer(callback: () => void, ms: number): () => void;
};

export type Batcher<T> = { push(item: T): void; flush(): void; cancel(): void; size(): number };

export function createBatcher<T>(
  onFlush: (items: T[]) => void,
  schedulers: BatchSchedulers,
  opts: { fallbackMs: number; maxQueued: number },
): Batcher<T> {
  let queue: T[] = [];
  let cancels: (() => void)[] = [];
  const cancel = () => {
    for (const stop of cancels) stop();
    cancels = [];
  };
  const flush = () => {
    cancel();
    if (queue.length === 0) return;
    const items = queue;
    queue = [];
    onFlush(items);
  };
  return {
    push(item) {
      queue.push(item);
      if (queue.length >= opts.maxQueued) {
        flush();
        return;
      }
      if (cancels.length === 0) cancels = [schedulers.frame(flush), schedulers.timer(flush, opts.fallbackMs)];
    },
    flush,
    cancel() {
      cancel();
      queue = [];
    },
    size: () => queue.length,
  };
}
