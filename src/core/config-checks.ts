import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { nextCronTime } from "../util/cron.js";
import { addressList } from "../util/ip.js";
import type { Config } from "./config.js";
import { envPath, envSecret, envString, knownSettings, parseHourRange } from "./env.js";
import { isLoopbackHost, isWildcardHost, runningInContainer } from "./hosts.js";
import { assertProxy } from "./proxy.js";

/** The providers' own addresses, the only ones a subscription's token may go to. */
export const ANTHROPIC_API = "https://api.anthropic.com";
export const OPENAI_API = "https://api.openai.com/v1";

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
export function secretFiles(): Map<string, string> {
  const files = new Map<string, string>();
  for (const [name, { secret }] of knownSettings()) {
    const file = secret ? envPath(`${name}_FILE`) : undefined;
    if (file) files.set(`${name}_FILE`, file);
  }
  const { NIGHTPORTER_ENV_FILE: settings } = process.env;
  if (settings && settings !== "none") files.set("NIGHTPORTER_ENV_FILE", path.resolve(settings));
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
  assertHttpUrl("EMBEDDINGS_URL", config.embeddingsUrl);
  if (Boolean(config.embeddingsUrl) !== Boolean(config.embeddingsModel))
    throw new Error("Set both EMBEDDINGS_URL and EMBEDDINGS_MODEL to search notes by meaning, or neither");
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
}

function assertSandbox(config: Config): void {
  if (config.sandbox === "docker") {
    if (!path.isAbsolute(config.executorSocket)) throw new Error("EXECUTOR_SOCKET must be absolute");
    if (config.engine !== "native") throw new Error("SANDBOX=docker requires ENGINE=native");
    if (config.sandboxNetwork) throw new Error("SANDBOX=docker requires SANDBOX_NETWORK=false");
    if (config.sandboxAllowedHosts.length > 0)
      throw new Error("SANDBOX=docker commands are always offline, so it cannot use SANDBOX_ALLOWED_HOSTS");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(config.dockerImage)) throw new Error("Invalid SANDBOX_DOCKER_IMAGE");
  }
  if (config.sandboxAllowedHosts.length > 0) {
    if (config.sandboxNetwork)
      throw new Error(
        "SANDBOX_NETWORK=true opens every host; leave it false to hold commands to SANDBOX_ALLOWED_HOSTS",
      );
    if (config.sandbox === "none") throw new Error("SANDBOX_ALLOWED_HOSTS needs a sandbox: set SANDBOX=auto or bwrap");
  }
  for (const limit of [config.commandTimeoutMs, config.maxToolOutputBytes]) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 2147483647)
      throw new Error("Invalid command timeout or output limit");
  }
}

function assertLimits(config: Config): void {
  for (const value of [config.workerConcurrency, config.subagentConcurrency]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
      throw new Error("Concurrency settings must be from 1 to 64");
    }
  }
  const reserve = config.operatorReservePercent;
  if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > 90)
    throw new Error("OPERATOR_RESERVE_PERCENT must be from 0 to 90");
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

function assertProactive(config: Config): void {
  for (const [name, cron] of [
    ["HEARTBEAT_CRON", config.heartbeatCron],
    ["LEARN_CRON", config.learnCron],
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
}

/** What a listener that others can reach needs before it may start. */
function assertHttp(config: Config, overrides: Partial<Config>): void {
  if (!Number.isSafeInteger(config.port) || config.port < 0 || config.port > 65535)
    throw new Error("PORT must be from 0 to 65535");
  if (!config.approvalSecret.trim()) throw new Error("APPROVAL_SECRET cannot be empty");
  if (config.approvalSecret === config.webhookSecret) {
    throw new Error(
      "APPROVAL_SECRET and WEBHOOK_SECRET must differ: whoever signs events could approve tool calls. Make a new one with: openssl rand -hex 32",
    );
  }
  if (!Number.isSafeInteger(config.discordRateLimitPerMinute) || config.discordRateLimitPerMinute < 1) {
    throw new Error("discordRateLimitPerMinute must be 1 or more");
  }
  addressList("TRUSTED_PROXIES", config.trustedProxies);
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
}

/** Settings that cannot work, or that would expose the agent, stop startup with what to change. */
export function assertConfig(config: Config, overrides: Partial<Config>): void {
  assertTelemetry(config);
  assertTimeZone();
  assertProxy();
  assertEngine(config, overrides);
  assertPaths(config);
  assertServices(config);
  assertSandbox(config);
  assertLimits(config);
  assertProactive(config);
  assertHttp(config, overrides);
}
