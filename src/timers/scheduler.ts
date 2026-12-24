import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { isStopped } from "../core/stop.js";
import { fireDueTimers, refreshCronTimes } from "./store.js";
import type { Health } from "../ops/health.js";

export async function runScheduler(opts: {
  db: Db;
  config: Config;
  once?: boolean;
  signal?: AbortSignal;
  onFire?: (count: number) => void;
  health?: Health;
}): Promise<number> {
  let total = 0;

  const tick = () => {
    opts.health?.beat("scheduler");
    if (isStopped(opts.config)) return 0;
    const n = fireDueTimers(opts.db);
    if (n > 0) opts.onFire?.(n);
    return n;
  };

  refreshCronTimes(opts.db);
  if (opts.once) {
    return tick();
  }

  while (!opts.signal?.aborted) {
    total += tick();
    await delay(opts.config.schedulerIntervalMs, undefined, { signal: opts.signal }).catch((error: unknown) => {
      if (!opts.signal?.aborted) throw error;
    });
  }
  return total;
}
