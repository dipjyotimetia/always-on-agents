import type { Config } from "../core/config.js";
import { buildReport } from "../core/version.js";
import { brainLabel } from "../agent/brains/label.js";
import { probeBwrap } from "../tools/sandbox.js";
import type { TailscaleClient } from "../ops/tailscale.js";
import { logContentRules } from "../ops/telemetry/state.js";
import { gatherExposure } from "../ops/exposure.js";
import { log } from "../ops/log.js";

type StartFacts = {
  config: Config;
  /** The sandbox in use, not the setting. */
  sandbox: string;
  tailscale: TailscaleClient | undefined;
  chat: readonly string[];
  connectors: readonly string[];
  mcp: readonly string[];
  plugins: readonly string[];
  telemetry: boolean;
};

/** Log what this process serves and what the operator should know about how it is exposed. */
export function reportStart(facts: StartFacts): void {
  const { config, sandbox, tailscale } = facts;
  const label = brainLabel(config);
  const build = buildReport();
  log.info("runtime.listening", {
    version: build.version,
    commit: build.commit,
    packaging: build.packaging,
    ...(config.socketPath ? { socket: config.socketPath } : { host: config.host, port: config.port }),
    engine: config.engine,
    brain: label.brain,
    model: label.model,
    sandbox,
    workspace: config.workspaceDir,
    chat: facts.chat,
    connectors: facts.connectors,
    mcp: facts.mcp,
    plugins: facts.plugins,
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
    telemetry: facts.telemetry,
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
}

function sandboxOffReason(config: Config): string {
  if (config.sandbox === "none") return "SANDBOX=none";
  const probe = probeBwrap();
  return probe.ok ? "sandbox off" : probe.reason;
}
