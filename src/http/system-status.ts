import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { linkStates } from "../gateway/links.js";
import { latestBackupAge } from "../ops/auto-backup.js";
import { gatherExposure } from "../ops/exposure.js";
import type { Health } from "../ops/health.js";
import type { LiveBus } from "../ops/live.js";
import { databaseSize, diskUsage, loopStatus, queueStatus, SystemMonitor } from "../ops/system.js";
import type { TailscaleClient } from "../ops/tailscale.js";
import type { SystemStatus } from "./ui/types.js";

type StatusDeps = {
  db: Db;
  config: Config;
  tailscale?: TailscaleClient | undefined;
  health?: Health | undefined;
  system?: SystemMonitor | undefined;
  live?: LiveBus | undefined;
};

/** Shared by requests when the runtime did not pass a monitor (tests, `once`). */
let fallbackMonitor: SystemMonitor | undefined;

function backupStatus(config: Config): SystemStatus["backup"] {
  const age = latestBackupAge(config);
  return { keep: config.backupKeep, latestAt: age === null ? null : new Date(Date.now() - age).toISOString() };
}

/** GET /api/system: host, process, storage, loops, queue and remote-access posture. Operator only. */
export async function systemStatus(deps: StatusDeps): Promise<SystemStatus> {
  const { db, config } = deps;
  let monitor = deps.system;
  if (!monitor) {
    fallbackMonitor ??= new SystemMonitor();
    monitor = fallbackMonitor;
  }
  return {
    at: new Date().toISOString(),
    host: monitor.host(),
    process: monitor.process(),
    storage: diskUsage(config),
    database: databaseSize(config),
    backup: backupStatus(config),
    loops: loopStatus(deps.health, db, config),
    connections: linkStates(db),
    queue: queueStatus(db, config, deps.live?.active().length ?? 0),
    exposure: await gatherExposure(config, deps.tailscale),
  };
}
