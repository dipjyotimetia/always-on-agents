import type { Server } from "node:http";
import { ActiveRuns } from "../core/active-runs.js";
import { loadConfig, type Config } from "../core/config.js";
import { openDb, type Db } from "../core/db.js";
import { ensureMemoryLayout } from "../memory/store.js";
import { createBrainResolver, currentBrain } from "../agent/brains/factory.js";
import { ModelSignIns } from "../agent/brains/sign-ins.js";
import type { Brain } from "../agent/types.js";
import { createIngressServer } from "../http/server.js";
import { runWorker } from "../worker/worker.js";
import { runScheduler } from "../timers/scheduler.js";
import { createWebhookDelivery, runDispatcher, type DeliverFn } from "../outbox/dispatcher.js";
import { bindSealing } from "../vault/seal.js";
import { expireDeferredCalls, hasPendingHandover } from "../permissions/defer.js";
import { WakeBus } from "../worker/wake.js";
import { runAgent } from "../agent/loop.js";
import type { RunServices } from "../agent/run.js";
import { runSdkAgent } from "../agent/sdk-engine.js";
import { sdkSandboxProblem } from "../agent/sdk/process.js";
import {
  createChatAdapters,
  createConnectors,
  routeDelivery,
  type ChatAdapter,
  type Connector,
} from "../gateway/index.js";
import { forgetLinks } from "../gateway/links.js";
import { closeOldElicitations } from "../mcp/elicitations.js";
import { loadMcpConfig, McpManager } from "../tools/mcp.js";
import { BrowserManager } from "../tools/browser.js";
import { PluginHost } from "../plugins/host.js";
import type { Plugin } from "../plugins/types.js";
import { allowedHostsProblem, checkDocker, resolveSandbox } from "../tools/sandbox.js";
import { LiveBus } from "../ops/live.js";
import { ChangeWatcher } from "../ops/changes.js";
import { createTailscaleClient, type TailscaleClient } from "../ops/tailscale.js";
import { SecretBroker } from "../secrets/broker.js";
import { revealVault } from "../vault/store.js";
import { releaseExpiredHolds } from "../wallet/ledger.js";
import { createOnePasswordResolver, takeServiceAccountToken, type SecretResolver } from "../secrets/onepassword.js";
import { observeRuntime } from "../ops/telemetry/metrics.js";
import { configureTelemetry } from "../ops/telemetry/state.js";
import { Health } from "../ops/health.js";
import { SystemMonitor } from "../ops/system.js";
import { PushAlerts } from "../ops/push.js";
import { ReleaseWatcher } from "../ops/releases.js";
import type { Fetch } from "../ops/update.js";
import { runBackups } from "../ops/auto-backup.js";
import { readRuntimeGauges } from "../ops/metrics.js";
import { NoteMeanings } from "../tools/embeddings.js";
import { log, redactLogs } from "../ops/log.js";

import { keepHouse } from "./housekeeping.js";
import { provisionRoutines } from "../timers/managed.js";
import { closeListeners, openListeners, resolveTailnet } from "./listeners.js";
import { createServiceLoader } from "./services.js";
import { reportStart } from "./startup-report.js";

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
  /** The servers of DATA_DIR/mcp.json and of plugins, when there are any. */
  mcp: McpManager | undefined;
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
    /** Reaches the push services of browsers, in place of the network. */
    pushFetch?: typeof fetch;
    /** Asks GitHub about new releases, in place of the network. */
    releaseFetch?: Fetch;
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
  const activeRuns = new ActiveRuns();
  // Taken before anything starts a child process, so none can inherit the token.
  const opToken = takeServiceAccountToken();
  const resolveOp = opts.resolveSecret ?? (opToken ? createOnePasswordResolver(opToken) : undefined);
  const secrets = new SecretBroker({
    ...(resolveOp ? { resolveOp } : {}),
    resolveVault: (name) => revealVault(db, config, name, { kind: "secret" }),
    cacheMs: config.secretsCacheSeconds * 1000,
  });
  redactLogs((fields) => secrets.redactValue(fields));
  // Spans carry content only after the broker redacts it; disabled telemetry is a no-op.
  const telemetry = configureTelemetry(config, { redact: (text) => secrets.redact(text) });
  let dbOpen = true;
  observeRuntime(() => {
    if (!dbOpen) throw new Error("database closed");
    return readRuntimeGauges(db, config);
  });
  const health = new Health();
  const adapters = opts.adapters ?? createChatAdapters({ db, config, onEvent: () => wake.signal(), activeRuns });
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
  const listed = loadMcpConfig(config.mcpConfigPath).servers;
  const servers = plugins.bundles.withServers(listed);
  const mcp =
    Object.keys(servers).length > 0
      ? new McpManager({ servers }, { redact: (text) => secrets.redact(text), listed: Object.keys(listed) })
      : undefined;
  if (mcp) plugins.bundles.serverProblem = (name) => mcp.problemOf(name);
  const browser = config.browser
    ? new BrowserManager(config, { keepOpen: (key) => hasPendingHandover(db, key) })
    : undefined;
  const live = new LiveBus();
  const changes = new ChangeWatcher(db, config, () => mcp?.revision ?? 0);
  const usesTailscale =
    config.tailscaleUsers.length > 0 ||
    Boolean(config.tailscaleHostname) ||
    Boolean(config.tailscaleServeSocket) ||
    config.host === "tailscale";
  const tailscale = opts.tailscale ?? (usesTailscale ? createTailscaleClient(config.tailscaleSocket) : undefined);
  const system = new SystemMonitor();
  const signIns = new ModelSignIns(config);
  const push = new PushAlerts(config, opts.pushFetch);
  const releases = new ReleaseWatcher(db, config, opts.releaseFetch);
  const ingress = (serveListener = false) =>
    createIngressServer({
      db,
      config,
      onEvent: () => wake.signal(),
      activeRuns,
      live,
      changes,
      serveListener,
      secrets,
      health,
      system,
      plugins,
      signIns,
      push,
      releases,
      ...(mcp ? { localMcp: mcp } : {}),
      ...(browser ? { browser } : {}),
      ...(tailscale ? { tailscale } : {}),
    });
  const meanings = config.embeddingsUrl ? new NoteMeanings(db, config, (text) => secrets.redact(text)) : undefined;
  const { services, requirePolicy, warmSecrets } = createServiceLoader(config, {
    brainFor,
    live,
    secrets,
    ...(mcp ? { mcp } : {}),
    ...(plugins.size > 0 ? { plugins } : {}),
    ...(browser ? { browser } : {}),
    ...(meanings ? { meanings } : {}),
    ...(email?.readAttachment ? { readAttachment: email.readAttachment } : {}),
  });
  // Asked for each run: the operator can change the engine while the agent runs.
  const runner: typeof runAgent = (run) => (config.engine === "claude-agent-sdk" ? runSdkAgent(run) : runAgent(run));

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
    mcp,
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
      await runWorker({ db, config, brain, once: true, wake, services, runner, activeRuns });
      await runDispatcher({ db, config, deliver, once: true });
    },
    async startAll(signal) {
      requirePolicy();
      const sandbox = resolveSandbox(config);
      const sandboxProblem = sdkSandboxProblem(config, sandbox) ?? allowedHostsProblem(config, sandbox);
      if (sandboxProblem !== undefined) throw new Error(sandboxProblem);
      await checkDocker(config, signal);
      for (const item of provisionRoutines(db, config)) {
        if (item.change !== "unchanged") log.info("routine.provisioned", { ...item });
      }
      if (tailscale) await resolveTailnet(config, tailscale);
      const listeners = await openListeners(config, ingress);
      reportStart({
        config,
        sandbox,
        tailscale,
        chat: adapters.map((adapter) => adapter.name),
        connectors: connectors.map((connector) => connector.name),
        mcp: mcp?.serverNames ?? [],
        plugins: plugins.names,
        telemetry: telemetry.enabled,
      });

      // Fetch every secret once so output redaction knows the values from the start.
      const catalog = warmSecrets();
      if (catalog.size > 0) {
        void secrets.warm().then((errors) => {
          log.info("secrets.ready", {
            count: secrets.size,
            onePassword: secrets.onePassword,
            ...(errors.length ? { unavailable: errors.map((error) => error.slice(0, 200)) } : {}),
          });
        });
      }

      // Started now, so that the first message does not wait for them. The Agent SDK starts its own.
      if (config.engine === "native") void mcp?.listTools();

      const shutdown = new AbortController();
      const serviceSignal = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
      forgetLinks(db);
      closeOldElicitations(db);
      health.expect("worker", "scheduler", "dispatcher");
      const jobs = [
        runWorker({ db, config, brain, signal: serviceSignal, wake, services, health, runner, activeRuns }),
        ...[...adapters, ...connectors].map((adapter) => adapter.start(serviceSignal)),
        plugins.start(serviceSignal),
        runScheduler({ db, config, signal: serviceSignal, onFire: () => wake.signal(), health }),
        runDispatcher({ db, config, deliver, signal: serviceSignal, health }),
        keepHouse(db, config, serviceSignal),
        push.watch(db, serviceSignal),
        releases.watch(serviceSignal),
        runBackups({ db, config, signal: serviceSignal }),
      ];
      try {
        await Promise.all(jobs);
      } finally {
        // A loop that failed stops the others too; its error follows in the log.
        log.info("runtime.stopping", { reason: signal?.aborted ? "asked to stop" : "a part of it failed" });
        shutdown.abort();
        await Promise.allSettled([...jobs, closeListeners(listeners)]);
        log.info("runtime.stopped");
      }
    },
    async close() {
      system.close();
      signIns.close();
      changes.close();
      meanings?.close();
      dbOpen = false;
      db.close();
      await Promise.allSettled([mcp?.close(), browser?.close(), telemetry.shutdown(5_000)]);
    },
  };
}
