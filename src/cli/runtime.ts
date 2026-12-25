import { loadConfig } from "../core/config.js";
import { loadPolicy } from "../policy/policy.js";
import { createRuntime } from "../runtime/runtime.js";
import { scanSkills } from "../memory/skills.js";
import { loadAgents } from "../agent/custom-agents.js";
import { checkDocker, probeBwrap, resolveSandbox, runCommand } from "../tools/sandbox.js";
import { pricingDoctor } from "../ops/pricing-report.js";
import { existsSync } from "node:fs";
import { probeTelemetry, sendTestTrace, telemetryStatus } from "../ops/telemetry/status.js";
import { traceUrl } from "../ops/telemetry/spans.js";
import { trustsServeHeaders } from "../http/auth.js";
import { vaultKeyPath } from "../core/sealed-file.js";
import { listVault } from "../vault/store.js";
import { inboxAccount, walletView } from "../wallet/ledger.js";
import { abortable } from "../util/abort.js";
import { errorMessage } from "../util/errors.js";
import { print } from "./output.js";
import { databaseSummary } from "./data.js";
import { installationDoctor } from "./installation.js";
import { databaseCheck, describeChecks, diskChecks, healthChecks, MCP_START_MS, startProblems } from "./doctor.js";
import { gatherExposure } from "../ops/exposure.js";
import { systemStatus } from "../http/system-status.js";
import { SystemMonitor } from "../ops/system.js";
import { loadWebhooks } from "../webhooks/config.js";

type Runtime = ReturnType<typeof createRuntime>;

/**
 * Run one command against a full runtime (database, config, services), closing
 * it afterwards. SIGINT and SIGTERM abort the signal so `serve` shuts down cleanly.
 * Commands that only need DATA_DIR are in store.ts, which starts much faster.
 */
async function withRuntime(fn: (runtime: Runtime, signal: AbortSignal) => Promise<void> | void): Promise<void> {
  const runtime = createRuntime();
  const ac = new AbortController();
  const shutdown = () => ac.abort(new Error("stopped"));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    await fn(runtime, ac.signal);
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await runtime.close();
  }
}

export const serve = () => withRuntime((runtime, signal) => runtime.startAll(signal));
export const once = () => withRuntime((runtime) => runtime.runOnce());

export const pluginList = () =>
  withRuntime((runtime) => {
    // When it last checked, and how that went, is known only to the running service.
    print(
      runtime.plugins.status().map(({ lastCheckAt: _last, nextCheckAt: _next, state, ...plugin }) => ({
        ...plugin,
        state: state === "running" ? "loads" : state,
      })),
      true,
    );
  });

export const secretsList = () =>
  withRuntime((runtime) => {
    runtime.services();
    print(
      {
        onePassword: runtime.secrets.onePassword,
        secrets: runtime.secrets.describe(),
        problems: runtime.secrets.problems,
      },
      true,
    );
  });

export const secretsCheck = () =>
  withRuntime(async (runtime) => {
    runtime.services();
    const errors = await runtime.secrets.warm();
    errors.unshift(...runtime.secrets.problems);
    print(
      { count: runtime.secrets.size, onePassword: runtime.secrets.onePassword, ok: errors.length === 0, errors },
      true,
    );
    if (errors.length > 0) process.exitCode = 1;
  });

export const telemetryStatusCommand = () => withRuntime((runtime) => print(telemetryStatus(runtime.config), true));

export const telemetryTest = () =>
  withRuntime(async (runtime) => {
    const status = telemetryStatus(runtime.config);
    if (!status.enabled) {
      print(
        { ...status, sent: false, hint: "set OTEL_EXPORTER_OTLP_ENDPOINT or LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY" },
        true,
      );
      process.exitCode = 1;
      return;
    }
    const { traceId, results } = await sendTestTrace();
    const ok = Object.values(results).every((result) => result?.ok === true);
    print(
      {
        sent: true,
        traceId: traceId ?? null,
        ...(traceId && runtime.config.traceUrlTemplate
          ? { traceUrl: traceUrl(runtime.config.traceUrlTemplate, traceId) }
          : {}),
        destinations: results,
        ok,
      },
      true,
    );
    if (!ok) process.exitCode = 1;
  });

function attempt(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/** What leaves no runtime to ask, a database that does not open first, is the one thing to fix. */
function reportNoStart(json: boolean): boolean {
  const config = loadConfig();
  const database = databaseSummary(config);
  const checks =
    database.schema.state === "unreadable"
      ? [databaseCheck(database), ...diskChecks(config).filter((check) => check.status === "fail")]
      : startProblems(config);
  if (checks.length === 0) return false;
  console.log(json ? JSON.stringify({ ok: false, checks, database }, null, 2) : describeChecks(checks));
  process.exitCode = 1;
  return true;
}

export const doctor = async (options: { probe?: boolean; json?: boolean }) => {
  try {
    if (!reportNoStart(options.json === true)) await fullDoctor(options);
  } catch (error) {
    console.error(`error: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
  // What an MCP server started may still hold its pipes, which would keep this command from ending.
  process.stdout.write("", () => process.exit());
};

const fullDoctor = (options: { probe?: boolean; json?: boolean }) =>
  withRuntime(async (runtime, signal) => {
    const probeExporters = options.probe === true;
    const sandbox = resolveSandbox(runtime.config);
    let probe = "skipped";
    if (sandbox === "docker") {
      probe = await checkDocker(runtime.config).then(
        () => `Docker command succeeded with ${runtime.config.dockerImage}`,
        (error: unknown) => `failed: ${errorMessage(error)}`,
      );
    } else if (sandbox === "none") {
      const bwrap = probeBwrap();
      if (!bwrap.ok) probe = bwrap.reason;
    }
    if (sandbox === "bwrap") {
      const result = await runCommand(runtime.config, {
        command: `test -e "${runtime.config.dbPath}" && echo visible || echo hidden`,
        network: false,
      });
      probe = `data dir ${result.stdout.trim() || result.stderr.trim()} inside the sandbox`;
    }
    const setupProblem = attempt(() => runtime.services());
    const installation = await installationDoctor(runtime.config);
    const database = databaseSummary(runtime.config);
    const exposure = await gatherExposure(runtime.config, runtime.tailscale, { sandbox });
    const pricing = pricingDoctor(runtime.config);
    const policyProblem = attempt(() => loadPolicy(runtime.config.policyPath));
    const agentProblems: string[] = [];
    const agents = loadAgents(runtime.config.agentsDir, (file, error) => {
      agentProblems.push(`${file}: ${errorMessage(error)}`);
    });
    const telemetryProbe = probeExporters ? await probeTelemetry(runtime.config) : undefined;
    const skills = scanSkills(runtime.config.skillsDir);
    const checks = await healthChecks({
      config: runtime.config,
      db: runtime.db,
      installation,
      database,
      exposure,
      pricing,
      sandbox,
      sandboxProbe: probe,
      ...(setupProblem ? { setupProblem } : {}),
      ...(telemetryProbe ? { telemetryProbe } : {}),
      probe: probeExporters,
      ...(policyProblem ? { policyProblem } : {}),
      agentProblems,
      secretProblems: runtime.secrets.problems,
      pluginProblems: runtime.plugins.problems,
      skillProblems: skills.problems.map((item) => `${item.name}: ${item.problem}`),
      webhookProblems: await webhookProblems(runtime),
      mcpServers: await startMcpServers(runtime, signal),
    });
    const ok = !checks.some((check) => check.status === "fail");
    if (!ok) process.exitCode = 1;
    if (!options.json) {
      console.log(describeChecks(checks));
      return;
    }
    console.log(
      JSON.stringify(
        {
          ok,
          checks,
          installation,
          engine: runtime.config.engine,
          sandbox,
          sandboxProbe: probe,
          sandboxNetwork: runtime.config.sandboxNetwork,
          sandboxAllowedHosts: runtime.config.sandboxAllowedHosts,
          workspace: runtime.config.workspaceDir,
          readRoots: runtime.config.readRoots,
          dataDir: runtime.config.dataDir,
          webhookSecret: runtime.config.webhookSecret ? "set" : "missing",
          secrets: { count: runtime.secrets.size, onePassword: runtime.secrets.onePassword },
          vault: {
            entries: listVault(runtime.db).length,
            key: runtime.config.vaultKey
              ? "VAULT_KEY"
              : existsSync(vaultKeyPath(runtime.config))
                ? "DATA_DIR/secrets/vault.key"
                : "not created",
          },
          wallet: walletView(runtime.db, inboxAccount("default")),
          chat: runtime.adapters.map((adapter) => adapter.name),
          connectors: runtime.connectors.map((connector) => connector.name),
          ...(runtime.config.agentmailInboxId
            ? {
                email: {
                  inbox: runtime.config.agentmailInboxId,
                  websocket: Boolean(runtime.config.agentmailWebsocketUrl),
                  pollSeconds: runtime.config.agentmailPollSeconds,
                  allowedSenders: runtime.config.agentmailAllowedSenders.length
                    ? runtime.config.agentmailAllowedSenders
                    : "any (all tainted)",
                },
              }
            : {}),
          inContainer: existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
          agents: [...agents.keys()],
          skills: skills.skills.map((skill) => skill.name),
          runningAsRoot: process.getuid?.() === 0,
          database,
          tailscale: await tailscaleDoctor(runtime),
          exposure,
          pricing,
          telemetry: {
            ...telemetryStatus(runtime.config),
            ...(telemetryProbe ? { probe: telemetryProbe } : {}),
          },
        },
        null,
        2,
      ),
    );
  });

/** Host, process, storage, queue and remote-access posture, as GET /api/system reports them. */
export const system = () =>
  withRuntime(async (runtime) => {
    // Two samples a moment apart, so CPU figures are current rather than since boot.
    const monitor = new SystemMonitor();
    await Bun.sleep(500);
    try {
      print(
        await systemStatus({ db: runtime.db, config: runtime.config, tailscale: runtime.tailscale, system: monitor }),
        true,
      );
    } finally {
      monitor.close();
    }
  });

/** Closing the runtime ends them again. */
async function startMcpServers({ mcp }: Runtime, signal: AbortSignal) {
  if (!mcp) return [];
  mcp.quiet = true;
  const started = await abortable(signal, () =>
    Promise.all(mcp.status().map(({ name }) => mcp.start(name, MCP_START_MS))),
  );
  return started.filter((server) => server !== undefined);
}

/** Webhooks that cannot work: a bad entry, or a secret that cannot be read. */
async function webhookProblems(runtime: Runtime): Promise<string[]> {
  const { webhooks, problems } = loadWebhooks(runtime.config.webhooksConfigPath);
  for (const [name, hook] of webhooks) {
    if (!hook.enabled) continue;
    await runtime.secrets
      .resolveRef(hook.secret, `webhook:${name}`)
      .catch((error: unknown) => problems.push(`${name}: ${errorMessage(error)}`));
  }
  return problems;
}

/** What the control UI looks like from the tailnet, and the command that publishes it. */
async function tailscaleDoctor(runtime: Runtime) {
  const { config } = runtime;
  if (!runtime.tailscale) return { configured: false };
  const client = runtime.tailscale;
  const self = await client.self().catch((error: unknown) => errorMessage(error));
  if (typeof self === "string" || !self) {
    return { reachable: false, socket: config.tailscaleSocket, error: self ?? "not logged in" };
  }
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.host);
  return {
    reachable: true,
    node: self.dnsName,
    ips: self.ips,
    users: config.tailscaleUsers,
    headerSignIn: trustsServeHeaders(config),
    serve: config.tailscaleServeSocket
      ? `sudo tailscale serve --bg unix:${config.tailscaleServeSocket}`
      : loopback
        ? `sudo tailscale serve --bg ${config.port}`
        : null,
    url: self.dnsName ? `https://${self.dnsName}/ui` : null,
    warnings: [
      ...(config.tailscaleUsers.length === 0 ? ["TAILSCALE_USERS is empty: use local operator sign-in"] : []),
      ...(config.tailscaleUsers.length > 0 && !trustsServeHeaders(config) && loopback
        ? ["TAILSCALE_SERVE_SOCKET is unset: use a private Serve socket for HTTPS sign-in"]
        : []),
      ...(!config.tailscaleHostname ? ["set TAILSCALE_HOSTNAME=auto so the tailnet name passes the Host check"] : []),
    ],
  };
}
