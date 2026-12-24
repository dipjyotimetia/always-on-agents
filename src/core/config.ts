import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { BrainKind, ResolvedBrain } from "../agent/types.js";
import { MODEL_ENGINES } from "../http/ui/types.js";
import { ANTHROPIC_API, assertConfig, OPENAI_API, secretFiles } from "./config-checks.js";
import {
  envBool,
  envBudget,
  envEnum,
  envInt,
  envList,
  envMatching,
  envPath,
  envPaths,
  envSecret,
  envString,
  IN_MS,
  isOneOf,
  NO_ZERO,
  parseHourRange,
  parseKeyValueList,
  TRUE_WORDS,
} from "./env.js";
import { applyStoredChoice } from "./model-choice.js";
import { applyStoredKeys, MODEL_KEYS_FILE } from "./stored-keys.js";

const DISCORD_ID = /^\d+$/;
const DISCORD_ID_HELP = "the number that Discord's Copy ID gives (turn on Developer Mode), not a name";

const BRAINS = ["auto", "mock", "anthropic", "openai", "gemini", "openrouter"] as const satisfies readonly BrainKind[];
export const RESOLVED_BRAINS = [
  "anthropic",
  "openai",
  "gemini",
  "openrouter",
  "mock",
] as const satisfies readonly ResolvedBrain[];
/** The variable holding each hosted provider's API key (NAME_FILE also works, see envSecret). */
export const PROVIDER_KEY_ENV = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
} as const satisfies Record<Exclude<ResolvedBrain, "mock">, string>;
const OPENAI_AUTHS = ["api-key", "chatgpt"] as const;
/** The two lifetimes Anthropic offers. */
const PROMPT_CACHE_TTLS = ["5m", "1h"] as const;
const ENGINES = MODEL_ENGINES;
const SANDBOX_MODES = ["auto", "bwrap", "docker", "none"] as const;
const DISCORD_APPROVAL_MODES = ["on", "deny-only", "off"] as const;

function envBrainList(name: string): ResolvedBrain[] {
  return envList(name).map((value) => {
    const kind = value.toLowerCase();
    if (isOneOf(RESOLVED_BRAINS, kind)) return kind;
    throw new Error(`Unknown brain in ${name}: ${value}`);
  });
}

export type OpenAiAuth = (typeof OPENAI_AUTHS)[number];
export type PromptCacheTtl = (typeof PROMPT_CACHE_TTLS)[number];
export type EngineKind = (typeof ENGINES)[number];
export type SandboxMode = (typeof SANDBOX_MODES)[number];
/** What the Discord approval buttons may do: approve and deny, only deny, or nothing. */
export type DiscordApprovalMode = (typeof DISCORD_APPROVAL_MODES)[number];

/**
 * The one folder of a native installation, whatever the current directory: config/, data/ and workspace/.
 * NIGHTPORTER_HOME moves it.
 */
export function homeDir(): string {
  const { NIGHTPORTER_HOME: dir } = process.env;
  return dir && path.isAbsolute(dir) ? dir : path.join(homedir(), ".nightporter");
}

/**
 * The data without DATA_DIR: that of the native installation, where `init` puts it too. A ./data that is in use comes
 * first, because it was the default once: also when only its database was removed.
 */
export function defaultDataDir(): string {
  const here = path.resolve("data");
  const used = ["runtime.db", "policy.json", path.join("secrets", "vault.key")];
  return used.some((name) => existsSync(path.join(here, name))) ? here : path.join(homeDir(), "data");
}

/** The workspace without WORKSPACE_DIR. */
export const defaultWorkspaceDir = (dataDir: string): string => path.join(path.dirname(dataDir), "workspace");

/** The settings file and the sessions of the command line. Apart from the workspace, because the agent never sees it. */
export function operatorConfigDir(): string {
  return path.join(homeDir(), "config");
}

function defaultHiddenPaths(): string[] {
  const home = homedir();
  return (
    [
      ".ssh",
      ".gnupg",
      ".aws",
      ".azure",
      ".kube",
      ".docker",
      ".netrc",
      ".config/gcloud",
      ".config/gh",
      ".config/op",
      ".op",
      ".password-store",
    ]
      .map((item) => path.join(home, item))
      // The default data folder too: with another DATA_DIR in use, it still holds that installation's secrets.
      .concat(operatorConfigDir(), path.join(homeDir(), "data"))
  );
}

/** BROWSER is also a desktop convention (BROWSER=firefox); such a value means no browser tools. */
function envBrowser(): boolean {
  const raw = envString("BROWSER")?.trim().toLowerCase();
  return raw === undefined || TRUE_WORDS.includes(raw);
}

/** Directories and files the runtime owns. Field access stays flat on Config. */
export interface PathsConfig {
  dataDir: string;
  dbPath: string;
  memoryDir: string;
  transcriptsDir: string;
  stopPath: string;
  /** Directory the agent may write to. Must sit outside DATA_DIR. */
  workspaceDir: string;
  /** Directories the agent may read (workspace is always included). */
  readRoots: string[];
  policyPath: string;
  /** Operator catalog of secrets the agent may use (DATA_DIR/secrets.json). */
  secretsPath: string;
  /** How long a fetched secret value is kept in memory before 1Password is asked again. */
  secretsCacheSeconds: number;
  /**
   * 64 hex characters that seal secretsDir, the local vault and MCP credentials. When unset,
   * the first secret stored writes vault.key in secretsDir (mode 0600). The agent cannot read either.
   */
  vaultKey: string | undefined;
  /** Everything secret that the runtime keeps in files (src/core/sealed-file.ts): DATA_DIR/secrets, mode 0700. */
  secretsDir: string;
  agentsDir: string;
  skillsDir: string;
  skillsPendingDir: string;
  mcpConfigPath: string;
  /** Which plugins run, with their settings (DATA_DIR/plugins.json). */
  pluginsConfigPath: string;
  /** Services that may send events to POST /hooks/<name> (DATA_DIR/webhooks.json). */
  webhooksConfigPath: string;
  /** The operator's own plugins (DATA_DIR/plugins). Their code runs inside this process. */
  pluginsDir: string;
  /** Where Agent Plugins keep their data, a folder each. */
  pluginDataDir: string;
  checkpointsDir: string;
  /** Default backup archives and the data a restore replaced (DATA_DIR/backups, mode 0700). */
  backupsDir: string;
  /** Daily backups to keep; 0 turns the daily backup off. */
  backupKeep: number;
  /** Ask GitHub for new releases every few hours. */
  updateCheck: boolean;
  /** Second place for the daily backup, such as another disk. Must exist; hidden from the agent. */
  backupCopyDir: string | undefined;
  /** Chromium profile of the browser tools; never backed up. */
  browserProfileDir: string;
  /** HOME of Claude Agent SDK runs; never backed up. */
  sdkHomeDir: string;
  /** The ChatGPT sign-in; never backed up, because its tokens belong to one installation. */
  chatgptAuthPath: string;
  /** The key from the OpenRouter sign-in; never backed up. */
  openrouterAuthPath: string;
  /** The provider and model chosen in the control UI (src/core/model-choice.ts). */
  modelChoicePath: string;
  /** Provider keys entered in the control UI (src/core/stored-keys.ts); never backed up. */
  modelKeysPath: string;
  /** The devices to alert and the key they know this agent by (src/ops/push.ts); never backed up. */
  pushPath: string;
}

/** Model provider, engine, and spend estimates. */
export interface ModelConfig {
  agentName: string;
  brain: BrainKind;
  anthropicApiKey: string | undefined;
  /** Token of a Claude subscription (`claude setup-token`), used by the claude-agent-sdk engine and nothing else. */
  claudeOauthToken: string | undefined;
  anthropicModel: string;
  anthropicBaseUrl: string;
  /** What pays for OpenAI calls: an API key, or the ChatGPT plan signed in with `nightporter chatgpt login`. */
  openaiAuth: OpenAiAuth;
  openaiApiKey: string | undefined;
  openaiModel: string;
  openaiBaseUrl: string;
  geminiApiKey: string | undefined;
  geminiModel: string;
  geminiBaseUrl: string | undefined;
  /** Wins over the sign-in stored in openrouterAuthPath. */
  openrouterApiKey: string | undefined;
  openrouterModel: string;
  /** native = this repo's provider-neutral loop; claude-agent-sdk = Claude Agent SDK runs. */
  engine: EngineKind;
  brainFallback: ResolvedBrain[];
  maxBudgetUsdPerRun: number;
  compactWithModel: boolean;
  /** How long Anthropic keeps a cached conversation. An hour costs more to write and outlasts pauses between messages. */
  promptCacheTtl: PromptCacheTtl;
  /** Fallback USD per million input tokens, for models with no specific price (see src/ops/pricing.ts). */
  costPerMTokIn: number;
  /** Fallback USD per million output tokens. */
  costPerMTokOut: number;
  /** Operator price overrides per model (DATA_DIR/pricing.json), re-read when it changes. */
  pricingPath: string;
}

/** Per-run, daily, session, and concurrency caps. */
export interface LimitsConfig {
  maxTurnsPerRun: number;
  maxTokensPerRun: number;
  maxWallMsPerRun: number;
  maxRunsPerDay: number;
  maxTokensPerDay: number;
  /** The part of both daily limits that only the operator's own messages and decisions may use. */
  operatorReservePercent: number;
  /** Tokens per hour for work the operator is not waiting for; 0 turns the limit off. */
  maxBackgroundTokensPerHour: number;
  minFollowupSeconds: number;
  maxActiveFollowups: number;
  /** Days of finished history to keep; 0 keeps everything. See src/ops/retention.ts. */
  retentionDays: number;
  /** About the most tokens of conversation in one model call. See src/agent/context-size.ts. */
  contextMaxTokens: number;
  sessionMaxMessages: number;
  sessionKeepRecent: number;
  eventMaxAttempts: number;
  workerConcurrency: number;
  subagentConcurrency: number;
  subagentMaxDepth: number;
  /** Extra attempts a subagent gets to fix a failing verify command. */
  verifyRepairRounds: number;
  /** Identical call-and-result repeats before a run is warned; it stops two repeats later. 0 turns it off. */
  stallRepeatLimit: number;
}

/** HTTP listener and operator auth. */
export interface HttpConfig {
  host: string;
  port: number;
  webhookSecret: string;
  requireWebhookSecret: boolean;
  /**
   * Refuse signed events without a fresh x-timestamp header. With a timestamp the
   * signature covers `<timestamp>.<body>`, so a captured request cannot be replayed
   * after five minutes.
   */
  webhookRequireTimestamp: boolean;
  approvalSecret: string;
  deliveryWebhookUrl: string | undefined;
  deliveryTimeoutMs: number;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  /** Serve the control UI at /ui (and /) and the control API under /api/. */
  enableUi: boolean;
  /** Docker bridge peer behind a port published exclusively on host loopback. */
  dockerLoopback: boolean;
  /** Allow HOST=0.0.0.0 or :: outside a container. Off: such a bind refuses to start. */
  allowPublicBind: boolean;
  /**
   * Accept signed POST /events and POST /hooks/<name> through Tailscale Funnel. Every other
   * request carrying Tailscale-Funnel-Request is refused, whatever this says.
   */
  allowFunnelEvents: boolean;
  /** Built UI directory (index.html and assets/); unset finds dist/ui beside the server. */
  uiDir: string | undefined;
  /** Extra Host header values accepted besides loopback, e.g. behind a reverse proxy. */
  allowedHosts: string[];
  /** Addresses or CIDR ranges of reverse proxies whose x-forwarded-* headers are believed. */
  trustedProxies: string[];
  /** The https origin those proxies serve, such as https://agent.example.com. */
  publicOrigin: string | undefined;
  /** Listen on a Unix socket (mode 0600) instead of TCP. */
  socketPath: string | undefined;
}

/** Who on the tailnet may operate the agent, and how to reach tailscaled. */
export interface TailscaleConfig {
  /**
   * Tailscale logins (user@example.com) allowed to operate the UI without the
   * operator secret. Empty disables Tailscale identity auth.
   */
  tailscaleUsers: string[];
  /**
   * Optional device allow-list for Tailscale identity: MagicDNS names (laptop or
   * laptop.tailnet.ts.net) or stable node ids. Empty allows every untagged device
   * of a listed user.
   */
  tailscaleNodes: string[];
  /** MagicDNS name served on the tailnet (machine.tailnet.ts.net), or "auto" to ask tailscaled. */
  tailscaleHostname: string | undefined;
  /** tailscaled LocalAPI socket. */
  tailscaleSocket: string;
  /**
   * Unix socket for `tailscale serve unix:<path>`. Identity headers are trusted
   * only on this socket; it is created with mode 0000 so that only root
   * (tailscaled) can connect, never the agent or its tools.
   */
  tailscaleServeSocket: string | undefined;
}

/** How often the worker, scheduler, and dispatcher wake. */
export interface WorkerConfig {
  schedulerIntervalMs: number;
  dispatcherIntervalMs: number;
  workerIdleMs: number;
  leaseTtlMs: number;
  autoNotifyBareText: boolean;
}

/**
 * links: addresses that appeared in what the run was given or read. any: every
 * public address. ask: none, so each one waits for approval.
 */
const WEB_READ_MODES = ["links", "any", "ask"] as const;
export type WebReadMode = (typeof WEB_READ_MODES)[number];

/** Workspace sandbox, web fetch, checkpoints, and the browser. */
export interface SandboxConfig {
  sandbox: SandboxMode;
  dockerImage: string;
  executorSocket: string;
  sandboxNetwork: boolean;
  /** The only hosts sandboxed commands may reach, as `name`, `*.name` or with a port. Empty: SANDBOX_NETWORK decides. */
  sandboxAllowedHosts: string[];
  /** Paths hidden from sandboxed commands, in addition to DATA_DIR. */
  sandboxHidePaths: string[];
  commandTimeoutMs: number;
  maxToolOutputBytes: number;
  webFetchMaxBytes: number;
  webFetchAllowPrivate: boolean;
  /** What a session that has read untrusted content may open without approval. */
  webReadUntrusted: WebReadMode;
  /** Base URL of the operator's SearXNG; with it or a Brave key, web_search is offered. */
  searxngUrl: string | undefined;
  braveSearchApiKey: string | undefined;
  checkpoints: boolean;
  /** Turn the browser_* tools on. */
  browser: boolean;
  browserHeadless: boolean;
  /** Chromium/Chrome binary; empty uses Playwright's own download. */
  browserExecutable: string | undefined;
  /** Host globs whose page content is treated as trusted (no taint). */
  browserTrustedHosts: string[];
}

/** Discord chat and the AgentMail inbox. */
export interface GatewayConfig {
  discordBotToken: string | undefined;
  /** Discord user ids allowed to talk to the agent and answer approvals. */
  discordAllowedUserIds: string[];
  /** Channel for notifications; defaults to a DM with the first allowed user. */
  discordChannelId: string | undefined;
  /**
   * Guild channels the bot listens in, besides DISCORD_CHANNEL_ID. Direct messages
   * from allowed users are always accepted; other guild channels are ignored.
   */
  discordAllowedChannelIds: string[];
  /** on: Approve and Deny buttons; deny-only: Deny only (approve in the UI or CLI); off: no buttons. */
  discordApprovals: DiscordApprovalMode;
  /** Messages and button presses per allowed user per minute; extra ones are dropped. */
  discordRateLimitPerMinute: number;
  /** AgentMail API key; with agentmailInboxId it turns the email connector on. */
  agentmailApiKey: string | undefined;
  /** The AgentMail inbox the agent reads and sends from, e.g. agent@agentmail.to. */
  agentmailInboxId: string | undefined;
  agentmailBaseUrl: string;
  /** Realtime websocket for new mail; empty polls only. */
  agentmailWebsocketUrl: string | undefined;
  /** How often the inbox is checked for mail the websocket missed. */
  agentmailPollSeconds: number;
  /** Senders (user@example.com or @example.com) whose mail becomes events. Empty accepts all. */
  agentmailAllowedSenders: string[];
}

/** An hour range in the process time zone; end is exclusive and may wrap past midnight (22-6). */
export type HourRange = { start: number; end: number };

/** Heartbeat, dreaming and the outreach budget for unsolicited suggestions. */
export interface ProactiveConfig {
  /** Cron for the heartbeat routine that advances goals; unset leaves the routine as it is. */
  heartbeatCron: string | undefined;
  /** Learn from conversations: the learn and dream routines are there from the first start. */
  learning: boolean;
  /** Cron for the routine that learns from recent conversations; unset leaves the routine as it is. */
  learnCron: string | undefined;
  /** Cron for the dream routine that curates memory; unset leaves the routine as it is. */
  dreamCron: string | undefined;
  /** Offers allowed per rolling 24 hours. 0 turns offer_help off. */
  outreachMaxPerDay: number;
  /** Local hours in which an offer may be sent. */
  outreachHours: HourRange;
  /** Days to wait after an unanswered offer before the next one. */
  outreachBackoffDays: number;
}

/** Search by meaning in the notes, through an OpenAI-compatible embeddings service. Off unless URL and model are set. */
export interface EmbeddingsConfig {
  /** Up to and including the version, such as http://127.0.0.1:11434/v1. */
  embeddingsUrl: string | undefined;
  embeddingsModel: string | undefined;
  embeddingsApiKey: string | undefined;
}

/** OpenTelemetry and Langfuse export. Both are off unless an endpoint or keys are set. */
export interface TelemetryConfig {
  /** OTEL_SDK_DISABLED: turns every telemetry destination off, Langfuse included. */
  otelSdkDisabled: boolean;
  otelServiceName: string;
  /** Extra resource attributes from OTEL_RESOURCE_ATTRIBUTES (key=value,key=value). */
  otelResourceAttributes: Record<string, string>;
  /** Full OTLP/HTTP traces URL; unset turns generic trace export off. */
  otelTracesEndpoint: string | undefined;
  /** Full OTLP/HTTP metrics URL; unset turns metric export off. */
  otelMetricsEndpoint: string | undefined;
  /** Headers sent to the generic OTLP endpoint only (often an API key). */
  otelHeaders: Record<string, string>;
  /** Put prompts, completions and tool arguments and results on spans sent to the generic endpoint. */
  otelCaptureContent: boolean;
  /** always_on, always_off, traceidratio, parentbased_always_on, parentbased_always_off, parentbased_traceidratio. */
  otelTracesSampler: string;
  otelTracesSamplerArg: number | undefined;
  otelMetricExportIntervalMs: number;
  langfuseEnabled: boolean;
  langfusePublicKey: string | undefined;
  langfuseSecretKey: string | undefined;
  /** With a project id, Langfuse gets Bearer auth with the secret key; without one, Basic public:secret. */
  langfuseProjectId: string | undefined;
  langfuseBaseUrl: string;
  langfuseCaptureContent: boolean;
  langfuseEnvironment: string | undefined;
  langfuseRelease: string | undefined;
  /** x-langfuse-ingestion-version header; empty sends none. */
  langfuseIngestionVersion: string | undefined;
  /** Captured content strings longer than this are cut. */
  telemetryMaxContentChars: number;
  /**
   * Export captured content from untrusted sessions and untrusted tool results. Off by
   * default: such content is replaced by a placeholder that keeps only its length.
   */
  telemetryCaptureUntrusted: boolean;
  /** Mask e-mail addresses, phone and card numbers, IBANs, IPs and credential-shaped strings in exported text. */
  telemetryRedactPii: boolean;
  /** Extra masking patterns, one regex per line (optionally name=regex). */
  telemetryRedactPatternsFile: string | undefined;
  /** Link for a run's trace in the control UI, with {traceId} in it. */
  traceUrlTemplate: string | undefined;
}

export interface Config
  extends
    PathsConfig,
    ModelConfig,
    LimitsConfig,
    HttpConfig,
    TailscaleConfig,
    WorkerConfig,
    SandboxConfig,
    GatewayConfig,
    ProactiveConfig,
    EmbeddingsConfig,
    TelemetryConfig {}

/** DATA_DIR holds conversations and the database: other accounts on this machine must not read it. */
function closeToOthers(dataDir: string): void {
  const { mode, uid } = statSync(dataDir);
  if ((mode & 0o007) === 0 || uid !== process.getuid?.()) return;
  try {
    chmodSync(dataDir, mode & 0o770);
  } catch {
    // Some mounts have fixed modes; `nightporter doctor` still reports the folder.
  }
}

/** Volumes and fixed user ids are where a sandbox first goes wrong, so say which folder and what to do. */
function makeDir(dir: string, setting: "DATA_DIR" | "WORKSPACE_DIR"): void {
  try {
    mkdirSync(dir, { recursive: true, ...(setting === "DATA_DIR" ? { mode: 0o700 } : {}) });
    // A read-only workspace is a choice; a read-only data folder cannot work.
    if (setting === "DATA_DIR") accessSync(dir, constants.W_OK | constants.X_OK);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (!["EACCES", "EPERM", "EROFS", "ENOTDIR"].some((item) => item === code)) throw error;
    const user = process.getuid?.();
    throw new Error(
      `cannot write to ${dir}${user === undefined ? "" : ` as user ${user}`}${code === "EROFS" ? " (read-only file system)" : ""}. ` +
        `Mount a volume there that this user owns, or point ${setting} at a folder it can write`,
      { cause: error },
    );
  }
}

export function resolveDirs(overrides: Partial<Config>): { dataDir: string; workspaceDir: string } {
  const dataDir = path.resolve(overrides.dataDir ?? envPath("DATA_DIR") ?? defaultDataDir());
  makeDir(dataDir, "DATA_DIR");
  closeToOthers(dataDir);
  mkdirSync(path.join(dataDir, "memory"), { recursive: true });
  mkdirSync(path.join(dataDir, "transcripts"), { recursive: true });
  const workspaceDir = path.resolve(overrides.workspaceDir ?? envPath("WORKSPACE_DIR") ?? defaultWorkspaceDir(dataDir));
  makeDir(workspaceDir, "WORKSPACE_DIR");
  return { dataDir, workspaceDir };
}

function parseVaultKey(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const value = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("VAULT_KEY must be 64 hex characters");
  return value;
}

/** Where the secrets of a data directory are, and the key to them. */
export function secretStore(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Pick<Config, "secretsDir" | "vaultKey"> {
  return { secretsDir: path.join(dataDir, "secrets"), vaultKey: parseVaultKey(envSecret("VAULT_KEY", env)) };
}

function pathsConfig(overrides: Partial<Config>, dataDir: string, workspaceDir: string): PathsConfig {
  const { secretsDir, vaultKey } = secretStore(dataDir);
  return {
    dataDir,
    dbPath: path.join(dataDir, "runtime.db"),
    memoryDir: path.join(dataDir, "memory"),
    transcriptsDir: path.join(dataDir, "transcripts"),
    stopPath: path.join(dataDir, "STOP"),
    workspaceDir,
    readRoots: overrides.readRoots ?? envPaths("FS_READ_ROOTS"),
    policyPath: path.join(dataDir, "policy.json"),
    secretsPath: path.join(dataDir, "secrets.json"),
    secretsCacheSeconds: overrides.secretsCacheSeconds ?? 300,
    vaultKey: "vaultKey" in overrides ? parseVaultKey(overrides.vaultKey) : vaultKey,
    secretsDir,
    agentsDir: path.join(dataDir, "agents"),
    skillsDir: path.join(dataDir, "skills"),
    skillsPendingDir: path.join(dataDir, "skills-pending"),
    mcpConfigPath: path.join(dataDir, "mcp.json"),
    pluginsConfigPath: path.join(dataDir, "plugins.json"),
    webhooksConfigPath: path.join(dataDir, "webhooks.json"),
    pluginsDir: path.join(dataDir, "plugins"),
    pluginDataDir: path.join(dataDir, "plugin-data"),
    checkpointsDir: path.join(dataDir, "checkpoints"),
    backupsDir: path.join(dataDir, "backups"),
    backupKeep: overrides.backupKeep ?? envInt("BACKUP_KEEP", 7),
    updateCheck: overrides.updateCheck ?? envBool("UPDATE_CHECK", true),
    backupCopyDir: overrides.backupCopyDir ?? envPath("BACKUP_COPY_DIR"),
    browserProfileDir: path.join(dataDir, "browser-profile"),
    sdkHomeDir: path.join(dataDir, "sdk-home"),
    chatgptAuthPath: path.join(secretsDir, "chatgpt.sealed"),
    openrouterAuthPath: path.join(secretsDir, "openrouter.sealed"),
    modelChoicePath: path.join(dataDir, "model.json"),
    modelKeysPath: path.join(secretsDir, MODEL_KEYS_FILE),
    pushPath: path.join(secretsDir, "push.sealed"),
  };
}

function modelConfig(overrides: Partial<Config>, dataDir: string): ModelConfig {
  return {
    agentName: overrides.agentName ?? envString("AGENT_NAME") ?? "Personal agent",
    brain: overrides.brain ?? envEnum("BRAIN", BRAINS, "auto"),
    anthropicApiKey: overrides.anthropicApiKey ?? envSecret("ANTHROPIC_API_KEY"),
    claudeOauthToken: overrides.claudeOauthToken ?? envSecret("CLAUDE_CODE_OAUTH_TOKEN"),
    anthropicModel: overrides.anthropicModel ?? envString("ANTHROPIC_MODEL") ?? "claude-sonnet-5-6",
    anthropicBaseUrl: overrides.anthropicBaseUrl ?? envString("ANTHROPIC_BASE_URL") ?? ANTHROPIC_API,
    openaiAuth: overrides.openaiAuth ?? envEnum("OPENAI_AUTH", OPENAI_AUTHS, "api-key"),
    openaiApiKey: overrides.openaiApiKey ?? envSecret("OPENAI_API_KEY"),
    openaiModel: overrides.openaiModel ?? envString("OPENAI_MODEL") ?? "gpt-5.5",
    openaiBaseUrl: overrides.openaiBaseUrl ?? envString("OPENAI_BASE_URL") ?? OPENAI_API,
    geminiApiKey: overrides.geminiApiKey ?? envSecret("GEMINI_API_KEY") ?? envSecret("GOOGLE_API_KEY"),
    geminiModel: overrides.geminiModel ?? envString("GEMINI_MODEL") ?? "gemini-3.8-flash",
    geminiBaseUrl: overrides.geminiBaseUrl ?? envString("GEMINI_BASE_URL"),
    openrouterApiKey: overrides.openrouterApiKey ?? envSecret("OPENROUTER_API_KEY"),
    openrouterModel: overrides.openrouterModel ?? envString("OPENROUTER_MODEL") ?? "anthropic/claude-sonnet-5.6",
    engine: overrides.engine ?? envEnum("ENGINE", ENGINES, "native"),
    brainFallback: overrides.brainFallback ?? envBrainList("BRAIN_FALLBACK"),
    ...costConfig(overrides, dataDir),
  };
}

/** What decides the price of model calls, whichever provider answers. */
function costConfig(overrides: Partial<Config>, dataDir: string) {
  return {
    maxBudgetUsdPerRun: overrides.maxBudgetUsdPerRun ?? envBudget("MAX_BUDGET_USD_PER_RUN", 2),
    compactWithModel: overrides.compactWithModel ?? true,
    promptCacheTtl: overrides.promptCacheTtl ?? envEnum("PROMPT_CACHE_TTL", PROMPT_CACHE_TTLS, "1h"),
    costPerMTokIn: overrides.costPerMTokIn ?? 3,
    costPerMTokOut: overrides.costPerMTokOut ?? 15,
    pricingPath: path.join(dataDir, "pricing.json"),
  };
}

function limitsConfig(overrides: Partial<Config>): LimitsConfig {
  return {
    maxTurnsPerRun: overrides.maxTurnsPerRun ?? envInt("MAX_TURNS_PER_RUN", 40, 1, NO_ZERO),
    maxTokensPerRun: overrides.maxTokensPerRun ?? envInt("MAX_TOKENS_PER_RUN", 400_000, 1, NO_ZERO),
    maxWallMsPerRun: overrides.maxWallMsPerRun ?? envInt("MAX_WALL_MS_PER_RUN", 600_000, 1000, IN_MS),
    maxRunsPerDay: overrides.maxRunsPerDay ?? envInt("MAX_RUNS_PER_DAY", 200, 1, NO_ZERO),
    maxTokensPerDay: overrides.maxTokensPerDay ?? envInt("MAX_TOKENS_PER_DAY", 5_000_000, 1, NO_ZERO),
    operatorReservePercent: overrides.operatorReservePercent ?? envInt("OPERATOR_RESERVE_PERCENT", 20),
    maxBackgroundTokensPerHour:
      overrides.maxBackgroundTokensPerHour ?? envInt("MAX_BACKGROUND_TOKENS_PER_HOUR", 1_000_000),
    minFollowupSeconds: overrides.minFollowupSeconds ?? 60,
    maxActiveFollowups: overrides.maxActiveFollowups ?? 20,
    retentionDays: overrides.retentionDays ?? envInt("RETENTION_DAYS", 0),
    contextMaxTokens:
      overrides.contextMaxTokens ??
      envInt("CONTEXT_MAX_TOKENS", 80_000, 4_000, "; for a model that reads less, use a larger one"),
    sessionMaxMessages: overrides.sessionMaxMessages ?? 40,
    sessionKeepRecent: overrides.sessionKeepRecent ?? 12,
    eventMaxAttempts: overrides.eventMaxAttempts ?? 3,
    workerConcurrency: overrides.workerConcurrency ?? envInt("WORKER_CONCURRENCY", 3),
    subagentConcurrency: overrides.subagentConcurrency ?? envInt("SUBAGENT_CONCURRENCY", 5),
    subagentMaxDepth: overrides.subagentMaxDepth ?? 1,
    verifyRepairRounds: overrides.verifyRepairRounds ?? 2,
    stallRepeatLimit: overrides.stallRepeatLimit ?? 3,
  };
}

function httpConfig(overrides: Partial<Config>): HttpConfig {
  return {
    host: overrides.host ?? envString("HOST") ?? "127.0.0.1",
    port: overrides.port ?? envInt("PORT", 8787),
    webhookSecret: overrides.webhookSecret ?? envSecret("WEBHOOK_SECRET") ?? "",
    requireWebhookSecret: overrides.requireWebhookSecret ?? true,
    webhookRequireTimestamp: overrides.webhookRequireTimestamp ?? envBool("WEBHOOK_REQUIRE_TIMESTAMP", false),
    approvalSecret: overrides.approvalSecret ?? envSecret("APPROVAL_SECRET") ?? randomBytes(32).toString("hex"),
    deliveryWebhookUrl: overrides.deliveryWebhookUrl ?? envString("DELIVERY_WEBHOOK_URL"),
    // A long answer on Discord is many messages, and Discord takes about one a second.
    deliveryTimeoutMs: overrides.deliveryTimeoutMs ?? 30_000,
    maxBodyBytes: overrides.maxBodyBytes ?? 256_000,
    rateLimitPerMinute: overrides.rateLimitPerMinute ?? 120,
    dockerLoopback: overrides.dockerLoopback ?? envBool("DOCKER_LOOPBACK", false),
    allowPublicBind: overrides.allowPublicBind ?? envBool("ALLOW_PUBLIC_BIND", false),
    allowFunnelEvents: overrides.allowFunnelEvents ?? envBool("ALLOW_FUNNEL_EVENTS", false),
    enableUi: overrides.enableUi ?? envBool("ENABLE_UI", true),
    uiDir: "uiDir" in overrides ? overrides.uiDir : envPath("UI_DIR"),
    // Host values may carry a port, so this list splits on commas only.
    allowedHosts:
      overrides.allowedHosts ??
      envMatching("ALLOWED_HOSTS", /^[^/*\s]+$/, "a host name, with :port if clients send it, and no https://", /,/),
    trustedProxies: overrides.trustedProxies ?? envList("TRUSTED_PROXIES", [], /,/),
    publicOrigin: overrides.publicOrigin ?? (envString("PUBLIC_ORIGIN") || undefined),
    socketPath: overrides.socketPath ?? envString("SOCKET_PATH"),
  };
}

function tailscaleConfig(overrides: Partial<Config>): TailscaleConfig {
  return {
    tailscaleUsers: (
      overrides.tailscaleUsers ??
      envMatching("TAILSCALE_USERS", /^[^@\s]+@[^@\s]+$/, "a full login such as you@example.com or you@github", /,/)
    ).map((login) => login.toLowerCase()),
    tailscaleNodes: (overrides.tailscaleNodes ?? envList("TAILSCALE_NODES", [], /,/)).map((node) =>
      node.toLowerCase().replace(/\.$/, ""),
    ),
    tailscaleHostname: overrides.tailscaleHostname ?? (envString("TAILSCALE_HOSTNAME") || undefined),
    tailscaleSocket: overrides.tailscaleSocket ?? envString("TAILSCALE_SOCKET") ?? "/var/run/tailscale/tailscaled.sock",
    tailscaleServeSocket: overrides.tailscaleServeSocket ?? (envString("TAILSCALE_SERVE_SOCKET") || undefined),
  };
}

function workerConfig(overrides: Partial<Config>): WorkerConfig {
  return {
    schedulerIntervalMs: overrides.schedulerIntervalMs ?? 5_000,
    dispatcherIntervalMs: overrides.dispatcherIntervalMs ?? 2_000,
    workerIdleMs: overrides.workerIdleMs ?? 1_500,
    leaseTtlMs: overrides.leaseTtlMs ?? 30_000,
    autoNotifyBareText: overrides.autoNotifyBareText ?? false,
  };
}

function sandboxConfig(overrides: Partial<Config>): SandboxConfig {
  return {
    sandbox: overrides.sandbox ?? envEnum("SANDBOX", SANDBOX_MODES, "auto"),
    executorSocket:
      overrides.executorSocket ?? envString("EXECUTOR_SOCKET") ?? "/run/nightporter-executor/command.sock",
    dockerImage: overrides.dockerImage ?? envString("SANDBOX_DOCKER_IMAGE") ?? "alpine:3.22",
    sandboxNetwork: overrides.sandboxNetwork ?? envBool("SANDBOX_NETWORK", false),
    sandboxAllowedHosts: (
      overrides.sandboxAllowedHosts ??
      envMatching(
        "SANDBOX_ALLOWED_HOSTS",
        /^(\*\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)+(:[1-9]\d{0,4})?$/i,
        "a full host name such as registry.npmjs.org or *.example.com, with :port to allow only that port",
        /,/,
      )
    ).map((host) => host.toLowerCase()),
    sandboxHidePaths: overrides.sandboxHidePaths ?? [...defaultHiddenPaths(), ...envPaths("SANDBOX_HIDE_PATHS")],
    commandTimeoutMs: overrides.commandTimeoutMs ?? envInt("COMMAND_TIMEOUT_MS", 120_000, 1000, IN_MS),
    maxToolOutputBytes: overrides.maxToolOutputBytes ?? 64_000,
    webFetchMaxBytes: overrides.webFetchMaxBytes ?? 400_000,
    webFetchAllowPrivate: overrides.webFetchAllowPrivate ?? envBool("WEB_FETCH_ALLOW_PRIVATE", false),
    webReadUntrusted: overrides.webReadUntrusted ?? envEnum("WEB_READ_UNTRUSTED", WEB_READ_MODES, "links"),
    searxngUrl: overrides.searxngUrl ?? envString("SEARXNG_URL")?.trim(),
    braveSearchApiKey: overrides.braveSearchApiKey ?? envSecret("BRAVE_SEARCH_API_KEY"),
    checkpoints: overrides.checkpoints ?? true,
    browser: overrides.browser ?? envBrowser(),
    browserHeadless: overrides.browserHeadless ?? envBool("BROWSER_HEADLESS", true),
    browserExecutable: overrides.browserExecutable ?? (envString("BROWSER_EXECUTABLE") || undefined),
    browserTrustedHosts: overrides.browserTrustedHosts ?? envList("BROWSER_TRUSTED_HOSTS"),
  };
}

function gatewayConfig(overrides: Partial<Config>): GatewayConfig {
  return {
    discordBotToken: overrides.discordBotToken ?? envSecret("DISCORD_BOT_TOKEN"),
    discordAllowedUserIds:
      overrides.discordAllowedUserIds ?? envMatching("DISCORD_ALLOWED_USER_IDS", DISCORD_ID, DISCORD_ID_HELP),
    discordChannelId:
      overrides.discordChannelId ?? envMatching("DISCORD_CHANNEL_ID", DISCORD_ID, DISCORD_ID_HELP, /\n/)[0],
    discordAllowedChannelIds:
      overrides.discordAllowedChannelIds ??
      envMatching("DISCORD_ALLOWED_CHANNEL_IDS", DISCORD_ID, DISCORD_ID_HELP, /,/),
    discordApprovals: overrides.discordApprovals ?? envEnum("DISCORD_APPROVALS", DISCORD_APPROVAL_MODES, "on"),
    discordRateLimitPerMinute: overrides.discordRateLimitPerMinute ?? 20,
    agentmailApiKey: overrides.agentmailApiKey ?? envSecret("AGENTMAIL_API_KEY"),
    agentmailInboxId: overrides.agentmailInboxId ?? (envString("AGENTMAIL_INBOX_ID") || undefined),
    agentmailBaseUrl: overrides.agentmailBaseUrl ?? envString("AGENTMAIL_BASE_URL") ?? "https://api.agentmail.to",
    agentmailWebsocketUrl:
      "agentmailWebsocketUrl" in overrides
        ? overrides.agentmailWebsocketUrl
        : // Set but empty means polling only, so blank is not the same as unset here.
          (envString("AGENTMAIL_WEBSOCKET_URL") ??
          (process.env["AGENTMAIL_WEBSOCKET_URL"] === undefined ? "wss://ws.agentmail.to" : undefined)),
    agentmailPollSeconds: overrides.agentmailPollSeconds ?? 60,
    agentmailAllowedSenders: (
      overrides.agentmailAllowedSenders ??
      envMatching(
        "AGENTMAIL_ALLOWED_SENDERS",
        /^[^@\s]*@[^@\s]+$/,
        "you@example.com, or @example.com for a whole domain",
        /,/,
      )
    ).map((sender) => sender.toLowerCase()),
  };
}

function proactiveConfig(overrides: Partial<Config>): ProactiveConfig {
  return {
    heartbeatCron: overrides.heartbeatCron ?? (envString("HEARTBEAT_CRON")?.trim() || undefined),
    learning: overrides.learning ?? envBool("LEARNING", true),
    learnCron: overrides.learnCron ?? (envString("LEARN_CRON")?.trim() || undefined),
    dreamCron: overrides.dreamCron ?? (envString("DREAM_CRON")?.trim() || undefined),
    outreachMaxPerDay: overrides.outreachMaxPerDay ?? envInt("OUTREACH_MAX_PER_DAY", 1),
    outreachHours: overrides.outreachHours ?? parseHourRange(envString("OUTREACH_HOURS") || "9-18"),
    outreachBackoffDays: overrides.outreachBackoffDays ?? 7,
  };
}

/** The signal URL: the per-signal variable as given, else the base endpoint plus /v1/<signal>. */
function otlpSignalUrl(signal: "TRACES" | "METRICS"): string | undefined {
  const specific = envString(`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`)?.trim();
  const base = envString("OTEL_EXPORTER_OTLP_ENDPOINT")?.trim();
  if (specific) return specific;
  if (!base) return undefined;
  return `${base.replace(/\/+$/, "")}/v1/${signal.toLowerCase()}`;
}

/** An override counts even when it is undefined, which is how a caller switches a setting off. */
function given<K extends keyof Config>(
  overrides: Partial<Config>,
  key: K,
  fallback: () => Config[K],
): Config[K] | undefined {
  return key in overrides ? overrides[key] : fallback();
}

function embeddingsConfig(overrides: Partial<Config>): EmbeddingsConfig {
  return {
    embeddingsUrl: overrides.embeddingsUrl ?? (envString("EMBEDDINGS_URL")?.trim() || undefined),
    embeddingsModel: overrides.embeddingsModel ?? (envString("EMBEDDINGS_MODEL")?.trim() || undefined),
    embeddingsApiKey: overrides.embeddingsApiKey ?? envSecret("EMBEDDINGS_API_KEY"),
  };
}

type ContentKey = Extract<keyof TelemetryConfig, `telemetry${string}` | "traceUrlTemplate">;
type LangfuseKey = Extract<keyof TelemetryConfig, `langfuse${string}`>;

function telemetryConfig(overrides: Partial<Config>): TelemetryConfig {
  return { ...otelConfig(overrides), ...langfuseConfig(overrides), ...telemetryContentConfig(overrides) };
}

function samplerArg(): number | undefined {
  const raw = envString("OTEL_TRACES_SAMPLER_ARG");
  return raw === undefined ? undefined : Number(raw);
}

function otelConfig(overrides: Partial<Config>): Omit<TelemetryConfig, ContentKey | LangfuseKey> {
  return {
    otelSdkDisabled: overrides.otelSdkDisabled ?? envBool("OTEL_SDK_DISABLED", false),
    otelServiceName: overrides.otelServiceName ?? envString("OTEL_SERVICE_NAME")?.trim() ?? "nightporter",
    otelResourceAttributes:
      overrides.otelResourceAttributes ?? parseKeyValueList(envString("OTEL_RESOURCE_ATTRIBUTES")),
    otelTracesEndpoint: given(overrides, "otelTracesEndpoint", () => otlpSignalUrl("TRACES")),
    otelMetricsEndpoint: given(overrides, "otelMetricsEndpoint", () => otlpSignalUrl("METRICS")),
    otelHeaders: overrides.otelHeaders ?? parseKeyValueList(envSecret("OTEL_EXPORTER_OTLP_HEADERS")),
    otelCaptureContent: overrides.otelCaptureContent ?? envBool("OTEL_CAPTURE_CONTENT", false),
    otelTracesSampler:
      overrides.otelTracesSampler ?? envString("OTEL_TRACES_SAMPLER")?.trim().toLowerCase() ?? "parentbased_always_on",
    otelTracesSamplerArg: given(overrides, "otelTracesSamplerArg", samplerArg),
    otelMetricExportIntervalMs: overrides.otelMetricExportIntervalMs ?? 60_000,
  };
}

function langfuseConfig(overrides: Partial<Config>): Pick<TelemetryConfig, LangfuseKey> {
  const langfuseEnabled = overrides.langfuseEnabled ?? envBool("LANGFUSE_ENABLED", true);
  // Keep inline keys available for redaction even when key file loading is disabled.
  const key = (name: string) => (langfuseEnabled ? envSecret(name) : envString(name));
  return {
    langfuseEnabled,
    langfusePublicKey: given(overrides, "langfusePublicKey", () => key("LANGFUSE_PUBLIC_KEY")),
    langfuseSecretKey: given(overrides, "langfuseSecretKey", () => key("LANGFUSE_SECRET_KEY")),
    langfuseProjectId: given(overrides, "langfuseProjectId", () => envString("LANGFUSE_PROJECT_ID")?.trim()),
    langfuseBaseUrl:
      overrides.langfuseBaseUrl ?? envString("LANGFUSE_BASE_URL")?.trim() ?? "https://cloud.langfuse.com",
    langfuseCaptureContent: overrides.langfuseCaptureContent ?? envBool("LANGFUSE_CAPTURE_CONTENT", false),
    langfuseEnvironment: given(overrides, "langfuseEnvironment", () => envString("LANGFUSE_ENVIRONMENT")?.trim()),
    langfuseRelease: overrides.langfuseRelease,
    langfuseIngestionVersion: given(overrides, "langfuseIngestionVersion", () => "4"),
  };
}

function telemetryContentConfig(overrides: Partial<Config>): Pick<TelemetryConfig, ContentKey> {
  return {
    telemetryMaxContentChars: overrides.telemetryMaxContentChars ?? 8_000,
    telemetryCaptureUntrusted: overrides.telemetryCaptureUntrusted ?? envBool("TELEMETRY_CAPTURE_UNTRUSTED", false),
    telemetryRedactPii: overrides.telemetryRedactPii ?? envBool("TELEMETRY_REDACT_PII", true),
    telemetryRedactPatternsFile: given(overrides, "telemetryRedactPatternsFile", () =>
      envString("TELEMETRY_REDACT_PATTERNS_FILE")?.trim(),
    ),
    traceUrlTemplate: given(overrides, "traceUrlTemplate", () => envString("TRACE_URL_TEMPLATE")?.trim()),
  };
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const { dataDir, workspaceDir } = resolveDirs(overrides);
  const config: Config = {
    ...pathsConfig(overrides, dataDir, workspaceDir),
    ...modelConfig(overrides, dataDir),
    ...limitsConfig(overrides),
    ...httpConfig(overrides),
    ...tailscaleConfig(overrides),
    ...workerConfig(overrides),
    ...sandboxConfig(overrides),
    ...gatewayConfig(overrides),
    ...proactiveConfig(overrides),
    ...embeddingsConfig(overrides),
    ...telemetryConfig(overrides),
  };
  if (!config.readRoots.includes(config.workspaceDir)) config.readRoots.unshift(config.workspaceDir);
  // Archives hold memory and transcripts, and secret files the runtime's own keys: keep them from the agent wherever they are.
  config.sandboxHidePaths = [
    ...config.sandboxHidePaths,
    ...(config.backupCopyDir ? [config.backupCopyDir] : []),
    ...secretFiles().values(),
  ];
  applyStoredKeys(config);
  // A caller that names the provider means it.
  if (overrides.brain === undefined && overrides.engine === undefined) applyStoredChoice(config);
  assertConfig(config, overrides);
  return config;
}
