import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, type Config } from "../core/config.js";
import { buildInfo } from "../core/build-info.js";
import { selfCommand } from "../core/self.js";
import { liveLeases } from "../ops/backup/restore.js";
import {
  SERVICE,
  UPDATE_TIMER,
  autoUpdateInstalled,
  run,
  serviceActive,
  serviceInstalled,
  systemctl,
  unitDir,
  type Run,
} from "./service-state.js";
import { shellOnlySettings } from "./settings.js";

/**
 * `nightporter service`: a systemd user service, so the agent starts at boot and
 * restarts after a crash without root. The optional timer runs `nightporter
 * update` once a day in its own unit, outside the agent's process.
 */
const UPDATE_SERVICE = "nightporter-update.service";
/** One word of a systemd command line or Environment= value. */
export function systemdQuote(value: string, command = false): string {
  if (/[\r\n]/.test(value)) throw new Error("a path in the service file cannot contain a line break");
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${command ? escaped.replaceAll("$", "$$$$") : escaped}"`;
}

/**
 * Variables that decide where settings and state live, and the certificates that Bun reads before
 * this program starts; everything else is in the settings file.
 */
function unitEnvironment(env: NodeJS.ProcessEnv): string[] {
  return [
    "PATH",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "NIGHTPORTER_ENV_FILE",
    "NODE_EXTRA_CA_CERTS",
    "NODE_USE_SYSTEM_CA",
  ].flatMap((name) => {
    const raw = env[name];
    // systemd starts the unit in another folder than the one this command runs in.
    const value = name === "NIGHTPORTER_ENV_FILE" && raw && raw !== "none" ? path.resolve(raw) : raw;
    return value ? [`Environment=${systemdQuote(`${name}=${value}`)}`] : [];
  });
}

export function renderUnits(command: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  const exec = (args: string[]) => [...command, ...args].map((word) => systemdQuote(word, true)).join(" ");
  const environment = unitEnvironment(env);
  return {
    [SERVICE]: [
      "# Written by `nightporter service install`; rerun it to refresh this file.",
      "[Unit]",
      "Description=nightporter personal agent",
      "After=network-online.target",
      "StartLimitIntervalSec=0",
      "",
      "[Service]",
      "Type=simple",
      `ExecStart=${exec(["serve"])}`,
      ...environment,
      "Restart=always",
      "RestartSec=5",
      "TimeoutStopSec=45",
      "KillMode=mixed",
      "UMask=0077",
      "NoNewPrivileges=yes",
      "MemoryMax=4G",
      "TasksMax=512",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
    [UPDATE_SERVICE]: [
      "# Written by `nightporter service install --auto-update`.",
      "[Unit]",
      "Description=Update nightporter",
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${exec(["update", "--scheduled"])}`,
      ...environment,
      "TimeoutStartSec=1h",
      "UMask=0077",
      "",
    ].join("\n"),
    [UPDATE_TIMER]: [
      "[Unit]",
      "Description=Check for nightporter updates every day",
      "",
      "[Timer]",
      "OnCalendar=*-*-* 04:00:00",
      "RandomizedDelaySec=1h",
      "Persistent=true",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n"),
  };
}

function must(result: Run, what: string): void {
  if (!result.ok) throw new Error(`${what} failed: ${result.stderr.trim() || "unknown error"}`);
}

/** Why a background service cannot be set up here, or undefined when it can. */
export function serviceUnavailable(): string | undefined {
  if (process.platform !== "linux")
    return "the background service needs Linux with systemd; run `nightporter serve` under your own supervisor";
  if (process.getuid?.() === 0)
    return "do not run the agent as root; run this as your own user, or follow docs/setup/linux-systemd.md for a dedicated one";
  if (!systemctl("show-environment").ok)
    return "systemd user services are not available in this session (log in normally rather than with su or sudo)";
  return undefined;
}

function mainPid(): string {
  return systemctl("show", SERVICE, "-p", "MainPID", "--value").stdout.trim();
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
  if (!systemctl("restart", SERVICE).ok) return false;
  const deadline = Date.now() + (opts.seconds ?? 90) * 1000;
  while (Date.now() < deadline) {
    const owner = leaseOwner(config);
    if (owner && owner !== before) {
      const pid = mainPid();
      await delay((opts.settleSeconds ?? 10) * 1000);
      return pid !== "0" && pid !== "" && mainPid() === pid && leaseOwner(config) === owner;
    }
    // Three crashes in a row will not turn into a start; systemd resets the count on every manual restart.
    if (Number(systemctl("show", SERVICE, "-p", "NRestarts", "--value").stdout.trim()) >= 3) return false;
    await delay(500);
  }
  return false;
}

function writeUnit(name: string, text: string): void {
  mkdirSync(unitDir(), { recursive: true });
  writeFileSync(path.join(unitDir(), name), text, { mode: 0o600 });
}

/** Without lingering, systemd stops user services at logout and does not start them at boot. */
function enableLinger(): string | undefined {
  const { username } = userInfo();
  const lingers = () => run("loginctl", ["show-user", username, "-p", "Linger", "--value"]).stdout.trim() === "yes";
  if (lingers()) return undefined;
  run("loginctl", ["enable-linger", username]);
  return lingers()
    ? undefined
    : `The agent stops when you log out. To keep it running and start it at boot, run: sudo loginctl enable-linger ${username}`;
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
  const units = renderUnits(selfCommand());
  writeUnit(SERVICE, units[SERVICE]);
  const autoUpdate = opts.autoUpdate ?? autoUpdateInstalled();
  if (autoUpdate && !buildInfo()) {
    notes.push("Automatic updates need the standalone executable; this is a source checkout, so they stay off.");
  } else if (autoUpdate) {
    writeUnit(UPDATE_SERVICE, units[UPDATE_SERVICE]);
    writeUnit(UPDATE_TIMER, units[UPDATE_TIMER]);
  } else if (autoUpdateInstalled()) {
    removeAutoUpdate();
  }
  must(systemctl("daemon-reload"), "systemctl daemon-reload");
  must(systemctl("enable", SERVICE), "enabling the service");
  if (autoUpdateInstalled()) must(systemctl("enable", "--now", UPDATE_TIMER), "enabling automatic updates");
  const linger = enableLinger();
  if (linger) notes.push(linger);
  const healthy = await restartAndWait(config, { settleSeconds: 3 });
  if (!healthy) notes.push("The service did not become ready. See: nightporter service logs");
  return { healthy, notes };
}

function removeAutoUpdate(): void {
  systemctl("disable", "--now", UPDATE_TIMER);
  for (const name of [UPDATE_TIMER, UPDATE_SERVICE]) rmSync(path.join(unitDir(), name), { force: true });
}

export async function serviceInstallCommand(options: { autoUpdate?: boolean }): Promise<void> {
  const { healthy, notes } = await installService(options);
  if (healthy)
    console.log(`The agent runs in the background${autoUpdateInstalled() ? " and updates itself every night" : ""}.`);
  for (const note of notes) console.error(note);
  if (!healthy) process.exitCode = 1;
}

export function serviceUninstallCommand(): void {
  if (!serviceInstalled()) {
    console.log("The background service is not installed.");
    return;
  }
  const file = path.join(unitDir(), SERVICE);
  if (!readFileSync(file, "utf8").includes("nightporter service install"))
    throw new Error(`${file} was not written by this command; remove it yourself`);
  removeAutoUpdate();
  must(systemctl("disable", "--now", SERVICE), "stopping the service");
  rmSync(file, { force: true });
  systemctl("daemon-reload");
  console.log("Removed the background service. Your settings and data are kept.");
}

export async function serviceControlCommand(action: "start" | "stop" | "restart"): Promise<void> {
  if (!serviceInstalled())
    throw new Error("the background service is not installed; run `nightporter service install`");
  if (action === "stop") {
    must(systemctl("stop", SERVICE), "stopping the service");
    console.log("Stopped. It starts again at the next boot, or with: nightporter service start");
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
  const args = [
    "--user",
    "-u",
    SERVICE,
    "-u",
    UPDATE_SERVICE,
    "-n",
    String(options.lines),
    "-o",
    "cat",
    ...(options.follow ? ["-f"] : ["--no-pager"]),
  ];
  const result = spawnSync("journalctl", args, { stdio: "inherit" });
  if (result.error) throw new Error(`journalctl: ${result.error.message}`);
  process.exitCode = result.status ?? 0;
}
