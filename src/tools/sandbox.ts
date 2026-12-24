import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { openCommandNetwork, type CommandNetwork } from "./command-network.js";
import { executeRemote } from "./executor-client.js";
import { runProcess } from "./process.js";
import { networkEnv } from "../core/proxy.js";
import { realResolve, within } from "../util/paths.js";
import { span } from "../ops/telemetry/spans.js";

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
  const result = spawnSync(
    "bwrap",
    [
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-net",
      "--unshare-cgroup-try",
      "/bin/true",
    ],
    { stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 },
  );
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

/** Variables a sandboxed command may inherit. Everything else, including API keys, is dropped. */
const ENV_ALLOWLIST: readonly string[] = ["PATH", "LANG", "LC_ALL", "TZ", "TERM", "USER", "LOGNAME", "SHELL"];

/**
 * Variables that hold the runtime's own credentials. None is on the allowlist,
 * so commands, MCP servers and the Agent SDK never inherit them; the list exists
 * so tests can check that and so a future allowlist edit cannot let one through.
 */
export const RUNTIME_SECRET_ENV: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "DISCORD_BOT_TOKEN",
  "AGENTMAIL_API_KEY",
  "BRAVE_SEARCH_API_KEY",
  "EMBEDDINGS_API_KEY",
  "WEBHOOK_SECRET",
  "APPROVAL_SECRET",
  "VAULT_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_PUBLIC_KEY",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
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
  config: Config,
  cwd: string,
  env: Record<string, string> | undefined,
  network = config.sandboxNetwork,
): string[] {
  const args = ["--die-with-parent", "--new-session"];
  for (const dir of SYSTEM_DIRS) args.push("--ro-bind-try", dir, dir);
  args.push(
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--tmpfs",
    "/var",
    "--dir",
    "/var/tmp",
  );
  // /etc may hold the runtime's env file; hide the usual places it lives.
  for (const secret of ["/etc/nightporter", "/etc/shadow", "/etc/gshadow", "/etc/sudoers.d", "/etc/ssh"]) {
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
  const roots = config.readRoots.map((root) => ({ root, real: realResolve(root) }));
  for (const hidden of [config.dataDir, ...config.sandboxHidePaths]) {
    hide(args, hidden);
    // A root that is reached through a link shows the same place under another name.
    const target = realResolve(hidden);
    for (const { root, real } of roots) {
      const shown = path.join(root, path.relative(real, target));
      if (shown !== hidden && within(target, real)) hide(args, shown);
    }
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
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Extra variables, such as one brokered secret. */
  env?: Record<string, string>;
  /** Override SANDBOX_NETWORK for this command. SANDBOX_ALLOWED_HOSTS still holds. */
  network?: boolean;
  /** Refuse to run without bubblewrap. */
  requireSandbox?: boolean;
};

/** What a sandboxed command can reach: nothing, the hosts in SANDBOX_ALLOWED_HOSTS, or everything. */
function commandNetwork(config: Config, requested?: boolean): "none" | "hosts" | "open" {
  if (requested === false) return "none";
  if (config.sandboxAllowedHosts.length > 0) return "hosts";
  return (requested ?? config.sandboxNetwork) ? "open" : "none";
}

/** Why SANDBOX_ALLOWED_HOSTS cannot be applied, so that no command runs with more or less network than was set. */
export function allowedHostsProblem(config: Config, sandbox: string): string | undefined {
  if (config.sandboxAllowedHosts.length === 0 || sandbox !== "bwrap") return undefined;
  if (Bun.which("socat", { PATH: scrubbedEnv(config)["PATH"] ?? "" })) return undefined;
  return "SANDBOX_ALLOWED_HOSTS needs socat as well as bubblewrap, and socat is not installed";
}

/** Run a command in the workspace sandbox, as a `nightporter.sandbox.command` span. */
export async function runCommand(config: Config, opts: RunCommandOptions): Promise<CommandResult> {
  return span(
    "nightporter.sandbox.command",
    {
      attributes: {
        "nightporter.sandbox.mode": resolveSandboxQuietly(config),
        "nightporter.sandbox.network": commandNetwork(config, opts.network) !== "none",
      },
    },
    async (traced) => {
      traced.content("nightporter.command", opts.command);
      const result = await runCommandInner(config, opts);
      traced.set({
        "process.exit.code": result.exitCode ?? undefined,
        "nightporter.command.timed_out": result.timedOut,
        "nightporter.command.truncated": result.truncated,
        "nightporter.command.sandboxed": result.sandboxed,
      });
      if (result.exitCode !== 0)
        traced.fail(
          result.timedOut ? "command timed out" : `exit ${result.exitCode ?? result.signal ?? "none"}`,
          "command_failed",
        );
      return result;
    },
  );
}

/**
 * Whether command output should count as untrusted: the operator turned on
 * SANDBOX_NETWORK or allowed some hosts, so a command allowed without approval can fetch attacker text.
 * The Docker executor is always offline. Without a sandbox every command already
 * waits for approval, where the operator sees what it fetches, so it is left as is.
 */
export function commandsReachNetwork(config: Config): boolean {
  return commandNetwork(config) !== "none" && resolveSandboxQuietly(config) !== "docker";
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
  // Starting a program in a missing folder fails as if the program were missing.
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`cwd is not a folder in the workspace: ${opts.cwd ?? "."}`);
  const mode = resolveSandbox(config);
  // A command that can use the network needs the same proxy the runtime does.
  const network = commandNetwork(config, opts.network);
  const online = mode === "none" || (mode === "bwrap" && network === "open");
  const env = scrubbedEnv(config, { ...(online ? networkEnv({ credentials: false }) : {}), ...opts.env });
  if (opts.requireSandbox && mode !== "bwrap") throw new Error("this command needs the bubblewrap sandbox");
  const timeoutMs = Math.min(opts.timeoutMs ?? config.commandTimeoutMs, config.commandTimeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid command timeout");
  if (mode === "docker" && (opts.env || opts.network || config.sandboxNetwork)) {
    throw new Error("Docker commands cannot use extra environment variables or networking");
  }
  if (mode === "docker") return executeRemote(config, cwd, opts.command, timeoutMs, opts.signal);
  const viaSpawn = Boolean(opts.env && Object.keys(opts.env).length > 0);
  const run = async (hosts?: CommandNetwork) => {
    const all = { ...hosts?.env, ...env };
    const shell = hosts ? hosts.argv(opts.command) : ["/bin/sh", "-c", opts.command];
    const sandbox =
      mode === "bwrap"
        ? ["bwrap", ...bwrapArgs(config, cwd, viaSpawn ? undefined : all, network === "open"), ...(hosts?.args ?? [])]
        : [];
    const [file = "/bin/sh", ...argv] = [...sandbox, ...shell];
    return await runProcess(file, argv, {
      cwd,
      env: mode === "bwrap" && !viaSpawn ? {} : all,
      timeoutMs,
      outputLimit: config.maxToolOutputBytes,
      sandboxed: mode !== "none",
      signal: opts.signal,
    });
  };
  if (mode !== "bwrap" || network !== "hosts") return await run();

  const problem = allowedHostsProblem(config, mode);
  if (problem !== undefined) throw new Error(problem);
  const hosts = await openCommandNetwork(config);
  try {
    const result = await run(hosts);
    const refusals = hosts.refusals();
    return refusals ? { ...result, stderr: [result.stderr.trimEnd(), refusals].filter(Boolean).join("\n") } : result;
  } finally {
    await hosts.close();
  }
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
    timeoutMs: 10000,
    ...(signal ? { signal } : {}),
  });
  if (result.exitCode !== 0 || result.stdout.trim() !== "ready" || result.timedOut) {
    throw new Error(
      `SANDBOX=docker probe failed. Check the executor service, image and workspace permissions. ${result.stderr.slice(0, 300)}`,
    );
  }
}
