/**
 * A small async read-write lock. Shared holders run together; an exclusive
 * holder runs alone. Waiting exclusive holders block new shared ones so they
 * are not starved.
 */
export class RwLock {
  private shared = 0;
  private exclusive = false;
  private readonly queue: Array<{ mode: "shared" | "exclusive"; resolve: () => void }> = [];

  async run<T>(mode: "shared" | "exclusive", work: () => Promise<T> | T): Promise<T> {
    await this.acquire(mode);
    try {
      return await work();
    } finally {
      this.release(mode);
    }
  }

  private acquire(mode: "shared" | "exclusive"): Promise<void> {
    if (this.canGrant(mode) && this.queue.length === 0) {
      this.grant(mode);
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push({ mode, resolve }));
  }

  private canGrant(mode: "shared" | "exclusive"): boolean {
    return mode === "shared" ? !this.exclusive : !this.exclusive && this.shared === 0;
  }

  private grant(mode: "shared" | "exclusive"): void {
    if (mode === "shared") this.shared += 1;
    else this.exclusive = true;
  }

  private release(mode: "shared" | "exclusive"): void {
    if (mode === "shared") this.shared -= 1;
    else this.exclusive = false;
    for (let next = this.queue[0]; next && this.canGrant(next.mode); next = this.queue[0]) {
      this.queue.shift();
      this.grant(next.mode);
      next.resolve();
      if (next.mode === "exclusive") break;
    }
  }
}
