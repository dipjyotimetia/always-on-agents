import { spawnSync } from "node:child_process";
import path from "node:path";

/** What `nightporter service` needs from the system's own service manager: systemd or launchd. */
export interface ServiceManager {
  /** Why it cannot be used here, or undefined when it can. */
  unavailable(): string | undefined;
  /** The file that defines the service; it is there exactly while the service is installed. */
  readonly file: string;
  installed(): boolean;
  autoUpdateInstalled(): boolean;
  active(): boolean;
  /** Write and register the service without waiting for it. Returns what the operator should know. */
  install(command: readonly string[], options: { autoUpdate: boolean }): string[];
  removeAutoUpdate(): void;
  uninstall(): void;
  /** Start the service, or stop and start it. False when the service manager refuses. */
  restart(): boolean;
  stop(): void;
  /** Process id of the running service, or undefined. */
  pid(): string | undefined;
  /** How often it was started, to notice one that keeps crashing. */
  starts(): number;
  logCommand(options: { follow?: boolean; lines: number }): [string, ...string[]];
}

type Run = { ok: boolean; stdout: string; stderr: string };

export function run(file: string, args: string[]): Run {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 120_000 });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.error?.message ?? result.stderr ?? "" };
}

export function must(result: Run, what: string): void {
  if (!result.ok) throw new Error(`${what} failed: ${result.stderr.trim() || "unknown error"}`);
}

/**
 * Variables that decide where settings and state live, and the certificates that Bun reads before
 * this program starts; everything else is in the settings file.
 */
export function serviceEnvironment(env: NodeJS.ProcessEnv): [string, string][] {
  return ["PATH", "NIGHTPORTER_HOME", "NIGHTPORTER_ENV_FILE", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"].flatMap(
    (name): [string, string][] => {
      const raw = env[name];
      // The service starts in another folder than the one this command runs in.
      const value = name === "NIGHTPORTER_ENV_FILE" && raw && raw !== "none" ? path.resolve(raw) : raw;
      return value ? [[name, value]] : [];
    },
  );
}
