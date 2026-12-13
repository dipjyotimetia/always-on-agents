import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";

export type CommandResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  sandboxed: boolean;
};

let bwrapAvailable: boolean | undefined;

export function hasBwrap(): boolean {
  if (bwrapAvailable === undefined) {
    const probe = spawnSync("bwrap", ["--version"], { stdio: "ignore" });
    bwrapAvailable = probe.status === 0;
  }
  return bwrapAvailable;
}

/** Variables a sandboxed command may inherit. Everything else, including API keys, is dropped. */
const ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "TZ", "TERM", "USER", "LOGNAME", "SHELL"];

export function scrubbedEnv(config: Config, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  env.PATH ??= "/usr/local/bin:/usr/bin:/bin";
  env.HOME = config.workspaceDir;
  return { ...env, ...extra };
}

/**
 * Build the bubblewrap argument list. The host filesystem is mounted read-only,
 * the workspace is the only writable path, DATA_DIR and credential folders are
 * hidden behind empty tmpfs mounts, and the network is unshared unless enabled.
 */
export function bwrapArgs(config: Config, cwd: string, env: Record<string, string>): string[] {
  const args = [
    "--die-with-parent", "--new-session",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--bind", config.workspaceDir, config.workspaceDir,
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
  ];
  if (!config.sandboxNetwork) args.push("--unshare-net");
  for (const hidden of [config.dataDir, ...config.sandboxHidePaths]) {
    if (existsSync(hidden)) args.push("--tmpfs", hidden);
  }
  args.push("--clearenv");
  for (const [key, value] of Object.entries(env)) args.push("--setenv", key, value);
  args.push("--chdir", cwd);
  return args;
}

export function resolveSandbox(config: Config): "bwrap" | "none" {
  if (config.sandbox === "none") return "none";
  if (hasBwrap()) return "bwrap";
  if (config.sandbox === "bwrap") throw new Error("SANDBOX=bwrap but bubblewrap is not installed");
  return "none";
}

/** Resolve a working directory, which must stay inside the workspace. */
export function workspaceCwd(config: Config, requested?: string): string {
  const cwd = path.resolve(config.workspaceDir, requested ?? ".");
  if (cwd !== config.workspaceDir && !cwd.startsWith(config.workspaceDir + path.sep)) {
    throw new Error("cwd must be inside the workspace");
  }
  return cwd;
}

export async function runCommand(
  config: Config,
  opts: { command: string; cwd?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<CommandResult> {
  const cwd = workspaceCwd(config, opts.cwd);
  const env = scrubbedEnv(config);
  const mode = resolveSandbox(config);
  const timeoutMs = Math.min(opts.timeoutMs ?? config.commandTimeoutMs, config.commandTimeoutMs);
  const [file, argv] = mode === "bwrap"
    ? ["bwrap", [...bwrapArgs(config, cwd, env), "/bin/sh", "-c", opts.command]] as const
    : ["/bin/sh", ["-c", opts.command]] as const;

  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(file, argv, {
      cwd,
      env: mode === "bwrap" ? {} : env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const limit = config.maxToolOutputBytes;
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    const take = (current: string, chunk: Buffer): string => {
      if (current.length >= limit) {
        truncated = true;
        return current;
      }
      const next = current + chunk.toString("utf8");
      if (next.length > limit) truncated = true;
      return next.slice(0, limit);
    };
    child.stdout.on("data", (chunk: Buffer) => { stdout = take(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = take(stderr, chunk); });
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode, signal, stdout, stderr, timedOut, truncated, sandboxed: mode === "bwrap",
      });
    });
  });
}

export function formatCommandResult(result: CommandResult): string {
  const parts = [
    `exit: ${result.exitCode ?? "none"}${result.signal ? ` (signal ${result.signal})` : ""}` +
      `${result.timedOut ? " (timed out)" : ""}${result.sandboxed ? "" : " (not sandboxed)"}`,
  ];
  if (result.stdout) parts.push(`stdout:\n${result.stdout}`);
  if (result.stderr) parts.push(`stderr:\n${result.stderr}`);
  if (result.truncated) parts.push("[output truncated]");
  return parts.join("\n");
}
