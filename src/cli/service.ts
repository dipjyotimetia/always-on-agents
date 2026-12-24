import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, type Config } from "../core/config.js";
import { buildInfo } from "../core/build-info.js";
import { selfCommand } from "../core/self.js";
import { liveLeases } from "../ops/backup/restore.js";
import type { ServiceManager } from "./service-manager.js";
import { autoUpdateInstalled, serviceActive, serviceInstalled, serviceManager } from "./service-state.js";
import { shellOnlySettings } from "./settings.js";
import { tell } from "./terminal.js";

/**
 * `nightporter service`: the agent starts with the computer and restarts after a crash, without
 * root. systemd runs it on Linux and launchd on macOS. Nightly updates run `nightporter update`
 * outside the agent's process.
 */
const NO_MANAGER =
  "the background service needs Linux with systemd, or macOS; run `nightporter serve` under your own supervisor";

/** Why a background service cannot be set up here, or undefined when it can. */
export function serviceUnavailable(): string | undefined {
  const manager = serviceManager();
  return manager ? manager.unavailable() : NO_MANAGER;
}

function usableManager(): ServiceManager {
  const manager = serviceManager();
  if (!manager) throw new Error(NO_MANAGER);
  return manager;
}

/** The current worker's lease owner; every process has its own. */
function leaseOwner(config: Config): string | undefined {
  return liveLeases(config.dbPath)[0]?.owner;
}

/**
 * Restart and wait until a new process holds the worker lease and then stays
 * up. The lease is taken after the HTTP listener is open, and checking it works
 * whatever address the agent listens on.
 */
export async function restartAndWait(
  config: Config,
  opts: { seconds?: number; settleSeconds?: number } = {},
): Promise<boolean> {
  const before = leaseOwner(config);
  const manager = usableManager();
  if (!manager.restart()) return false;
  const starts = manager.starts();
  const deadline = Date.now() + (opts.seconds ?? 90) * 1000;
  while (Date.now() < deadline) {
    const owner = leaseOwner(config);
    if (owner && owner !== before) {
      const pid = manager.pid();
      await delay((opts.settleSeconds ?? 10) * 1000);
      return pid !== undefined && manager.pid() === pid && leaseOwner(config) === owner;
    }
    // Three crashes in a row will not turn into a start.
    if (manager.starts() - starts >= 3) return false;
    await delay(500);
  }
  return false;
}

export async function installService(
  opts: { autoUpdate?: boolean } = {},
): Promise<{ healthy: boolean; notes: string[] }> {
  const problem = serviceUnavailable();
  if (problem) throw new Error(problem);
  const config = loadConfig();
  if (!serviceActive() && liveLeases(config.dbPath).length > 0) {
    throw new Error(
      "the agent is already running outside the service (a terminal, or another supervisor). Stop it, wait 30 seconds, then run this again",
    );
  }
  const notes: string[] = [];
  const shellOnly = shellOnlySettings();
  if (shellOnly.length > 0) {
    notes.push(
      `Set in this shell only, so the service does not see them: ${shellOnly.join(", ")}. Save them with: nightporter config set NAME`,
    );
  }
  const manager = usableManager();
  const wanted = opts.autoUpdate ?? autoUpdateInstalled();
  const autoUpdate = wanted && Boolean(buildInfo());
  if (wanted && !autoUpdate)
    notes.push("Automatic updates need the standalone executable; this is a source checkout, so they stay off.");
  if (!autoUpdate && autoUpdateInstalled()) manager.removeAutoUpdate();
  notes.push(...manager.install(selfCommand(), { autoUpdate }));
  const healthy = await restartAndWait(config, { settleSeconds: 3 });
  if (!healthy) notes.push("The service did not become ready. See: nightporter service logs");
  return { healthy, notes };
}

export async function serviceInstallCommand(options: { autoUpdate?: boolean }): Promise<void> {
  const { healthy, notes } = await installService(options);
  if (healthy)
    console.log(`The agent runs in the background${autoUpdateInstalled() ? " and updates itself every night" : ""}.`);
  for (const note of notes) tell(note);
  if (!healthy) process.exitCode = 1;
}

export function serviceUninstallCommand(): void {
  if (!serviceInstalled()) {
    console.log("The background service is not installed.");
    return;
  }
  const manager = usableManager();
  const { file } = manager;
  if (!readFileSync(file, "utf8").includes("nightporter service install"))
    throw new Error(`${file} was not written by this command; remove it yourself`);
  manager.removeAutoUpdate();
  manager.uninstall();
  console.log("Removed the background service. Your settings and data are kept.");
}

export async function serviceControlCommand(action: "start" | "stop" | "restart"): Promise<void> {
  if (!serviceInstalled())
    throw new Error("the background service is not installed; run `nightporter service install`");
  if (action === "stop") {
    usableManager().stop();
    console.log("Stopped. It starts again with this computer, or with: nightporter service start");
    return;
  }
  if (action === "start" && serviceActive()) {
    console.log("Already running.");
    return;
  }
  if (!(await restartAndWait(loadConfig(), { settleSeconds: 3 })))
    throw new Error("the service did not become ready; see `nightporter service logs`");
  console.log("Running.");
}

export function serviceStatusCommand(): void {
  const installed = serviceInstalled();
  const active = serviceActive();
  console.log(
    !installed
      ? "Not installed. Run: nightporter service install"
      : active
        ? "Running"
        : "Stopped. See: nightporter service logs",
  );
  if (installed) console.log(`Automatic updates: ${autoUpdateInstalled() ? "on" : "off"}`);
  if (!active) process.exitCode = 3;
}

export function serviceLogsCommand(options: { follow?: boolean; lines: number }): void {
  const [file, ...args] = usableManager().logCommand(options);
  const result = spawnSync(file, args, { stdio: "inherit" });
  if (result.error) throw new Error(`${file}: ${result.error.message}`);
  process.exitCode = result.status ?? 0;
}
