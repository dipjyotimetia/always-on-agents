import { statSync } from "node:fs";
import type { McpServerConfig, Options } from "@anthropic-ai/claude-agent-sdk";
import { buildInfo } from "../../core/build-info.js";
import type { Config } from "../../core/config.js";
import { serverEnv, type McpServerSpec } from "../../tools/mcp.js";
import { networkEnv } from "../../core/proxy.js";
import { programVersion } from "../../tools/process.js";
import { resolveSandbox, scrubbedEnv } from "../../tools/sandbox.js";

/** The variables that sign the SDK in. Nothing it starts may see them. */
const SDK_CREDENTIALS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];

/** Why the SDK cannot start its sandbox although bubblewrap works. It then refuses every run. */
export function sdkSandboxProblem(config: Config, sandbox: string): string | undefined {
  if (config.engine !== "claude-agent-sdk" || sandbox !== "bwrap") return undefined;
  if (Bun.which("socat", { PATH: process.env["PATH"] ?? "" })) return undefined;
  return "ENGINE=claude-agent-sdk needs socat as well as bubblewrap, and socat is not installed";
}

/** Claude Code, which the SDK starts, is a program of its own and not part of the standalone executable. */
export function claudeCode(standalone = buildInfo() !== undefined): Pick<Options, "pathToClaudeCodeExecutable"> {
  const installed = standalone && Bun.which("claude", { PATH: process.env["PATH"] ?? "" });
  return installed ? { pathToClaudeCodeExecutable: installed } : {};
}

/** The first version that takes the options this version of the SDK starts it with. */
const OLDEST_CLAUDE_CODE = "2.1.326";
/** By path and time of change, so that it is asked once, and again after an update. */
const versions = new Map<string, string | undefined>();

function claudeCodeVersion(config: Config, file: string): string | undefined {
  const { ino, mtimeMs } = statSync(file);
  const key = `${file}:${ino}:${mtimeMs}`;
  if (!versions.has(key)) versions.set(key, programVersion(file, scrubbedEnv(config)));
  return versions.get(key);
}

/** Why every run with the SDK would fail here. */
export function claudeCodeProblem(config: Config, standalone = buildInfo() !== undefined): string | undefined {
  if (config.engine !== "claude-agent-sdk" || !standalone) return undefined;
  const { pathToClaudeCodeExecutable: file } = claudeCode(standalone);
  if (file !== undefined) {
    const version = claudeCodeVersion(config, file);
    if (version === undefined || Bun.semver.order(version, OLDEST_CLAUDE_CODE) >= 0) return undefined;
    return `ENGINE=claude-agent-sdk needs Claude Code ${OLDEST_CLAUDE_CODE} or later, and ${file} is ${version}. Run \`claude update\`, or set ENGINE=native`;
  }
  return `ENGINE=claude-agent-sdk needs Claude Code, and there is no \`claude\` on the PATH of the agent. Install version ${OLDEST_CLAUDE_CODE} or later (https://code.claude.com), run \`nightporter service install\` again if the agent is a service, because it keeps the PATH of that time, or set ENGINE=native`;
}

/**
 * A server from mcp.json or a plugin, as the SDK starts it: with the SDK's own environment underneath, so the model
 * key is blanked unless the server lists it, and in the SDK's folder, so a shell moves to the server's.
 */
export function sdkMcpServer(spec: McpServerSpec): McpServerConfig {
  if (!("command" in spec)) return spec;
  const args = spec.args ?? [];
  const env = { ...Object.fromEntries(SDK_CREDENTIALS.map((name) => [name, ""])), ...serverEnv(spec) };
  if (spec.cwd === undefined) return { type: "stdio", command: spec.command, args, env };
  return {
    type: "stdio",
    command: "/bin/sh",
    args: ["-c", 'cd -- "$1" && shift && exec "$@"', "sh", spec.cwd, spec.command, ...args],
    env,
  };
}

/**
 * The environment the Claude Agent SDK process gets: the scrubbed allowlist,
 * its own HOME, and the one credential it needs: the subscription token when set,
 * else the API key. With both, the SDK would bill the key. Runtime secrets such as
 * Langfuse keys and OTLP headers are never in it.
 */
export function sdkEnv(config: Config, sdkHome: string): Record<string, string> {
  return {
    ...scrubbedEnv(config),
    ...networkEnv({ credentials: true }),
    HOME: sdkHome,
    ...(config.claudeOauthToken
      ? { CLAUDE_CODE_OAUTH_TOKEN: config.claudeOauthToken }
      : config.anthropicApiKey
        ? { ANTHROPIC_API_KEY: config.anthropicApiKey }
        : {}),
    ...(config.anthropicBaseUrl ? { ANTHROPIC_BASE_URL: config.anthropicBaseUrl } : {}),
    // On a Claude plan the SDK chooses: an hour while the plan lasts, then five minutes.
    ...(config.claudeOauthToken ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: config.promptCacheTtl }),
    // Claude Code's own memory is a folder in sdk-home, where the policy refuses every write. DATA_DIR/memory is the one memory.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: String(config.subagentMaxDepth),
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(config.subagentConcurrency),
  };
}

/** The SDK's own sandbox, set up like the native engine's: the same network, none by default, and DATA_DIR out of sight. */
export function sdkSandbox(config: Config): Pick<Options, "sandbox"> {
  if (resolveSandbox(config) === "none" && config.sandbox !== "bwrap") return {};
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: config.sandboxNetwork ? {} : { allowedDomains: config.sandboxAllowedHosts, strictAllowlist: true },
      filesystem: {
        allowWrite: [config.workspaceDir],
        denyRead: [config.dataDir, ...config.sandboxHidePaths],
      },
      // The SDK process needs its credential; commands it runs must not see it.
      credentials: { envVars: SDK_CREDENTIALS.map((name) => ({ name, mode: "deny" as const })) },
    },
  };
}
