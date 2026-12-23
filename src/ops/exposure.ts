import type { Config } from "../core/config.js";
import { isLoopbackHost, isWildcardHost, runningInContainer } from "../core/hosts.js";
import { isTailnetAddress, type TailnetSelf, type TailnetServe, type TailscaleClient } from "./tailscale.js";
import type { ExposureFinding, ExposureReport, ListenerView } from "../http/ui/types.js";
import { verifier } from "../operator/sessions.js";

/** What the exposure check knows besides config. Everything is optional so tests can pin it. */
export type ExposureContext = {
  runningAsRoot?: boolean;
  inContainer?: boolean;
  /** The resolved sandbox: bwrap, docker or none. */
  sandbox?: string;
  tailscale?: {
    reachable: boolean;
    self?: TailnetSelf | undefined;
    serve?: TailnetServe | undefined;
  };
};

const ORDER = { high: 0, warn: 1, info: 2 } as const;

type Severity = ExposureFinding["severity"];
type Add = (id: string, severity: Severity, message: string, fix?: string) => void;

function bindFindings(config: Config, tcp: ListenerView | undefined, inContainer: boolean, add: Add): void {
  if (tcp?.scope === "all") {
    if (config.dockerLoopback) {
      add(
        "bind.docker",
        "info",
        "Listening on every interface inside the container; Compose publishes the port on host loopback only.",
      );
    } else if (inContainer) {
      add(
        "bind.container",
        "warn",
        `Listening on ${tcp.address} inside a container. Anyone who reaches the published port gets the API.`,
        "Publish the port on 127.0.0.1 only (127.0.0.1:8787:8787) and set DOCKER_LOOPBACK=true.",
      );
    } else {
      add(
        "bind.public",
        "high",
        `Listening on every interface (${tcp.address}): plain HTTP to anyone who can reach this machine.`,
        "Use HOST=127.0.0.1 with Tailscale Serve, or HOST=tailscale. Keep ALLOW_PUBLIC_BIND only behind a firewall.",
      );
    }
  } else if (tcp?.scope === "lan") {
    add(
      "bind.lan",
      "warn",
      `Listening on ${tcp.address}: plain HTTP on the local network, so the operator secret crosses it unencrypted.`,
      "Prefer HOST=127.0.0.1 with Tailscale Serve (HTTPS), or HOST=tailscale (WireGuard-encrypted).",
    );
  } else if (tcp?.scope === "tailnet") {
    add(
      "bind.tailnet",
      "info",
      `Listening on the tailnet address ${tcp.address}. Traffic is WireGuard-encrypted; browser sign-in uses Tailscale identity.`,
    );
  }
}

/** Who else can reach the listener or post events to it. */
function ingressFindings(config: Config, add: Add): void {
  if (config.publicOrigin) {
    add(
      "proxy.public_origin",
      "warn",
      `The control UI is served at ${config.publicOrigin} through a reverse proxy: anyone who can reach that address can try to sign in.`,
      "Put an access check in front of it (Cloudflare Access, mTLS, an IP allow-list) unless the address is private.",
    );
  }
  if (!config.webhookSecret) {
    add(
      "webhook.unsigned",
      config.requireWebhookSecret ? "info" : "warn",
      config.requireWebhookSecret
        ? "WEBHOOK_SECRET is unset: POST /events accepts only callers with the operator secret."
        : "Unsigned events are accepted: any local process can post them.",
      "Set WEBHOOK_SECRET and sign events (x-signature, x-timestamp).",
    );
  } else if (!config.webhookRequireTimestamp) {
    add(
      "webhook.replay",
      "info",
      "Signed events without x-timestamp are accepted, so a captured request can be replayed once old events are pruned.",
      "Send x-timestamp from your webhook senders, then set WEBHOOK_REQUIRE_TIMESTAMP=true.",
    );
  }
}

/** Whether Tailscale sign-in works, and for whom. */
function tailscaleFindings(config: Config, ts: ExposureContext["tailscale"], add: Add): void {
  if (config.tailscaleUsers.length > 0) {
    if (ts && !ts.reachable) {
      add(
        "tailscale.unreachable",
        "warn",
        `tailscaled did not answer at ${config.tailscaleSocket}: Tailscale sign-in will fail.`,
        "Check that tailscaled runs and TAILSCALE_SOCKET points at its socket.",
      );
    }
    if (config.tailscaleNodes.length === 0) {
      add(
        "tailscale.devices",
        "info",
        "Every untagged device of a listed user can operate the agent.",
        "List trusted devices in TAILSCALE_NODES (MagicDNS names or node ids).",
      );
    }
    if (!config.tailscaleServeSocket && isLoopbackHost(config.host)) {
      add(
        "tailscale.serve_socket",
        "warn",
        "TAILSCALE_USERS is set but TAILSCALE_SERVE_SOCKET is not: Serve to TCP loopback carries no trusted identity.",
        "Set TAILSCALE_SERVE_SOCKET and run `sudo tailscale serve --bg unix:<socket>`.",
      );
    }
  }
  if (config.tailscaleServeSocket) {
    const target = `unix:${config.tailscaleServeSocket}`;
    if (!config.tailscaleHostname) {
      add(
        "tailscale.hostname",
        "warn",
        "TAILSCALE_HOSTNAME is not set: requests from your tailnet are refused.",
        "Set TAILSCALE_HOSTNAME=auto.",
      );
    }
    if (ts?.serve && !ts.serve.targets.includes(target)) {
      add(
        "tailscale.serve_target",
        "warn",
        "Tailscale Serve does not point at TAILSCALE_SERVE_SOCKET, so your devices cannot sign in through it.",
        `Run \`sudo tailscale serve --bg ${target}\`.`,
      );
    }
  }
}

function funnelFindings(config: Config, ts: ExposureContext["tailscale"], add: Add): void {
  const funnel = ts?.serve?.funnel ?? [];
  if (funnel.length > 0) {
    add(
      "tailscale.funnel",
      config.allowFunnelEvents ? "warn" : "high",
      `Tailscale Funnel is on for ${funnel.join(", ")}: that service is on the public internet.` +
        (config.allowFunnelEvents
          ? " Only signed webhooks (POST /events and /hooks/<name>) are accepted from it."
          : " This server refuses every Funnel request, but other services there are exposed."),
      config.allowFunnelEvents
        ? undefined
        : "Turn it off with `sudo tailscale funnel reset`, or set ALLOW_FUNNEL_EVENTS=true for webhooks.",
    );
  }
}

/** Who can talk to the agent, and what they can do from there. */
function chatFindings(config: Config, add: Add): void {
  if (config.discordBotToken) {
    if (config.discordApprovals === "on") {
      add(
        "discord.approvals",
        "warn",
        "Approve buttons in Discord: whoever controls an allowed Discord account can approve tool calls.",
        "Set DISCORD_APPROVALS=deny-only and approve in the control UI, or protect the account with 2FA.",
      );
    }
    if (config.discordAllowedUserIds.length > 1) {
      add("discord.users", "info", `${config.discordAllowedUserIds.length} Discord users can talk to the agent.`);
    }
  }
  if (config.agentmailApiKey && config.agentmailAllowedSenders.length === 0) {
    add(
      "email.senders",
      "warn",
      "AGENTMAIL_ALLOWED_SENDERS is empty: anyone can email the agent (mail is still treated as untrusted).",
      "List the senders or domains you expect in AGENTMAIL_ALLOWED_SENDERS.",
    );
  }
}

/** What the agent itself can reach from this machine. */
function processFindings(config: Config, context: ExposureContext, inContainer: boolean, add: Add): void {
  if (config.webFetchAllowPrivate) {
    add(
      "web.private",
      "warn",
      "WEB_FETCH_ALLOW_PRIVATE=true: the agent can reach services on your LAN and tailnet (routers, NAS, admin panels).",
      "Leave it off unless the agent needs a local service, and deny the others in policy.",
    );
  }
  if (config.sandboxNetwork) {
    add(
      "sandbox.network",
      "info",
      "SANDBOX_NETWORK=true: sandboxed commands can reach the network, including your tailnet and LAN.",
    );
  }
  if (config.sandboxAllowedHosts.length > 0 && context.sandbox === "bwrap") {
    add(
      "sandbox.hosts",
      "info",
      `Sandboxed commands can reach ${config.sandboxAllowedHosts.join(", ")}, and could send data there.`,
    );
  }
  if (context.sandbox === "none") {
    add(
      "sandbox.none",
      "warn",
      "Commands run unsandboxed (every command needs approval).",
      "Install bubblewrap; inside a container or sandbox see docs/setup/sandboxes.md.",
    );
  }
  if (context.runningAsRoot) {
    add(
      "process.root",
      inContainer ? "warn" : "high",
      "The runtime runs as root.",
      "Run it as an unprivileged user (see deploy/nightporter.service).",
    );
  }
}

function postureOf(findings: ExposureFinding[]): ExposureReport["posture"] {
  if (findings.some((item) => item.severity === "high")) return "exposed";
  return findings.some((item) => item.severity === "warn") ? "review" : "ok";
}

/**
 * Remote-access posture from configuration and what tailscaled reports. Pure:
 * it reads nothing itself, so `doctor`, startup and GET /api/system agree.
 */
export function assessExposure(config: Config, context: ExposureContext = {}): ExposureReport {
  const findings: ExposureFinding[] = [];
  const add: Add = (id, severity, message, fix) => {
    findings.push({ id, severity, message, fix: fix ?? null });
  };
  const inContainer = context.inContainer ?? false;
  const ts = context.tailscale;
  const listeners = listenerViews(config);
  const tcp = listeners.find((listener) => listener.kind === "tcp");

  bindFindings(config, tcp, inContainer, add);
  ingressFindings(config, add);
  tailscaleFindings(config, ts, add);
  funnelFindings(config, ts, add);
  chatFindings(config, add);
  processFindings(config, context, inContainer, add);

  findings.sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
  return {
    posture: postureOf(findings),
    listeners,
    operatorAuth: [
      "operator secret (x-approval-secret)",
      ...(passwordConfigured(config) ? ["password (this machine or Tailscale Serve)"] : []),
      ...(config.tailscaleUsers.length > 0 ? [`Tailscale identity: ${config.tailscaleUsers.join(", ")}`] : []),
    ],
    tailscale: tailscaleReport(config, ts),
    chat: {
      discord: Boolean(config.discordBotToken),
      discordApprovals: config.discordApprovals,
      email: Boolean(config.agentmailApiKey),
    },
    findings,
  };
}

function tailscaleReport(config: Config, ts: ExposureContext["tailscale"]): ExposureReport["tailscale"] {
  return {
    configured: config.tailscaleUsers.length > 0 || Boolean(config.tailscaleServeSocket) || config.host === "tailscale",
    reachable: ts ? ts.reachable : null,
    node: ts?.self?.dnsName || null,
    users: config.tailscaleUsers,
    nodes: config.tailscaleNodes,
    funnel: ts?.serve ? ts.serve.funnel : null,
    serveTargets: ts?.serve ? ts.serve.targets : null,
  };
}

function passwordConfigured(config: Config): boolean {
  try {
    return Boolean(verifier(config));
  } catch {
    return false;
  }
}

function listenerViews(config: Config): ListenerView[] {
  const listeners: ListenerView[] = [];
  if (config.socketPath) {
    listeners.push({ kind: "unix", address: config.socketPath, scope: "local" });
  } else {
    const host = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host;
    const scope = isWildcardHost(config.host)
      ? "all"
      : isLoopbackHost(config.host)
        ? "local"
        : config.host === "tailscale" || isTailnetAddress(config.host)
          ? "tailnet"
          : "lan";
    listeners.push({ kind: "tcp", address: `${host}:${config.port}`, scope });
  }
  if (config.tailscaleServeSocket) {
    listeners.push({ kind: "serve-socket", address: config.tailscaleServeSocket, scope: "tailnet" });
  }
  return listeners;
}

/** Ask tailscaled (when configured) and assess. Never throws: an unreachable tailscaled is a finding. */
export async function gatherExposure(
  config: Config,
  tailscale: TailscaleClient | undefined,
  context: Omit<ExposureContext, "tailscale"> = {},
): Promise<ExposureReport> {
  const base: ExposureContext = {
    runningAsRoot: process.getuid?.() === 0,
    inContainer: runningInContainer(),
    ...context,
  };
  if (!tailscale) return assessExposure(config, base);
  try {
    const self = await tailscale.self();
    const serve = await tailscale.serve().catch(() => undefined);
    return assessExposure(config, { ...base, tailscale: { reachable: Boolean(self), self, serve } });
  } catch {
    return assessExposure(config, { ...base, tailscale: { reachable: false } });
  }
}
