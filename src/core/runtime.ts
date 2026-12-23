import { setTimeout as delay } from "node:timers/promises";
import type { Server } from "node:http";
import { loadConfig, type Config } from "./config.js";
import { openDb, type Db } from "./db.js";
import { ensureMemoryLayout } from "../memory/store.js";
import { createBrainResolver, currentBrain } from "../agent/brains/factory.js";
import { ModelSignIns } from "../agent/brains/sign-ins.js";
import { brainLabel } from "../agent/brains/label.js";
import type { Brain } from "../agent/types.js";
import { createIngressServer } from "../http/server.js";
import { runWorker } from "../worker/worker.js";
import { runScheduler } from "../timers/scheduler.js";
import { createWebhookDelivery, runDispatcher, type DeliverFn } from "../outbox/dispatcher.js";
import { bindSealing } from "../vault/seal.js";
import { expireDeferredCalls, hasPendingHandover } from "../permissions/defer.js";
import { WakeBus } from "../worker/wake.js";
import { runAgent } from "../agent/loop.js";
import { type RunServices } from "../agent/run.js";
import { runSdkAgent } from "../agent/sdk-engine.js";
import { sdkSandboxProblem } from "../agent/sdk/process.js";
import { loadAgents } from "../agent/custom-agents.js";
import { pruneHistory } from "../ops/retention.js";
import {
  createChatAdapters,
  createConnectors,
  routeDelivery,
  type ChatAdapter,
  type Connector,
} from "../gateway/index.js";
import { loadMcpConfig, McpManager } from "../tools/mcp.js";
import { BrowserManager } from "../tools/browser.js";
import { PluginHost } from "../plugins/host.js";
import type { Plugin } from "../plugins/types.js";
import { DEFAULT_POLICY, loadPolicy } from "../policy/policy.js";
import { checkDocker, probeBwrap, resolveSandbox } from "../tools/sandbox.js";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { sweepAbandonedJobs } from "../tools/workspace.js";
import { enqueueOutbox } from "../outbox/store.js";
import { LiveBus } from "../ops/live.js";
import { ChangeWatcher } from "../ops/changes.js";
import { createTailscaleClient, type TailscaleClient } from "../ops/tailscale.js";
import { SecretBroker } from "../secrets/broker.js";
import { revealVault } from "../vault/store.js";
import { releaseExpiredHolds } from "../wallet/ledger.js";
import { loadSecretCatalog, type SecretCatalog } from "../secrets/catalog.js";
import { createOnePasswordResolver, takeServiceAccountToken, type SecretResolver } from "../secrets/onepassword.js";
import { errorMessage } from "../util/errors.js";
import { ensureRoutine } from "../timers/routines.js";
import { HEARTBEAT_INSTRUCTION, HEARTBEAT_ROUTINE } from "../timers/heartbeat.js";
import { DREAM_INSTRUCTION } from "../memory/dream.js";
import { observeRuntime } from "../ops/telemetry/metrics.js";
import { configureTelemetry, logContentRules } from "../ops/telemetry/state.js";
import { Health } from "../ops/health.js";
import { SystemMonitor } from "../ops/system.js";
import { runBackups } from "../ops/auto-backup.js";
import { gatherExposure } from "../ops/exposure.js";
import { readRuntimeGauges } from "../ops/metrics.js";
import { log } from "../ops/log.js";

export interface Runtime {
  config: Config;
  db: Db;
  brain: Brain;
  wake: WakeBus;
  adapters: ChatAdapter[];
  /** Third-party connectors such as email: untrusted inbound, approved sends outbound. */
  connectors: Connector[];
  /** Live run progress, streamed to the control UI. */
  live: LiveBus;
  /** tailscaled LocalAPI client, when Tailscale access is configured. */
  tailscale: TailscaleClient | undefined;
  /** Secrets from DATA_DIR/secrets.json, used for the agent without showing it the values. */
  secrets: SecretBroker;
  /** Plugins from DATA_DIR/plugins.json. */
  plugins: PluginHost;
  /** Loop heartbeats behind GET /ready. */
  health: Health;
  services(): RunServices;
  startHttp(): Server;
  runOnce(): Promise<void>;
  startAll(signal?: AbortSignal): Promise<void>;
  /**
   * Closes the database at once; the promise settles when MCP servers and the
   * browser have shut down and telemetry has flushed (bounded to a few seconds).
   */
  close(): Promise<void>;
}

export function createRuntime(
  opts: {
    config?: Partial<Config>;
    brain?: Brain;
    deliver?: DeliverFn;
    adapters?: ChatAdapter[];
    connectors?: Connector[];
    /** Used in place of a built-in or file plugin of the same name. */
    plugins?: readonly Plugin[];
    tailscale?: TailscaleClient;
    /** Resolves op:// references; defaults to the 1Password SDK when a service account token is set. */
    resolveSecret?: SecretResolver;
  } = {},
): Runtime {
  const config = loadConfig(opts.config ?? {});
  ensureMemoryLayout(config.memoryDir);
  const brainFor = createBrainResolver(config, opts.brain);
  // Built now, so a missing key stops the start and not the first run.
  brainFor();
  const brain = opts.brain ?? currentBrain(brainFor);
  const db = openDb(config.dbPath);
  bindSealing(db, config);
  const wake = new WakeBus();
  // Taken before anything starts a child process, so none can inherit the token.
  const opToken = takeServiceAccountToken();
  const resolveOp = opts.resolveSecret ?? (opToken ? createOnePasswordResolver(opToken) : undefined);
  const secrets = new SecretBroker({
    ...(resolveOp ? { resolveOp } : {}),
    resolveVault: (name) => revealVault(db, config, name, { kind: "secret" }),
    cacheMs: config.secretsCacheSeconds * 1000,
  });
  // Spans carry content only after the broker redacts it; disabled telemetry is a no-op.
  const telemetry = configureTelemetry(config, { redact: (text) => secrets.redact(text) });
  let dbOpen = true;
  observeRuntime(() => {
    if (!dbOpen) throw new Error("database closed");
    return readRuntimeGauges(db, config);
  });
  const health = new Health();
  const adapters = opts.adapters ?? createChatAdapters({ db, config, onEvent: () => wake.signal() });
  const plugins = new PluginHost({
    db,
    config,
    secrets,
    onEvent: () => wake.signal(),
    ...(opts.plugins ? { plugins: opts.plugins } : {}),
  });
  const connectors = opts.connectors ?? createConnectors({ db, config, onEvent: () => wake.signal() });
  const email = connectors.find((connector) => connector.readAttachment !== undefined);
  const webhook = config.deliveryWebhookUrl ? createWebhookDelivery(config.deliveryWebhookUrl) : undefined;
  const deliver =
    opts.deliver ?? routeDelivery({ chat: adapters[0], webhook, connectors: [...connectors, ...plugins.connectors()] });
  const mcpConfig = loadMcpConfig(config.mcpConfigPath);
  const mcp = Object.keys(mcpConfig.servers).length > 0 ? new McpManager(mcpConfig) : undefined;
  const browser = config.browser
    ? new BrowserManager(config, { keepOpen: (key) => hasPendingHandover(db, key) })
    : undefined;
  const live = new LiveBus();
  const changes = new ChangeWatcher(db, config);
  const usesTailscale =
    config.tailscaleUsers.length > 0 ||
    Boolean(config.tailscaleHostname) ||
    Boolean(config.tailscaleServeSocket) ||
    config.host === "tailscale";
  const tailscale = opts.tailscale ?? (usesTailscale ? createTailscaleClient(config.tailscaleSocket) : undefined);
  const system = new SystemMonitor();
  const signIns = new ModelSignIns(config);
  const ingress = (serveListener = false) =>
    createIngressServer({
      db,
      config,
      onEvent: () => wake.signal(),
      live,
      changes,
      serveListener,
      secrets,
      health,
      system,
      plugins,
      signIns,
      ...(browser ? { browser } : {}),
      ...(tailscale ? { tailscale } : {}),
    });
  // Policy and agent files are re-read per batch, so edits apply without a restart. A broken
  // policy.json keeps the last good copy; a broken agent file leaves out that agent alone.
  let lastPolicy = DEFAULT_POLICY;
  /** Agent files not in use, as last logged: they are read before every batch. */
  let agentProblems = "";
  let lastSecrets: SecretCatalog = new Map();
  /** Set once the service has loaded every secret for redaction; one-off commands do not. */
  let secretsWarmed = false;
  const loadSecrets = (): SecretCatalog => {
    let problems: readonly string[];
    try {
      const loaded = loadSecretCatalog(config.secretsPath);
      lastSecrets = loaded.catalog;
      problems = loaded.problems;
    } catch (error) {
      problems = [`${errorMessage(error)}; keeping the previous copy`];
    }
    // Read before every batch, so say it once per change rather than each time.
    if (problems.length > 0 && problems.join() !== secrets.problems.join()) {
      log.error("runtime.reload_failed", {
        file: "secrets.json",
        message: "some of secrets.json is not in use",
        error: problems.join("; "),
      });
    }
    secrets.problems = problems;
    secrets.setCatalog(lastSecrets);
    if (secretsWarmed) void secrets.warmMissing();
    return lastSecrets;
  };
  const reload = <T>(label: string, load: () => T, fallback: T): T => {
    try {
      return load();
    } catch (error) {
      log.error("runtime.reload_failed", {
        file: label,
        message: `${label} could not be loaded; keeping the previous copy`,
        error: errorMessage(error),
      });
      return fallback;
    }
  };
  const services = (): RunServices => {
    lastPolicy = reload("policy.json", () => loadPolicy(config.policyPath), lastPolicy);
    const problems: string[] = [];
    const agents = loadAgents(config.agentsDir, (file, error) => {
      problems.push(`${file}: ${errorMessage(error)}`);
    });
    if (problems.length > 0 && problems.join("; ") !== agentProblems) {
      log.error("runtime.reload_failed", {
        file: "agents",
        message: "some agent files are not in use",
        error: problems.join("; "),
      });
    }
    agentProblems = problems.join("; ");
    loadSecrets();
    return {
      policy: lastPolicy,
      agents,
      brainFor,
      ...(mcp ? { mcp } : {}),
      ...(plugins.size > 0 ? { plugins } : {}),
      ...(browser ? { browser } : {}),
      ...(email?.readAttachment ? { readAttachment: email.readAttachment } : {}),
      live,
      secrets,
    };
  };
  /** Before the first run there is no last good copy, and the built-in policy may allow what the operator's denies. */
  const requirePolicy = (): void => {
    try {
      lastPolicy = loadPolicy(config.policyPath);
    } catch (error) {
      throw new Error(
        `${config.policyPath} could not be loaded, so the agent does not start without your rules: ${errorMessage(error)}`,
      );
    }
  };
  // Asked for each run: the operator can change the engine while the agent runs.
  const runner: typeof runAgent = (run) => (config.engine === "claude-agent-sdk" ? runSdkAgent(run) : runAgent(run));

  const label = brainLabel(config);

  return {
    config,
    db,
    brain,
    wake,
    adapters,
    connectors,
    live,
    tailscale,
    secrets,
    plugins,
    health,
    services,
    startHttp() {
      return ingress();
    },
    async runOnce() {
      requirePolicy();
      await checkDocker(config);
      provisionRoutines(db, config);
      expireDeferredCalls(db);
      releaseExpiredHolds(db);
      await runScheduler({ db, config, once: true });
      await runWorker({ db, config, brain, once: true, wake, services, runner });
      await runDispatcher({ db, config, deliver, once: true });
    },
    async startAll(signal) {
      requirePolicy();
      const sandbox = resolveSandbox(config);
      const sandboxProblem = sdkSandboxProblem(config, sandbox);
      if (sandboxProblem !== undefined) throw new Error(sandboxProblem);
      await checkDocker(config, signal);
      for (const item of provisionRoutines(db, config)) {
        if (item.change !== "unchanged") log.info("routine.provisioned", { ...item });
      }
      if (tailscale) await resolveTailnet(config, tailscale);
      if (config.socketPath && (await socketAnswers(config.socketPath))) {
        throw new Error(`another process is already listening on ${config.socketPath}`);
      }
      const server = ingress();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        const done = () => {
          server.off("error", reject);
          resolve();
        };
        const socketPath = config.socketPath;
        if (socketPath) {
          if (existsSync(socketPath)) unlinkSync(socketPath);
          server.listen(socketPath, () => {
            chmodSync(socketPath, 0o600);
            done();
          });
        } else {
          server.listen(config.port, config.host, done);
        }
      });
      const serveSocket = config.tailscaleServeSocket;
      const serveServer = serveSocket ? ingress(true) : undefined;
      if (serveServer && serveSocket) {
        const socket = serveSocket;
        await new Promise<void>((resolve, reject) => {
          serveServer.once("error", reject);
          if (existsSync(socket)) unlinkSync(socket);
          serveServer.listen(socket, () => {
            // Only root (tailscaled) may connect: not the agent, its commands or MCP servers.
            chmodSync(socket, 0o000);
            serveServer.off("error", reject);
            resolve();
          });
        });
      }
      log.info("runtime.listening", {
        ...(config.socketPath ? { socket: config.socketPath } : { host: config.host, port: config.port }),
        engine: config.engine,
        brain: label.brain,
        model: label.model,
        sandbox,
        workspace: config.workspaceDir,
        chat: adapters.map((adapter) => adapter.name),
        connectors: connectors.map((connector) => connector.name),
        mcp: mcp?.serverNames ?? [],
        plugins: plugins.names,
        ...(tailscale
          ? {
              tailscale: {
                hostname: config.tailscaleHostname ?? null,
                users: config.tailscaleUsers,
                url: config.tailscaleHostname ? `https://${config.tailscaleHostname}/ui` : null,
                serveSocket: config.tailscaleServeSocket ?? null,
              },
            }
          : {}),
        telemetry: telemetry.enabled,
      });
      logContentRules(config);
      void gatherExposure(config, tailscale).then((report) => {
        for (const finding of report.findings.filter((item) => item.severity !== "info")) {
          log.warn("exposure.finding", {
            id: finding.id,
            severity: finding.severity,
            message: finding.message,
            ...(finding.fix ? { fix: finding.fix } : {}),
          });
        }
      });
      if (sandbox === "none") {
        log.warn("runtime.warning", {
          message:
            `${sandboxOffReason(config)}: run_command and Bash always require approval. ` +
            "Install bubblewrap to sandbox commands; inside a container or sandbox see docs/setup/sandboxes.md.",
        });
      }

      // Fetch every secret once so output redaction knows the values from the start.
      const catalog = loadSecrets();
      secretsWarmed = true;
      if (catalog.size > 0) {
        void secrets.warm().then((errors) => {
          log.info("secrets.ready", {
            count: secrets.size,
            onePassword: secrets.onePassword,
            ...(errors.length ? { unavailable: errors.map((error) => error.slice(0, 200)) } : {}),
          });
        });
      }

      const shutdown = new AbortController();
      const serviceSignal = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
      health.expect("worker", "scheduler", "dispatcher");
      const jobs = [
        runWorker({ db, config, brain, signal: serviceSignal, wake, services, health, runner }),
        ...[...adapters, ...connectors].map((adapter) => adapter.start(serviceSignal)),
        plugins.start(serviceSignal),
        runScheduler({ db, config, signal: serviceSignal, onFire: () => wake.signal(), health }),
        runDispatcher({ db, config, deliver, signal: serviceSignal, health }),
        sweepApprovals(db, config, serviceSignal),
        runBackups({ db, config, signal: serviceSignal }),
      ];
      try {
        await Promise.all(jobs);
      } finally {
        shutdown.abort();
        const closed = [server, serveServer]
          .filter((item): item is Server => Boolean(item))
          .map((item) => {
            const done = new Promise<void>((resolve) => item.close(() => resolve()));
            item.closeAllConnections();
            return done;
          });
        await Promise.allSettled([...jobs, ...closed]);
      }
    },
    async close() {
      system.close();
      signIns.close();
      changes.close();
      dbOpen = false;
      db.close();
      await Promise.allSettled([mcp?.close(), browser?.close(), telemetry.shutdown(5_000)]);
    },
  };
}

/**
 * Create or update the routines that code owns from HEARTBEAT_CRON and
 * DREAM_CRON. An unset variable leaves an existing routine alone, since the
 * operator may have enabled it with the CLI. Safe to call on every start.
 */
export function provisionRoutines(db: Db, config: Config): Array<{ name: string; cron: string; change: string }> {
  const wanted = [
    { name: HEARTBEAT_ROUTINE, cron: config.heartbeatCron, instruction: HEARTBEAT_INSTRUCTION },
    { name: "dream", cron: config.dreamCron, instruction: DREAM_INSTRUCTION },
  ];
  return wanted.flatMap(({ name, cron, instruction }) => {
    if (!cron) return [];
    const { change } = ensureRoutine(db, { name, cron, instruction });
    return [{ name, cron, change }];
  });
}

function sandboxOffReason(config: Config): string {
  if (config.sandbox === "none") return "SANDBOX=none";
  const probe = probeBwrap();
  return probe.ok ? "sandbox off" : probe.reason;
}

/** Whether a live process listens on a Unix socket, rather than a crashed one having left the file. */
function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function reportAbandonedJobs(db: Db, config: Config): void {
  try {
    for (const dir of sweepAbandonedJobs(config)) {
      enqueueOutbox(db, {
        channel: "notification",
        body:
          "I was cut off while putting a background job's files into the workspace, so it may hold only some of them. " +
          `The files it replaced or removed are in ${path.join(dir, "old")}. Delete ${dir} once you have checked.`,
        idempotencyKey: `promote-cut-off:${dir}`,
      });
    }
  } catch (error) {
    log.warn("workspace.sweep_failed", { error: errorMessage(error) });
  }
}

async function sweepApprovals(db: Db, config: Config, signal: AbortSignal): Promise<void> {
  let lastPrune = 0;
  while (!signal.aborted) {
    expireDeferredCalls(db);
    releaseExpiredHolds(db);
    if (Date.now() - lastPrune >= 3_600_000) {
      lastPrune = Date.now();
      try {
        const pruned = pruneHistory(db, config);
        if (Object.values(pruned).some((count) => Number(count) > 0)) log.info("retention.pruned", pruned);
        // The rest at the next pass, so runs and requests get their turn in between.
        if (pruned.more) lastPrune = 0;
      } catch (error) {
        log.warn("retention.failed", { error: errorMessage(error) });
      }
      reportAbandonedJobs(db, config);
    }
    await delay(Math.max(config.schedulerIntervalMs, 5_000), undefined, { signal }).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  }
}

/**
 * Fills in HOST=tailscale (this machine's tailnet IPv4) and TAILSCALE_HOSTNAME=auto
 * (its MagicDNS name) from tailscaled, so the Host check accepts the tailnet name.
 */
export async function resolveTailnet(config: Config, tailscale: TailscaleClient): Promise<void> {
  const wantsSelf = config.host === "tailscale" || config.tailscaleHostname === "auto";
  if (!wantsSelf) return;
  const self = await tailscale.self().catch((error: unknown) => {
    throw new Error(`could not reach tailscaled at ${config.tailscaleSocket}: ${errorMessage(error)}`);
  });
  if (!self) throw new Error("tailscaled did not report this machine; is it logged in?");
  if (config.host === "tailscale") {
    const ipv4 = self.ips.find((ip) => ip.includes("."));
    if (!ipv4) throw new Error("this machine has no tailnet IPv4 address");
    config.host = ipv4;
    config.allowedHosts.push(ipv4, `${ipv4}:${config.port}`);
  }
  if (config.tailscaleHostname === "auto") {
    if (!self.dnsName)
      throw new Error("tailscaled reported no MagicDNS name; enable MagicDNS or set TAILSCALE_HOSTNAME");
    config.tailscaleHostname = self.dnsName;
  }
}
