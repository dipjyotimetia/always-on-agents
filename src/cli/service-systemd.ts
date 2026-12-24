import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { must, run, serviceEnvironment, type ServiceManager } from "./service-manager.js";

/** The agent as a systemd user service. The optional timer updates it once a day in its own unit. */
const SERVICE = "nightporter.service";
const UPDATE_TIMER = "nightporter-update.timer";
const UPDATE_SERVICE = "nightporter-update.service";

/** One word of a systemd command line or Environment= value. */
export function systemdQuote(value: string, command = false): string {
  if (/[\r\n]/.test(value)) throw new Error("a path in the service file cannot contain a line break");
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${command ? escaped.replaceAll("$", "$$$$") : escaped}"`;
}

export function renderUnits(command: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  const exec = (args: string[]) => [...command, ...args].map((word) => systemdQuote(word, true)).join(" ");
  const environment = serviceEnvironment(env).map(([name, value]) => `Environment=${systemdQuote(`${name}=${value}`)}`);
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

function unitDir(): string {
  const base = process.env["XDG_CONFIG_HOME"];
  return path.join(base && path.isAbsolute(base) ? base : path.join(homedir(), ".config"), "systemd", "user");
}

const unitFile = (name: string) => path.join(unitDir(), name);
const systemctl = (...args: string[]) => run("systemctl", ["--user", ...args]);
const property = (name: string) => systemctl("show", SERVICE, "-p", name, "--value").stdout.trim();

function writeUnit(name: string, text: string): void {
  mkdirSync(unitDir(), { recursive: true });
  writeFileSync(unitFile(name), text, { mode: 0o600 });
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

/** In WSL, systemd is a choice, and off in older installations. */
function wslWithoutSystemd(): boolean {
  try {
    return (
      /microsoft/i.test(readFileSync("/proc/version", "utf8")) &&
      readFileSync("/proc/1/comm", "utf8").trim() !== "systemd"
    );
  } catch {
    return false;
  }
}

export const systemd: ServiceManager = {
  unavailable() {
    if (process.getuid?.() === 0)
      return "do not run the agent as root; run this as your own user, or follow docs/setup/linux-systemd.md for a dedicated one";
    if (wslWithoutSystemd())
      return "systemd is off in this WSL distribution; add the lines [boot] and systemd=true to /etc/wsl.conf, run `wsl --shutdown` in Windows, and open it again";
    if (!run("systemctl", ["--version"]).ok)
      return "this Linux has no systemd; run `nightporter serve` under your own supervisor";
    if (!systemctl("show-environment").ok)
      return "systemd user services are not available in this session (log in normally rather than with su or sudo)";
    return undefined;
  },
  get file() {
    return unitFile(SERVICE);
  },
  installed: () => existsSync(unitFile(SERVICE)),
  autoUpdateInstalled: () => existsSync(unitFile(UPDATE_TIMER)),
  active: () => systemctl("is-active", SERVICE).ok,
  install(command, { autoUpdate }) {
    const units = renderUnits(command);
    writeUnit(SERVICE, units[SERVICE]);
    if (autoUpdate) {
      writeUnit(UPDATE_SERVICE, units[UPDATE_SERVICE]);
      writeUnit(UPDATE_TIMER, units[UPDATE_TIMER]);
    }
    must(systemctl("daemon-reload"), "systemctl daemon-reload");
    must(systemctl("enable", SERVICE), "enabling the service");
    if (autoUpdate) must(systemctl("enable", "--now", UPDATE_TIMER), "enabling automatic updates");
    const linger = enableLinger();
    return linger ? [linger] : [];
  },
  removeAutoUpdate() {
    systemctl("disable", "--now", UPDATE_TIMER);
    for (const name of [UPDATE_TIMER, UPDATE_SERVICE]) rmSync(unitFile(name), { force: true });
  },
  uninstall() {
    must(systemctl("disable", "--now", SERVICE), "stopping the service");
    rmSync(unitFile(SERVICE), { force: true });
    systemctl("daemon-reload");
  },
  restart: () => systemctl("restart", SERVICE).ok,
  stop: () => must(systemctl("stop", SERVICE), "stopping the service"),
  pid() {
    const pid = property("MainPID");
    return pid === "" || pid === "0" ? undefined : pid;
  },
  // systemd resets the count on every manual restart.
  starts: () => Number(property("NRestarts")),
  logCommand: ({ follow, lines }) => [
    "journalctl",
    "--user",
    "-u",
    SERVICE,
    "-u",
    UPDATE_SERVICE,
    "-n",
    String(lines),
    "-o",
    "cat",
    ...(follow ? ["-f"] : ["--no-pager"]),
  ],
};
