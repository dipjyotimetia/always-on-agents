import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { dockerCommand, removeContainer } from "./docker.js";
import { realResolve } from "./fs.js";
import { span } from "../ops/telemetry.js";

export type CommandResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  sandboxed: boolean;
};

type BwrapProbe = { ok: true } | { ok: false; reason: string };
let probe: BwrapProbe | undefined;

/**
 * Whether bubblewrap is installed and can create the namespaces the sandbox uses.
 * Installed is not enough: inside a container with the default seccomp and
 * AppArmor profiles, bwrap exists but cannot unshare or mount /proc.
 */
export function probeBwrap(): BwrapProbe {
  if (probe) return probe;
  const result = spawnSync("bwrap", [
    "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--unshare-cgroup-try",
    "/bin/true",
  ], { stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 });
  if (result.error) probe = { ok: false, reason: "bubblewrap is not installed" };
  else if (result.status === 0) probe = { ok: true };
  else {
    probe = {
      ok: false,
      reason: `bubblewrap is installed but cannot create a sandbox here: ${result.stderr.toString("utf8").trim().slice(0, 200)}`,
    };
  }
  return probe;
}

export function hasBwrap(): boolean {
  return probeBwrap().ok;
}

/** Variables a sandboxed command may inherit. Everything else, including API keys, is dropped. */
const ENV_ALLOWLIST: readonly string[] = ["PATH", "LANG", "LC_ALL", "TZ", "TERM", "USER", "LOGNAME", "SHELL"];

/**
 * Variables that hold the runtime's own credentials. None is on the allowlist,
 * so commands, MCP servers and the Agent SDK never inherit them; the list exists
 * so tests can check that and so a future allowlist edit cannot let one through.
 */
export const RUNTIME_SECRET_ENV: readonly string[] = [
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "DISCORD_BOT_TOKEN", "AGENTMAIL_API_KEY",
  "WEBHOOK_SECRET", "APPROVAL_SECRET", "VAULT_KEY", "OP_SERVICE_ACCOUNT_TOKEN",
  "LANGFUSE_SECRET_KEY", "LANGFUSE_PUBLIC_KEY", "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
].flatMap((name) => [name, `${name}_FILE`]);

export function scrubbedEnv(config: Config, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    if (RUNTIME_SECRET_ENV.includes(key)) continue;
    const value = process.env[key];
    if (value) env[key] = value;
  }
  const { PATH = "/usr/local/bin:/usr/bin:/bin" } = env;
  return { ...env, PATH, HOME: config.workspaceDir, ...extra };
}

/** System folders a command needs to run. Home, /run, /var and /srv are not among them. */
const SYSTEM_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/nix", "/snap"];

/**
 * Build the bubblewrap argument list. Only system folders, the configured read
 * roots (read-only) and the workspace (read-write) are mounted, so the rest of
 * home, /run (systemd and docker sockets), /var and DATA_DIR do not exist inside
 * the sandbox. Credential folders are hidden even when a read root contains them,
 * and the network is unshared unless enabled.
 */
export function bwrapArgs(
  config: Config, cwd: string, env: Record<string, string> | undefined, network = config.sandboxNetwork,
): string[] {
  const args = ["--die-with-parent", "--new-session"];
  for (const dir of SYSTEM_DIRS) args.push("--ro-bind-try", dir, dir);
  args.push(
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", "/run",
    "--tmpfs", "/var",
    "--dir", "/var/tmp",
  );
  // /etc may hold the runtime's env file; hide the usual places it lives.
  for (const secret of ["/etc/always-on-agents", "/etc/shadow", "/etc/gshadow", "/etc/sudoers.d", "/etc/ssh"]) {
    hide(args, secret);
  }
  for (const root of config.readRoots) {
    if (root !== config.workspaceDir && existsSync(root)) args.push("--ro-bind", root, root);
  }
  args.push("--bind", config.workspaceDir, config.workspaceDir);
  args.push("--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try");
  if (network) {
    // /etc/resolv.conf often links into /run, which is empty here; keep DNS working.
    args.push("--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve");
  } else {
    args.push("--unshare-net");
  }
  for (const hidden of [config.dataDir, ...config.sandboxHidePaths]) {
    hide(args, hidden);
  }
  // With no env, bwrap passes on its own environment, which the caller sets when spawning.
  // That keeps secret values off the command line, which other processes can read.
  if (env) {
    args.push("--clearenv");
    for (const [key, value] of Object.entries(env)) args.push("--setenv", key, value);
  }
  args.push("--chdir", cwd);
  return args;
}

/** Cover a folder with an empty tmpfs, or a file with /dev/null. */
function hide(args: string[], target: string): void {
  if (!existsSync(target)) return;
  if (statSync(target).isDirectory()) args.push("--tmpfs", target);
  else args.push("--ro-bind", "/dev/null", target);
}

export function resolveSandbox(config: Config): "bwrap" | "docker" | "none" {
  if (config.sandbox === "docker") return "docker";
  if (config.sandbox === "none") return "none";
  const result = probeBwrap();
  if (result.ok) return "bwrap";
  if (config.sandbox === "bwrap") throw new Error(`SANDBOX=bwrap but ${result.reason}`);
  return "none";
}

/**
 * Resolve a working directory, which must stay inside the workspace. Symlinks
 * are followed first, so a link inside the workspace cannot point a command at
 * a directory outside it.
 */
export function workspaceCwd(config: Config, requested?: string): string {
  const root = realResolve(config.workspaceDir);
  const cwd = realResolve(path.resolve(config.workspaceDir, requested ?? "."));
  if (cwd !== root && !cwd.startsWith(root + path.sep)) {
    throw new Error("cwd must be inside the workspace");
  }
  // Callers work with the configured path, which is what the sandbox mounts.
  return path.join(config.workspaceDir, path.relative(root, cwd));
}

export type RunCommandOptions = {
  command: string; cwd?: string; timeoutMs?: number; signal?: AbortSignal;
  /** Extra variables, such as one brokered secret. */
  env?: Record<string, string>;
  /** Override SANDBOX_NETWORK for this command. */
  network?: boolean;
  /** Refuse to run without bubblewrap. */
  requireSandbox?: boolean;
};

/** Run a command in the workspace sandbox, as an `aoa.sandbox.command` span. */
export async function runCommand(config: Config, opts: RunCommandOptions): Promise<CommandResult> {
  return span("aoa.sandbox.command", {
    attributes: { "aoa.sandbox.mode": resolveSandboxQuietly(config), "aoa.sandbox.network": opts.network ?? config.sandboxNetwork },
  }, async (traced) => {
    traced.content("aoa.command", opts.command);
    const result = await runCommandInner(config, opts);
    traced.set({
      "process.exit.code": result.exitCode ?? undefined,
      "aoa.command.timed_out": result.timedOut,
      "aoa.command.truncated": result.truncated,
      "aoa.command.sandboxed": result.sandboxed,
    });
    if (result.exitCode !== 0) traced.fail(result.timedOut ? "command timed out" : `exit ${result.exitCode ?? result.signal ?? "none"}`, "command_failed");
    return result;
  });
}

function resolveSandboxQuietly(config: Config): string {
  try {
    return resolveSandbox(config);
  } catch {
    return "unavailable";
  }
}

async function runCommandInner(config: Config, opts: RunCommandOptions): Promise<CommandResult> {
  opts.signal?.throwIfAborted();
  const cwd = workspaceCwd(config, opts.cwd);
  const env = scrubbedEnv(config, opts.env);
  const mode = resolveSandbox(config);
  if (opts.requireSandbox && mode !== "bwrap") throw new Error("this command needs the bubblewrap sandbox");
  const timeoutMs = Math.min(opts.timeoutMs ?? config.commandTimeoutMs, config.commandTimeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid command timeout");
  if (mode === "docker" && (opts.env || opts.network || config.sandboxNetwork)) {
    throw new Error("Docker commands cannot use extra environment variables or networking");
  }
  const docker = mode === "docker" ? dockerCommand(config, cwd, opts.command, timeoutMs) : undefined;
  const viaSpawn = Boolean(opts.env && Object.keys(opts.env).length > 0);
  const [file, argv] = docker ? ["docker", docker.argv] as const : mode === "bwrap"
    ? ["bwrap", [...bwrapArgs(config, cwd, viaSpawn ? undefined : env, opts.network ?? config.sandboxNetwork), "/bin/sh", "-c", opts.command]] as const
    : ["/bin/sh", ["-c", opts.command]] as const;

  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(file, argv, {
      cwd: docker?.cwd ?? cwd,
      env: docker?.env ?? (mode === "bwrap" && !viaSpawn ? {} : env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const limit = config.maxToolOutputBytes;
    let truncated = false;
    let timedOut = false;
    // Bound bytes per stream, including when UTF-8 spans multiple chunks.
    const capture = (stream: typeof child.stdout) => {
      const chunks: Buffer[] = [];
      let remaining = limit;
      stream.on("data", (chunk: Buffer) => {
        if (chunk.length > remaining) truncated = true;
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        remaining = Math.max(0, remaining - chunk.length);
      });
      return () => Buffer.concat(chunks).toString("utf8");
    };
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let cancelled = false;
    const kill = () => {
      cancelled = true;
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
      const result = { exitCode, signal, stdout: stdout(), stderr: stderr(), timedOut, truncated, sandboxed: mode !== "none" };
      if (docker && (cancelled || signal || exitCode === 125)) {
        void removeContainer(docker.name).then(() => resolve(result), reject);
      } else resolve(result);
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

/** Exercise the command path before serving traffic or accepting a batch. */
export async function checkDocker(config: Config, signal?: AbortSignal): Promise<void> {
  if (config.sandbox !== "docker") return;
  const result = await runCommand(config, {
    command: 'test "$(id -u)" != 0 && test -w /workspace && test ! -S /var/run/docker.sock && echo ready',
    timeoutMs: 10000, ...(signal ? { signal } : {}),
  });
  if (result.exitCode !== 0 || result.stdout.trim() !== "ready" || result.timedOut) {
    throw new Error(`SANDBOX=docker probe failed. Check the local image, daemon and workspace permissions. ${result.stderr.slice(0, 300)}`);
  }
}
