import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { BrainKind, ResolvedBrain } from "../agent/brains/label.js";
import { MODEL_ENGINES } from "../http/ui/types.js";
import { proxyList } from "../http/proxy-trust.js";
import { applyStoredChoice } from "./model-choice.js";
import { applyStoredKeys } from "./stored-keys.js";
import { nextCronTime } from "../timers/cron.js";

/**
 * Every variable the runtime has asked for, and whether it holds a secret.
 * `always-on config` and the settings-file check use it, so a new setting needs
 * no second list. Only the names below are read outside loadConfig.
 */
const SETTINGS = new Map<string, { secret: boolean }>([
  ["TZ", { secret: false }],
  ["PLAYWRIGHT_BROWSERS_PATH", { secret: false }],
  ["OP_SERVICE_ACCOUNT_TOKEN", { secret: true }],
  ["OP_SERVICE_ACCOUNT_TOKEN_FILE", { secret: false }],
  ["BACKUP_PASSPHRASE", { secret: true }],
  ["BACKUP_PASSPHRASE_FILE", { secret: false }],
  ["AOA_SERVER", { secret: false }],
  ["AOA_CREDENTIAL_STORE", { secret: false }],
]);

/** Known settings by name. Complete once loadConfig() has run without overrides. */
export function knownSettings(): ReadonlyMap<string, { secret: boolean }> {
  return SETTINGS;
}

/** The raw variable, recorded as a known setting. Blank counts as not set. */
function envString(name: string): string | undefined {
  if (!SETTINGS.has(name)) SETTINGS.set(name, { secret: false });
  return process.env[name]?.trim() ? process.env[name] : undefined;
}

/** An absolute path. Only a shell expands ~, so a settings file would create a folder with that name. */
function fullPath(name: string, raw: string): string {
  if (/^~(\/|$)/.test(raw))
    throw new Error(
      `${name}: ~ is not expanded in settings; write the full path, such as ${path.join(homedir(), raw.slice(1))}`,
    );
  return path.resolve(raw);
}

function envPath(name: string): string | undefined {
  const raw = envString(name);
  return raw === undefined ? undefined : fullPath(name, raw);
}

function envPaths(name: string): string[] {
  return envList(name).map((item) => fullPath(name, item));
}

/** A whole number of MIN or more. A typo such as 2oo stops startup instead of becoming 2. */
function envInt(name: string, fallback: number, min = 0, hint = ""): number {
  const raw = envString(name)?.trim();
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error(`${name} must be a whole number, got "${raw}"`);
  if (n < min) throw new Error(`${name} must be ${min} or more, got ${raw}${hint}`);
  return n;
}

/** For caps that some take 0 to lift: here it would leave every message waiting. */
const NO_ZERO = "; there is no value for unlimited. To pause the agent, use always-on stop";
const IN_MS = "; it is in milliseconds, so 60000 is a minute";

function parseVaultKey(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const value = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("VAULT_KEY must be 64 hex characters");
  return value;
}

/**
 * A secret from NAME, or from the file named by NAME_FILE (Docker and Compose
 * secrets mount files under /run/secrets). The file wins when both are set.
 */
export function envSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  SETTINGS.set(name, { secret: true });
  if (!SETTINGS.has(`${name}_FILE`)) SETTINGS.set(`${name}_FILE`, { secret: false });
  const file = env[`${name}_FILE`];
  if (!file?.trim()) return env[name]?.trim() ? env[name] : undefined;
  let value: string;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch (error) {
    throw new Error(`${name}_FILE: cannot read ${file} (${error instanceof Error ? error.message : String(error)})`, {
      cause: error,
    });
  }
  // Going on without it would mean the demo model, or a new operator secret at each start.
  if (!value) throw new Error(`${name}_FILE: ${file} is empty; put the value in it, or remove the setting`);
  return value;
}

/** True when the value is one of the given string literals. */
function isOneOf<const T extends string>(values: readonly T[], value: string): value is T {
  return values.some((item) => item === value);
}

/** Parse an environment variable as one of a fixed set of lower-case values. */
function envEnum<const T extends string>(name: string, values: readonly T[], fallback: T): T {
  const raw = envString(name)?.trim();
  if (!raw) return fallback;
  const value = raw.toLowerCase();
  if (isOneOf(values, value)) return value;
  throw new Error(`Unknown ${name} value: ${raw}. Use one of ${values.join(", ")}.`);
}

function envList(name: string, fallback: string[] = [], separator: RegExp = /[,:]/): string[] {
  const raw = envString(name);
  if (raw === undefined) return fallback;
  return raw
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** A list whose entries must have a form that can match; a wrong one would be ignored without a word. */
function envMatching(name: string, form: RegExp, expected: string, separator?: RegExp): string[] {
  const items = envList(name, [], separator);
  const wrong = items.find((item) => !form.test(item));
  if (wrong !== undefined) throw new Error(`${name}: "${wrong}" can never match; use ${expected}`);
  return items;
}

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
const ANTHROPIC_API = "https://api.anthropic.com";
const OPENAI_API = "https://api.openai.com/v1";
const OPENAI_AUTHS = ["api-key", "chatgpt"] as const;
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
export type EngineKind = (typeof ENGINES)[number];
export type SandboxMode = (typeof SANDBOX_MODES)[number];
/** What the Discord approval buttons may do: approve and deny, only deny, or nothing. */
export type DiscordApprovalMode = (typeof DISCORD_APPROVAL_MODES)[number];

/** HOST values that listen on every interface. */
export function isWildcardHost(host: string): boolean {
  return ["0.0.0.0", "::", "[::]", "*"].includes(host.trim());
}

/** True when HOST is loopback only. */
export function isLoopbackHost(host: string): boolean {
  return ["127.0.0.1", "::1", "localhost"].includes(host);
}

/**
 * True inside a container or sandbox, where binding every interface is the norm.
 * Docker and Podman leave a file. Others are known by what they set: `container`
 * (systemd-nspawn, LXC, Podman), Kubernetes, Docker Sandboxes, and AOA_VERSION,
 * which our own image carries into any runtime (containerd, gVisor, a microVM).
 */
export function runningInContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  const { container, KUBERNETES_SERVICE_HOST, IS_SANDBOX, SANDBOX_ID, AOA_VERSION } = env;
  return (
    existsSync("/.dockerenv") ||
    existsSync("/run/.containerenv") ||
    Boolean(container || KUBERNETES_SERVICE_HOST || AOA_VERSION) ||
    (IS_SANDBOX === "1" && Boolean(SANDBOX_ID))
  );
}

/** An amount of money above 0. */
function envBudget(name: string, fallback: number): number {
  const raw = envString(name)?.trim();
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a number above 0, got "${raw}"${NO_ZERO}`);
  return n;
}

export function operatorConfigDir(): string {
  const base = process.env["XDG_CONFIG_HOME"];
  return path.join(base && path.isAbsolute(base) ? base : path.join(homedir(), ".config"), "always-on");
}

/** Default home of a native installation's state, independent of the current directory. */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env["XDG_DATA_HOME"];
  return path.join(base && path.isAbsolute(base) ? base : path.join(homedir(), ".local", "share"), "always-on");
}

function defaultHiddenPaths(): string[] {
  const home = homedir();
  return [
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
    .concat(operatorConfigDir());
}

const TRUE_WORDS: readonly string[] = ["1", "true", "yes", "on"];
const FALSE_WORDS: readonly string[] = ["0", "false", "no", "off"];

/** true/false, yes/no, on/off or 1/0. Anything else stops startup, so a typo cannot switch a guard off. */
function envBool(name: string, fallback: boolean): boolean {
  const raw = envString(name)?.trim().toLowerCase();
  if (raw === undefined) return fallback;
  if (TRUE_WORDS.includes(raw)) return true;
  if (FALSE_WORDS.includes(raw)) return false;
  throw new Error(`${name} must be true or false, got "${raw}"`);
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
   * 64 hex characters sealing the local vault. When unset, the first `vault put`
   * writes DATA_DIR/vault.key (mode 0600). The agent cannot read either.
   */
  vaultKey: string | undefined;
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
  checkpointsDir: string;
  /** Default backup archives and the data a restore replaced (DATA_DIR/backups, mode 0700). */
  backupsDir: string;
  /** Daily backups to keep; 0 turns the daily backup off. */
  backupKeep: number;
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
  /** What pays for OpenAI calls: an API key, or the ChatGPT plan signed in with `always-on chatgpt login`. */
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
  minFollowupSeconds: number;
  maxActiveFollowups: number;
  /** Days of finished history to keep; 0 keeps everything. See src/ops/retention.ts. */
  retentionDays: number;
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

/** HTTP listener, operator auth, and Tailscale identity. */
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
  /** Cron for the dream routine that curates memory; unset leaves the routine as it is. */
  dreamCron: string | undefined;
  /** Offers allowed per rolling 24 hours. 0 turns offer_help off. */
  outreachMaxPerDay: number;
  /** Local hours in which an offer may be sent. */
  outreachHours: HourRange;
  /** Days to wait after an unanswered offer before the next one. */
  outreachBackoffDays: number;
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
    WorkerConfig,
    SandboxConfig,
    GatewayConfig,
    ProactiveConfig,
    TelemetryConfig {}

/** DATA_DIR holds conversations and the database: other accounts on this machine must not read it. */
function closeToOthers(dataDir: string): void {
  const { mode, uid } = statSync(dataDir);
  if ((mode & 0o007) === 0 || uid !== process.getuid?.()) return;
  try {
    chmodSync(dataDir, mode & 0o770);
  } catch {
    // Some mounts have fixed modes; `always-on doctor` still reports the folder.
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
    if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") throw error;
    const user = process.getuid?.();
    throw new Error(
      `cannot write to ${dir}${user === undefined ? "" : ` as user ${user}`}${code === "EROFS" ? " (read-only file system)" : ""}. ` +
        `Mount a volume there that this user owns, or point ${setting} at a folder it can write`,
      { cause: error },
    );
  }
}

export function resolveDirs(overrides: Partial<Config>): { dataDir: string; workspaceDir: string } {
  const dataDir = path.resolve(overrides.dataDir ?? envPath("DATA_DIR") ?? "./data");
  makeDir(dataDir, "DATA_DIR");
  closeToOthers(dataDir);
  mkdirSync(path.join(dataDir, "memory"), { recursive: true });
  mkdirSync(path.join(dataDir, "transcripts"), { recursive: true });
  const workspaceDir = path.resolve(
    overrides.workspaceDir ?? envPath("WORKSPACE_DIR") ?? path.join(path.dirname(dataDir), "workspace"),
  );
  makeDir(workspaceDir, "WORKSPACE_DIR");
  return { dataDir, workspaceDir };
}

function pathsConfig(overrides: Partial<Config>, dataDir: string, workspaceDir: string): PathsConfig {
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
    vaultKey: parseVaultKey("vaultKey" in overrides ? overrides.vaultKey : envSecret("VAULT_KEY")),
    agentsDir: path.join(dataDir, "agents"),
    skillsDir: path.join(dataDir, "skills"),
    skillsPendingDir: path.join(dataDir, "skills-pending"),
    mcpConfigPath: path.join(dataDir, "mcp.json"),
    pluginsConfigPath: path.join(dataDir, "plugins.json"),
    webhooksConfigPath: path.join(dataDir, "webhooks.json"),
    pluginsDir: path.join(dataDir, "plugins"),
    checkpointsDir: path.join(dataDir, "checkpoints"),
    backupsDir: path.join(dataDir, "backups"),
    backupKeep: overrides.backupKeep ?? envInt("BACKUP_KEEP", 7),
    backupCopyDir: overrides.backupCopyDir ?? envPath("BACKUP_COPY_DIR"),
    browserProfileDir: path.join(dataDir, "browser-profile"),
    sdkHomeDir: path.join(dataDir, "sdk-home"),
    chatgptAuthPath: path.join(dataDir, "chatgpt.json"),
    openrouterAuthPath: path.join(dataDir, "openrouter.json"),
    modelChoicePath: path.join(dataDir, "model.json"),
    modelKeysPath: path.join(dataDir, "model-keys.json"),
  };
}

function modelConfig(overrides: Partial<Config>, dataDir: string): ModelConfig {
  return {
    agentName: overrides.agentName ?? envString("AGENT_NAME") ?? "Personal agent",
    brain: overrides.brain ?? envEnum("BRAIN", BRAINS, "auto"),
    anthropicApiKey: overrides.anthropicApiKey ?? envSecret("ANTHROPIC_API_KEY"),
    claudeOauthToken: overrides.claudeOauthToken ?? envSecret("CLAUDE_CODE_OAUTH_TOKEN"),
    anthropicModel: overrides.anthropicModel ?? envString("ANTHROPIC_MODEL") ?? "claude-sonnet-5-5",
    anthropicBaseUrl: overrides.anthropicBaseUrl ?? envString("ANTHROPIC_BASE_URL") ?? ANTHROPIC_API,
    openaiAuth: overrides.openaiAuth ?? envEnum("OPENAI_AUTH", OPENAI_AUTHS, "api-key"),
    openaiApiKey: overrides.openaiApiKey ?? envSecret("OPENAI_API_KEY"),
    openaiModel: overrides.openaiModel ?? envString("OPENAI_MODEL") ?? "gpt-5.5",
    openaiBaseUrl: overrides.openaiBaseUrl ?? envString("OPENAI_BASE_URL") ?? OPENAI_API,
    geminiApiKey: overrides.geminiApiKey ?? envSecret("GEMINI_API_KEY") ?? envSecret("GOOGLE_API_KEY"),
    geminiModel: overrides.geminiModel ?? envString("GEMINI_MODEL") ?? "gemini-3.8-flash",
    geminiBaseUrl: overrides.geminiBaseUrl ?? envString("GEMINI_BASE_URL"),
    openrouterApiKey: overrides.openrouterApiKey ?? envSecret("OPENROUTER_API_KEY"),
    openrouterModel: overrides.openrouterModel ?? envString("OPENROUTER_MODEL") ?? "anthropic/claude-sonnet-5.5",
    engine: overrides.engine ?? envEnum("ENGINE", ENGINES, "native"),
    brainFallback: overrides.brainFallback ?? envBrainList("BRAIN_FALLBACK"),
    maxBudgetUsdPerRun: overrides.maxBudgetUsdPerRun ?? envBudget("MAX_BUDGET_USD_PER_RUN", 2),
    compactWithModel: overrides.compactWithModel ?? true,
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
    minFollowupSeconds: overrides.minFollowupSeconds ?? 60,
    maxActiveFollowups: overrides.maxActiveFollowups ?? 20,
    retentionDays: overrides.retentionDays ?? envInt("RETENTION_DAYS", 0),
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
    deliveryTimeoutMs: overrides.deliveryTimeoutMs ?? 10_000,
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
    executorSocket: overrides.executorSocket ?? envString("EXECUTOR_SOCKET") ?? "/run/aoa-executor/command.sock",
    dockerImage: overrides.dockerImage ?? envString("SANDBOX_DOCKER_IMAGE") ?? "alpine:3.22",
    sandboxNetwork: overrides.sandboxNetwork ?? envBool("SANDBOX_NETWORK", false),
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

/** Parse "9-18" or "22-6" into an hour range. Start is 0-23, end is 1-24 and differs from start. */
export function parseHourRange(raw: string): HourRange {
  const match = raw.trim().match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  const [, rawStart, rawEnd] = match ?? [];
  if (rawStart === undefined || rawEnd === undefined) throw new Error(`OUTREACH_HOURS must look like 9-18, got ${raw}`);
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (start > 23 || end > 24 || end < 1 || start === end) {
    throw new Error(`OUTREACH_HOURS must be start 0-23 and end 1-24 with start different from end, got ${raw}`);
  }
  return { start, end };
}

function proactiveConfig(overrides: Partial<Config>): ProactiveConfig {
  return {
    heartbeatCron: overrides.heartbeatCron ?? (envString("HEARTBEAT_CRON")?.trim() || undefined),
    dreamCron: overrides.dreamCron ?? (envString("DREAM_CRON")?.trim() || undefined),
    outreachMaxPerDay: overrides.outreachMaxPerDay ?? envInt("OUTREACH_MAX_PER_DAY", 1),
    outreachHours: overrides.outreachHours ?? parseHourRange(envString("OUTREACH_HOURS") || "9-18"),
    outreachBackoffDays: overrides.outreachBackoffDays ?? 7,
  };
}

/** Parse key=value,key=value as the OTel spec does for headers and resource attributes. */
export function parseKeyValueList(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const item of raw.split(",")) {
    const at = item.indexOf("=");
    if (at <= 0) continue;
    const key = decodeOrRaw(item.slice(0, at).trim());
    const value = decodeOrRaw(item.slice(at + 1).trim());
    if (key) out[key] = value;
  }
  return out;
}

function decodeOrRaw(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The signal URL: the per-signal variable as given, else the base endpoint plus /v1/<signal>. */
function otlpSignalUrl(signal: "TRACES" | "METRICS"): string | undefined {
  const specific = envString(`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`)?.trim();
  const base = envString("OTEL_EXPORTER_OTLP_ENDPOINT")?.trim();
  if (specific) return specific;
  if (!base) return undefined;
  return `${base.replace(/\/+$/, "")}/v1/${signal.toLowerCase()}`;
}

function telemetryConfig(overrides: Partial<Config>): TelemetryConfig {
  const langfuseEnabled = overrides.langfuseEnabled ?? envBool("LANGFUSE_ENABLED", true);
  const samplerArg = envString("OTEL_TRACES_SAMPLER_ARG");
  return {
    otelSdkDisabled: overrides.otelSdkDisabled ?? envBool("OTEL_SDK_DISABLED", false),
    otelServiceName: overrides.otelServiceName ?? (envString("OTEL_SERVICE_NAME")?.trim() || "always-on-agents"),
    otelResourceAttributes:
      overrides.otelResourceAttributes ?? parseKeyValueList(envString("OTEL_RESOURCE_ATTRIBUTES")),
    otelTracesEndpoint: "otelTracesEndpoint" in overrides ? overrides.otelTracesEndpoint : otlpSignalUrl("TRACES"),
    otelMetricsEndpoint: "otelMetricsEndpoint" in overrides ? overrides.otelMetricsEndpoint : otlpSignalUrl("METRICS"),
    otelHeaders: overrides.otelHeaders ?? parseKeyValueList(envSecret("OTEL_EXPORTER_OTLP_HEADERS")),
    otelCaptureContent: overrides.otelCaptureContent ?? envBool("OTEL_CAPTURE_CONTENT", false),
    otelTracesSampler:
      overrides.otelTracesSampler ??
      (envString("OTEL_TRACES_SAMPLER")?.trim().toLowerCase() || "parentbased_always_on"),
    otelTracesSamplerArg:
      "otelTracesSamplerArg" in overrides
        ? overrides.otelTracesSamplerArg
        : samplerArg !== undefined && samplerArg.trim() !== ""
          ? Number(samplerArg)
          : undefined,
    otelMetricExportIntervalMs: overrides.otelMetricExportIntervalMs ?? 60_000,
    // Keep inline keys available for redaction even when key file loading is disabled.
    langfuseEnabled,
    langfusePublicKey:
      "langfusePublicKey" in overrides
        ? overrides.langfusePublicKey
        : langfuseEnabled
          ? envSecret("LANGFUSE_PUBLIC_KEY")
          : envString("LANGFUSE_PUBLIC_KEY"),
    langfuseSecretKey:
      "langfuseSecretKey" in overrides
        ? overrides.langfuseSecretKey
        : langfuseEnabled
          ? envSecret("LANGFUSE_SECRET_KEY")
          : envString("LANGFUSE_SECRET_KEY"),
    langfuseProjectId:
      "langfuseProjectId" in overrides
        ? overrides.langfuseProjectId
        : envString("LANGFUSE_PROJECT_ID")?.trim() || undefined,
    langfuseBaseUrl:
      overrides.langfuseBaseUrl ?? (envString("LANGFUSE_BASE_URL")?.trim() || "https://cloud.langfuse.com"),
    langfuseCaptureContent: overrides.langfuseCaptureContent ?? envBool("LANGFUSE_CAPTURE_CONTENT", false),
    langfuseEnvironment:
      "langfuseEnvironment" in overrides
        ? overrides.langfuseEnvironment
        : envString("LANGFUSE_ENVIRONMENT")?.trim() || undefined,
    langfuseRelease: overrides.langfuseRelease,
    langfuseIngestionVersion: "langfuseIngestionVersion" in overrides ? overrides.langfuseIngestionVersion : "4",
    telemetryMaxContentChars: overrides.telemetryMaxContentChars ?? 8_000,
    telemetryCaptureUntrusted: overrides.telemetryCaptureUntrusted ?? envBool("TELEMETRY_CAPTURE_UNTRUSTED", false),
    telemetryRedactPii: overrides.telemetryRedactPii ?? envBool("TELEMETRY_REDACT_PII", true),
    telemetryRedactPatternsFile:
      "telemetryRedactPatternsFile" in overrides
        ? overrides.telemetryRedactPatternsFile
        : envString("TELEMETRY_REDACT_PATTERNS_FILE")?.trim() || undefined,
    traceUrlTemplate:
      "traceUrlTemplate" in overrides
        ? overrides.traceUrlTemplate
        : envString("TRACE_URL_TEMPLATE")?.trim() || undefined,
  };
}

function assertHttpUrl(name: string, value: string | undefined): void {
  if (value === undefined) return;
  let url: URL;
  try {
    url = new URL(value.replace("{traceId}", "0"));
  } catch {
    throw new Error(`${name} must be an http(s) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`${name} must be an http(s) URL, starting with http:// or https://`);
  if (url.username || url.password) throw new Error(`${name} must not carry credentials; use headers or keys`);
}

function assertTelemetry(config: Config): void {
  assertHttpUrl("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", config.otelTracesEndpoint);
  assertHttpUrl("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", config.otelMetricsEndpoint);
  assertHttpUrl("TRACE_URL_TEMPLATE", config.traceUrlTemplate);
  if (config.traceUrlTemplate && !config.traceUrlTemplate.includes("{traceId}")) {
    throw new Error("TRACE_URL_TEMPLATE must contain {traceId}");
  }
  if (config.langfuseEnabled) {
    assertHttpUrl("LANGFUSE_BASE_URL", config.langfuseBaseUrl);
    if ((config.langfusePublicKey || config.langfuseProjectId) && !config.langfuseSecretKey) {
      throw new Error("LANGFUSE_SECRET_KEY is required when LANGFUSE_PUBLIC_KEY or LANGFUSE_PROJECT_ID is set");
    }
    if (config.langfuseSecretKey && !config.langfusePublicKey && !config.langfuseProjectId) {
      throw new Error("Set LANGFUSE_PUBLIC_KEY (or LANGFUSE_PROJECT_ID) with LANGFUSE_SECRET_KEY");
    }
  }
  if (
    !Number.isSafeInteger(config.telemetryMaxContentChars) ||
    config.telemetryMaxContentChars < 100 ||
    config.telemetryMaxContentChars > 1_000_000
  ) {
    throw new Error("telemetryMaxContentChars must be from 100 to 1000000");
  }
  if (!Number.isSafeInteger(config.otelMetricExportIntervalMs) || config.otelMetricExportIntervalMs < 1000) {
    throw new Error("otelMetricExportIntervalMs must be at least 1000 ms");
  }
  const arg = config.otelTracesSamplerArg;
  if (arg !== undefined && !(arg >= 0 && arg <= 1)) throw new Error("OTEL_TRACES_SAMPLER_ARG must be from 0 to 1");
  const samplers = [
    "always_on",
    "always_off",
    "traceidratio",
    "parentbased_always_on",
    "parentbased_always_off",
    "parentbased_traceidratio",
  ];
  if (!samplers.includes(config.otelTracesSampler))
    throw new Error(`Unknown OTEL_TRACES_SAMPLER value: ${config.otelTracesSampler}`);
}

/** Unknown zones count as UTC without a word, so every routine would run at the wrong hour. */
function assertTimeZone(): void {
  const zone = envString("TZ")?.trim();
  if (!zone || zone.startsWith(":") || new Intl.DateTimeFormat().resolvedOptions().timeZone !== "UTC") return;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    throw new Error(`TZ: "${zone}" is not a known time zone; use a name such as Australia/Sydney or UTC`);
  }
}

/** The Claude Agent SDK runs Claude and nothing else. A caller that passes brain: "mock" replaces the SDK too. */
function assertEngine(config: Config, overrides: Partial<Config>): void {
  if (config.engine !== "claude-agent-sdk" || overrides.brain === "mock") return;
  if (config.brain !== "auto" && config.brain !== "anthropic") {
    throw new Error(
      `ENGINE=claude-agent-sdk runs Claude only, so BRAIN=${config.brain} has no effect. Set BRAIN=anthropic, or ENGINE=native`,
    );
  }
  if (!config.anthropicApiKey && !config.claudeOauthToken) {
    throw new Error(
      "ENGINE=claude-agent-sdk needs ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN for a Claude subscription. Set one, or use ENGINE=native",
    );
  }
  if (config.claudeOauthToken)
    assertOwnHost("CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", config.anthropicBaseUrl, ANTHROPIC_API);
}

/** Why these settings cannot run together, for a provider chosen while the agent runs. */
export function assertRunnable(config: Config): void {
  assertEngine(config, {});
  assertPlanHost(config);
  if (config.sandbox === "docker" && config.engine !== "native")
    throw new Error("SANDBOX=docker requires ENGINE=native");
}

/** A plan's tokens go to OpenAI and nowhere else. */
function assertPlanHost(config: Pick<Config, "openaiAuth" | "openaiBaseUrl">): void {
  if (config.openaiAuth === "chatgpt")
    assertOwnHost("OPENAI_AUTH=chatgpt", "OPENAI_BASE_URL", config.openaiBaseUrl, OPENAI_API);
}

/** A subscription's token opens the whole plan, so it goes to the provider that issued it and to no gateway. */
function assertOwnHost(credential: string, name: string, value: string, own: string): void {
  if (value.replace(/\/+$/, "") === own) return;
  throw new Error(`${credential} works only with ${own}, and ${name} is ${value}. Remove ${name}, or use an API key`);
}

function inside(child: string, parent: string): boolean {
  return child === parent || parent === path.sep || child.startsWith(parent + path.sep);
}

/** Where a path leads once its links are followed: a mount in the sandbox follows them too. */
function realPath(target: string): string {
  if (existsSync(target)) return realpathSync(target);
  const parent = path.dirname(target);
  return parent === target ? target : path.join(realPath(parent), path.basename(target));
}

/** The files that hold the runtime's own secrets: each NAME_FILE of a secret, and the settings file. */
function secretFiles(): Map<string, string> {
  const files = new Map<string, string>();
  for (const [name, { secret }] of SETTINGS) {
    const file = secret ? envPath(`${name}_FILE`) : undefined;
    if (file) files.set(`${name}_FILE`, file);
  }
  const { AOA_ENV_FILE: settings } = process.env;
  if (settings && settings !== "none") files.set("AOA_ENV_FILE", path.resolve(settings));
  return files;
}

function assertPaths(config: Config): void {
  const data = realPath(config.dataDir);
  const workspace = realPath(config.workspaceDir);
  if (inside(workspace, data) || inside(data, workspace)) {
    throw new Error("WORKSPACE_DIR and DATA_DIR must not contain each other");
  }
  for (const root of config.readRoots) {
    if (inside(data, realPath(root))) throw new Error(`FS_READ_ROOTS entry ${root} would expose DATA_DIR to the agent`);
  }
  for (const hidden of config.sandboxHidePaths) {
    if (inside(workspace, realPath(hidden))) {
      throw new Error(
        `WORKSPACE_DIR ${config.workspaceDir} is inside ${hidden}, which is hidden from the agent, so it could use no file. Move the workspace, or take the path out of SANDBOX_HIDE_PATHS`,
      );
    }
  }
  // The agent could replace these, or open them as the service user.
  for (const [name, file] of [
    ...secretFiles(),
    ["SOCKET_PATH", config.socketPath],
    ["TAILSCALE_SERVE_SOCKET", config.tailscaleServeSocket],
  ] as const) {
    if (file && inside(realPath(path.resolve(file)), workspace))
      throw new Error(`${name} is in WORKSPACE_DIR, where the agent can change it; move it elsewhere`);
  }
  if (
    config.socketPath &&
    config.tailscaleServeSocket &&
    path.resolve(config.socketPath) === path.resolve(config.tailscaleServeSocket)
  ) {
    throw new Error(
      "SOCKET_PATH and TAILSCALE_SERVE_SOCKET must be different files; most installations need only TAILSCALE_SERVE_SOCKET",
    );
  }
  const copies = config.backupCopyDir === undefined ? undefined : realPath(config.backupCopyDir);
  if (copies !== undefined && [workspace, data].some((dir) => inside(copies, dir) || inside(dir, copies))) {
    throw new Error("BACKUP_COPY_DIR must be outside WORKSPACE_DIR and DATA_DIR");
  }
}

function assertServices(config: Config): void {
  assertHttpUrl("ANTHROPIC_BASE_URL", config.anthropicBaseUrl);
  assertHttpUrl("OPENAI_BASE_URL", config.openaiBaseUrl);
  assertPlanHost(config);
  assertHttpUrl("GEMINI_BASE_URL", config.geminiBaseUrl);
  assertHttpUrl("AGENTMAIL_BASE_URL", config.agentmailBaseUrl);
}

function assertConfig(config: Config, overrides: Partial<Config>): void {
  assertTelemetry(config);
  assertTimeZone();
  assertEngine(config, overrides);
  assertPaths(config);
  assertServices(config);
  if (config.sandbox === "docker") {
    if (!path.isAbsolute(config.executorSocket)) throw new Error("EXECUTOR_SOCKET must be absolute");
    if (config.engine !== "native") throw new Error("SANDBOX=docker requires ENGINE=native");
    if (config.sandboxNetwork) throw new Error("SANDBOX=docker requires SANDBOX_NETWORK=false");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(config.dockerImage)) throw new Error("Invalid SANDBOX_DOCKER_IMAGE");
  }
  for (const limit of [config.commandTimeoutMs, config.maxToolOutputBytes]) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 2147483647)
      throw new Error("Invalid command timeout or output limit");
  }
  if (!Number.isSafeInteger(config.port) || config.port < 0 || config.port > 65535)
    throw new Error("PORT must be from 0 to 65535");
  if (config.searxngUrl !== undefined && !/^https?:\/\//.test(config.searxngUrl))
    throw new Error("SEARXNG_URL must be an http or https URL");
  if (Boolean(config.agentmailApiKey) !== Boolean(config.agentmailInboxId)) {
    throw new Error("Set both AGENTMAIL_API_KEY and AGENTMAIL_INBOX_ID to use email, or neither");
  }
  if (!Number.isSafeInteger(config.agentmailPollSeconds) || config.agentmailPollSeconds < 10) {
    throw new Error("agentmailPollSeconds must be at least 10");
  }
  if (config.discordBotToken && config.discordAllowedUserIds.length === 0) {
    throw new Error("DISCORD_ALLOWED_USER_IDS is required when DISCORD_BOT_TOKEN is set");
  }
  for (const value of [config.workerConcurrency, config.subagentConcurrency]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
      throw new Error("Concurrency settings must be from 1 to 64");
    }
  }
  if (
    !Number.isSafeInteger(config.verifyRepairRounds) ||
    config.verifyRepairRounds < 0 ||
    config.verifyRepairRounds > 10
  ) {
    throw new Error("verifyRepairRounds must be from 0 to 10");
  }
  if (!Number.isSafeInteger(config.stallRepeatLimit) || config.stallRepeatLimit < 0) {
    throw new Error("stallRepeatLimit must be 0 or more");
  }
  for (const [name, cron] of [
    ["HEARTBEAT_CRON", config.heartbeatCron],
    ["DREAM_CRON", config.dreamCron],
  ] as const) {
    if (!cron) continue;
    try {
      nextCronTime(cron, new Date());
    } catch (error) {
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (
    !Number.isSafeInteger(config.outreachMaxPerDay) ||
    config.outreachMaxPerDay < 0 ||
    config.outreachMaxPerDay > 24
  ) {
    throw new Error("OUTREACH_MAX_PER_DAY must be from 0 to 24");
  }
  if (!(config.outreachBackoffDays >= 0) || config.outreachBackoffDays > 365) {
    throw new Error("outreachBackoffDays must be from 0 to 365");
  }
  parseHourRange(`${config.outreachHours.start}-${config.outreachHours.end}`);
  if (!config.approvalSecret.trim()) throw new Error("APPROVAL_SECRET cannot be empty");
  if (config.approvalSecret === config.webhookSecret) {
    throw new Error(
      "APPROVAL_SECRET and WEBHOOK_SECRET must differ: whoever signs events could approve tool calls. Make a new one with: openssl rand -hex 32",
    );
  }
  if (!Number.isSafeInteger(config.discordRateLimitPerMinute) || config.discordRateLimitPerMinute < 1) {
    throw new Error("discordRateLimitPerMinute must be 1 or more");
  }
  proxyList(config.trustedProxies);
  if (config.publicOrigin !== undefined) {
    if (
      !URL.canParse(config.publicOrigin) ||
      new URL(config.publicOrigin).origin !== config.publicOrigin ||
      !config.publicOrigin.startsWith("https://")
    ) {
      throw new Error("PUBLIC_ORIGIN must be an https origin with no path, such as https://agent.example.com");
    }
    if (config.trustedProxies.length === 0) {
      throw new Error(
        "PUBLIC_ORIGIN needs TRUSTED_PROXIES: the address your reverse proxy connects from, such as 127.0.0.1",
      );
    }
  }
  if (isWildcardHost(config.host) && !config.allowPublicBind && !config.dockerLoopback && !runningInContainer()) {
    throw new Error(
      `HOST=${config.host} listens on every interface. Use HOST=127.0.0.1 with Tailscale Serve, HOST=tailscale, ` +
        "or set ALLOW_PUBLIC_BIND=true if a firewall guards this port (see docs/setup/remote-access.md)",
    );
  }
  if (
    !isLoopbackHost(config.host) &&
    ((!overrides.approvalSecret && !envSecret("APPROVAL_SECRET")) ||
      config.approvalSecret.length < 24 ||
      !config.webhookSecret)
  ) {
    throw new Error(
      "Non-loopback HTTP requires explicit APPROVAL_SECRET and WEBHOOK_SECRET, the first with 24 characters or more. Make each with: openssl rand -hex 32",
    );
  }
  if ((config.publicOrigin || config.tailscaleServeSocket) && config.approvalSecret.length < 24) {
    throw new Error(
      "APPROVAL_SECRET needs at least 24 characters when the control UI is reachable from other machines",
    );
  }
  for (const value of [
    config.maxWallMsPerRun,
    config.leaseTtlMs,
    config.deliveryTimeoutMs,
    config.workerIdleMs,
    config.schedulerIntervalMs,
    config.dispatcherIntervalMs,
  ]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
      throw new Error("Runtime timeouts and intervals must be positive 32-bit integers");
    }
  }
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const { dataDir, workspaceDir } = resolveDirs(overrides);
  const config: Config = {
    ...pathsConfig(overrides, dataDir, workspaceDir),
    ...modelConfig(overrides, dataDir),
    ...limitsConfig(overrides),
    ...httpConfig(overrides),
    ...workerConfig(overrides),
    ...sandboxConfig(overrides),
    ...gatewayConfig(overrides),
    ...proactiveConfig(overrides),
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
