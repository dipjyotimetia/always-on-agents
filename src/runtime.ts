import { setTimeout as delay } from "node:timers/promises";
import type { Server } from "node:http";
import { loadConfig, type Config } from "./config.js";
import { openDb, type Db } from "./db.js";
import { ensureMemoryLayout } from "./memory/store.js";
import { brainLabel, createBrain } from "./agent/factory.js";
import type { Brain } from "./agent/types.js";
import { createIngressServer } from "./http/handler.js";
import { runWorker } from "./worker/worker.js";
import { runScheduler } from "./timers/scheduler.js";
import { createWebhookDelivery, runDispatcher, type DeliverFn } from "./outbox/dispatcher.js";
import { createCredentialStore, type CredentialStore } from "./permissions/proxy.js";
import { expireDeferredCalls } from "./permissions/defer.js";
import { WakeBus } from "./worker/wake.js";
import { createBrainResolver } from "./agent/factory.js";
import type { RunServices } from "./agent/loop.js";
import { runSdkAgent } from "./agent/sdk-engine.js";
import { loadAgents } from "./agents/registry.js";
import { createChatAdapters, routeDelivery, type ChatAdapter } from "./gateway/index.js";
import { loadMcpConfig, McpManager } from "./mcp/client.js";
import { loadPolicy } from "./policy/policy.js";
import { resolveSandbox } from "./tools/sandbox.js";
import { chmodSync, existsSync, unlinkSync } from "node:fs";

export type Runtime = {
  config: Config;
  db: Db;
  brain: Brain;
  credentials: CredentialStore;
  wake: WakeBus;
  adapters: ChatAdapter[];
  services(): RunServices;
  startHttp(): Server;
  runOnce(): Promise<void>;
  startAll(signal?: AbortSignal): Promise<void>;
  close(): void;
};

export function createRuntime(opts: {
  config?: Partial<Config>;
  brain?: Brain;
  credentials?: CredentialStore;
  deliver?: DeliverFn;
  adapters?: ChatAdapter[];
} = {}): Runtime {
  const config = loadConfig(opts.config ?? {});
  ensureMemoryLayout(config.memoryDir);
  const brain = opts.brain ?? createBrain(config);
  const db = openDb(config.dbPath);
  const credentials = opts.credentials ?? createCredentialStore();
  const wake = new WakeBus();
  const adapters = opts.adapters ?? createChatAdapters({ db, config, onEvent: () => wake.signal() });
  const webhook = config.deliveryWebhookUrl ? createWebhookDelivery(config.deliveryWebhookUrl) : undefined;
  const deliver = opts.deliver ?? routeDelivery({
    ...(adapters[0] ? { chat: adapters[0] } : {}),
    ...(webhook ? { webhook } : {}),
  });
  const brainFor = createBrainResolver(config, opts.brain);
  const mcpConfig = loadMcpConfig(config.mcpConfigPath);
  const mcp = Object.keys(mcpConfig.servers).length > 0 ? new McpManager(mcpConfig) : undefined;
  // Policy and agent files are re-read per batch, so edits apply without a restart.
  const services = (): RunServices => ({
    policy: loadPolicy(config.policyPath),
    agents: loadAgents(config.agentsDir),
    brainFor,
    ...(mcp ? { mcp } : {}),
  });
  const runner = config.engine === "claude-agent-sdk" ? runSdkAgent : undefined;

  const label = brainLabel(config);

  return {
    config,
    db,
    brain,
    credentials,
    wake,
    adapters,
    services,
    startHttp() {
      return createIngressServer({
        db,
        config,
        onEvent: () => wake.signal(),
      });
    },
    async runOnce() {
      expireDeferredCalls(db);
      await runScheduler({ db, config, once: true });
      await runWorker({ db, config, brain, credentials, once: true, wake, services, ...(runner ? { runner } : {}) });
      await runDispatcher({ db, config, deliver, once: true });
    },
    async startAll(signal) {
      const server = createIngressServer({
        db,
        config,
        onEvent: () => wake.signal(),
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        const done = () => {
          server.off("error", reject);
          resolve();
        };
        if (config.socketPath) {
          if (existsSync(config.socketPath)) unlinkSync(config.socketPath);
          server.listen(config.socketPath, () => {
            chmodSync(config.socketPath!, 0o600);
            done();
          });
        } else {
          server.listen(config.port, config.host, done);
        }
      });
      const sandbox = resolveSandbox(config);
      console.log(JSON.stringify({
        type: "runtime.listening",
        ...(config.socketPath ? { socket: config.socketPath } : { host: config.host, port: config.port }),
        engine: config.engine, brain: label.brain, model: label.model, sandbox,
        workspace: config.workspaceDir, chat: adapters.map((adapter) => adapter.name),
        mcp: mcp?.serverNames ?? [],
      }));
      if (sandbox === "none") {
        console.warn(JSON.stringify({
          type: "runtime.warning",
          message: "bubblewrap not found: run_command and Bash always require approval. Install bubblewrap to sandbox commands.",
        }));
      }

      const shutdown = new AbortController();
      const serviceSignal = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
      const jobs = [
        runWorker({ db, config, brain, credentials, signal: serviceSignal, wake, services, ...(runner ? { runner } : {}) }),
        ...adapters.map((adapter) => adapter.start(serviceSignal)),
        runScheduler({ db, config, signal: serviceSignal, onFire: () => wake.signal() }),
        runDispatcher({ db, config, deliver, signal: serviceSignal }),
        sweepApprovals(db, config, serviceSignal),
      ];
      try {
        await Promise.all(jobs);
      } finally {
        shutdown.abort();
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await Promise.allSettled([...jobs, closed]);
      }
    },
    close() {
      void mcp?.close();
      db.close();
    },
  };
}

async function sweepApprovals(db: Db, config: Config, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    expireDeferredCalls(db);
    await delay(Math.max(config.schedulerIntervalMs, 5_000), undefined, { signal })
      .catch((error: unknown) => { if (!signal.aborted) throw error; });
  }
}
