import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { serviceLogFile } from "../ops/service-log.js";
import { must, run, serviceEnvironment, type ServiceManager } from "./service-manager.js";

/** The agent as a launchd agent of the logged-in macOS user. The optional second one updates it at night. */
const LABEL = "io.github.dipjyotimetia.nightporter";
const UPDATE_LABEL = `${LABEL}.update`;

type Plist = string | number | boolean | readonly string[] | { readonly [key: string]: Plist };

function xml(text: string): string {
  // Control characters are not allowed in XML, not even escaped.
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(text)) throw new Error("a path in the service file cannot contain a line break");
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function plistValue(value: Plist): string {
  if (typeof value === "string") return `<string>${xml(value)}</string>`;
  if (typeof value === "number") return `<integer>${value}</integer>`;
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (isList(value)) return `<array>\n${value.map(plistValue).join("\n")}\n</array>`;
  const entries = Object.entries(value).map(([key, item]) => `<key>${xml(key)}</key>\n${plistValue(item)}`);
  return `<dict>\n${entries.join("\n")}\n</dict>`;
}

function isList(value: Plist): value is readonly string[] {
  return Array.isArray(value);
}

function plist(value: Plist): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    "<!-- Written by `nightporter service install`; rerun it to refresh this file. -->",
    '<plist version="1.0">',
    plistValue(value),
    "</plist>",
    "",
  ].join("\n");
}

export function renderAgents(command: readonly string[], env: NodeJS.ProcessEnv = process.env, minute = 0) {
  const common = {
    EnvironmentVariables: Object.fromEntries(serviceEnvironment(env)),
    StandardOutPath: serviceLogFile(),
    StandardErrorPath: serviceLogFile(),
    Umask: 0o077,
  };
  return {
    service: plist({
      Label: LABEL,
      ProgramArguments: [...command, "serve"],
      ...common,
      RunAtLoad: true,
      KeepAlive: true,
      ThrottleInterval: 5,
      ExitTimeOut: 45,
    }),
    update: plist({
      Label: UPDATE_LABEL,
      ProgramArguments: [...command, "update", "--scheduled"],
      ...common,
      // A Mac that slept through it does it on waking.
      StartCalendarInterval: { Hour: 4, Minute: minute },
    }),
  };
}

const agentFile = (label: string) => path.join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
const domain = () => `gui/${process.getuid?.() ?? ""}`;
const target = (label: string) => `${domain()}/${label}`;
const launchctl = (...args: string[]) => run("launchctl", args);
const loaded = (label: string) => launchctl("print", target(label)).ok;

/** A number that `launchctl print` reports about the service. */
function printed(name: "pid" | "runs"): string | undefined {
  return new RegExp(`^\\t${name} = (\\d+)$`, "m").exec(launchctl("print", target(LABEL)).stdout)?.[1];
}

/** Take a job out of launchd, which stops it, and wait until it is gone. */
function unload(label: string): void {
  if (!loaded(label)) return;
  const result = launchctl("bootout", target(label));
  // It answers "in progress" while the process is still finishing.
  for (let waited = 0; waited < 60_000; waited += 250) {
    if (!loaded(label)) return;
    Bun.sleepSync(250);
  }
  throw new Error(`stopping ${label} failed: ${result.stderr.trim() || "it is still loaded"}`);
}

function load(label: string) {
  // Someone may have turned it off earlier; launchd remembers that and would refuse.
  launchctl("enable", target(label));
  return launchctl("bootstrap", domain(), agentFile(label));
}

function writeAgent(label: string, text: string): void {
  mkdirSync(path.dirname(agentFile(label)), { recursive: true });
  writeFileSync(agentFile(label), text, { mode: 0o600 });
}

export const launchd: ServiceManager = {
  unavailable() {
    if (process.getuid?.() === 0) return "do not run the agent as root; run this as your own user, without sudo";
    if (!launchctl("print", domain()).ok)
      return "macOS runs background programs only for a user who is logged in on its screen; log in there first";
    return undefined;
  },
  get file() {
    return agentFile(LABEL);
  },
  installed: () => existsSync(agentFile(LABEL)),
  autoUpdateInstalled: () => existsSync(agentFile(UPDATE_LABEL)),
  active: () => printed("pid") !== undefined,
  install(command, { autoUpdate }) {
    mkdirSync(path.dirname(serviceLogFile()), { recursive: true, mode: 0o700 });
    // Not everyone at the same minute.
    const agents = renderAgents(command, process.env, Math.floor(Math.random() * 60));
    unload(LABEL);
    writeAgent(LABEL, agents.service);
    if (autoUpdate) {
      unload(UPDATE_LABEL);
      writeAgent(UPDATE_LABEL, agents.update);
      must(load(UPDATE_LABEL), "enabling automatic updates");
    }
    return [
      "The agent starts when you log in to this Mac. It pauses while the Mac sleeps and stops when you log out; " +
        "to keep a Mac on power awake: sudo pmset -c sleep 0",
    ];
  },
  removeAutoUpdate() {
    unload(UPDATE_LABEL);
    rmSync(agentFile(UPDATE_LABEL), { force: true });
  },
  uninstall() {
    unload(LABEL);
    rmSync(agentFile(LABEL), { force: true });
  },
  restart() {
    if (!loaded(LABEL)) return load(LABEL).ok;
    // KeepAlive starts it again. `kickstart -k` would do it in one step, but gives no time to finish.
    if (printed("pid") !== undefined) return launchctl("kill", "SIGTERM", target(LABEL)).ok;
    return launchctl("kickstart", target(LABEL)).ok;
  },
  stop: () => unload(LABEL),
  pid: () => printed("pid"),
  starts: () => Number(printed("runs") ?? 0),
  logCommand: ({ follow, lines }) => ["tail", "-n", String(lines), ...(follow ? ["-F"] : []), serviceLogFile()],
};
