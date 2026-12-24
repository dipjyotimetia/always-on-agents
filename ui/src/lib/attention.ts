import type {
  BacklogMetrics,
  ConnectionStatus,
  LocalMcpServer,
  PluginProblem,
  PublicElicitation,
  PublicMcpServer,
} from "../../../src/http/ui/types.js";
import { clock, dateTime, plural, usd } from "./format.js";
import type { LiveStatus } from "./live-reducer.js";
import { formatRoute, type Route } from "./route.js";

/** What waits for the operator, besides approvals (which have their own cards). Pure. */

export type Notice = {
  id: string;
  tone: "info" | "warn" | "bad";
  title: string;
  detail: string;
  href?: string;
  action?: string;
};

/** The parts of the dashboard snapshot this reads. */
export type AttentionSource = {
  metrics: Pick<
    BacklogMetrics,
    | "stopped"
    | "budgetReached"
    | "backgroundPaused"
    | "hourlyLimitReached"
    | "walletOpen"
    | "walletAvailableUsd"
    | "walletHeldUsd"
    | "walletPerRunUsd"
    | "events"
    | "outboxFailed"
    | "suspiciousCalls"
  >;
  mcp: {
    servers: readonly Pick<PublicMcpServer, "id" | "name" | "enabled" | "lastError">[];
    elicitations: readonly Pick<PublicElicitation, "id" | "serverId" | "serverName">[];
    local: { servers: readonly Pick<LocalMcpServer, "name" | "problem">[] };
  };
  pendingSkills: number;
  plugins: readonly PluginProblem[];
  webhookProblems: readonly string[];
  policyProblem: string | null;
  connectionProblems: readonly Pick<ConnectionStatus, "id" | "name" | "since" | "reason" | "refused">[];
  signInTo: string | null;
  update: { latest: string | null; newDatabase: boolean } | null;
  brain: string;
};

const link = (view: Route["view"], param: string | null = null) => formatRoute({ view, param });

export const deadEvents = (d: AttentionSource): number => d.metrics.events["dead"] ?? 0;

/** Things that stop all work; shown above every view. */
export function blockers(d: AttentionSource): Notice[] {
  const m = d.metrics;
  const out: Notice[] = [];
  if (m.stopped)
    out.push({
      id: "stopped",
      tone: "warn",
      title: "The agent is paused.",
      detail: "New work is queued and starts when you resume.",
    });
  if (m.budgetReached) {
    out.push({
      id: "budget",
      tone: "bad",
      title: "Today's limit is used up.",
      detail: "Work starts again at midnight UTC, or after you raise the daily limits.",
      href: link("usage"),
      action: "See usage",
    });
    // What a run now holds may come back when it ends.
  } else if (m.walletOpen && m.walletAvailableUsd + m.walletHeldUsd < m.walletPerRunUsd) {
    out.push({
      id: "wallet",
      tone: "bad",
      title: m.walletAvailableUsd > 0 ? "The spend wallet cannot cover another run." : "The spend wallet is empty.",
      detail: `No run starts until you add funds. Each one reserves ${usd(m.walletPerRunUsd)} first, and ${usd(m.walletAvailableUsd)} is left.`,
      href: link("usage"),
      action: "Add funds",
    });
  }
  return out;
}

/** Remote MCP servers with an error, and those of mcp.json that do not start. */
function brokenServers(mcp: AttentionSource["mcp"]): Notice[] {
  const out: Notice[] = [];
  for (const server of mcp.servers) {
    if (server.enabled && server.lastError) {
      out.push({
        id: `mcp-${server.id}`,
        tone: "warn",
        title: `MCP server ${server.name} has a problem`,
        detail: server.lastError.slice(0, 160),
        href: link("mcp", server.id),
        action: "Open",
      });
    }
  }
  // Also while it is tried again, which happens for every run.
  for (const { name, problem } of mcp.local.servers) {
    if (problem === null) continue;
    out.push({
      id: `mcp-local-${name}`,
      tone: "warn",
      title: `MCP server ${name} could not start`,
      detail: problem.slice(0, 160),
      href: link("mcp"),
      action: "Open",
    });
  }
  return out;
}

export function attention(d: AttentionSource): Notice[] {
  const out: Notice[] = [];
  const dead = deadEvents(d);
  if (d.signInTo) {
    out.push({
      id: "sign-in",
      tone: "bad",
      title: `Sign in to ${d.signInTo}`,
      detail: "The agent cannot work until you do. New work waits.",
      href: link("models"),
      action: "Sign in",
    });
  }
  if (d.brain === "mock") {
    out.push({
      id: "no-model",
      tone: "warn",
      title: "No model is set up",
      detail: "A stand-in for tests answers with fixed text. Enter a key or sign in to a provider.",
      href: link("models"),
      action: "Set up",
    });
  }
  for (const item of d.mcp.elicitations) {
    out.push({
      id: item.id,
      tone: "warn",
      title: `${item.serverName} asks a question`,
      detail: "A run waits for your answer.",
      href: link("mcp", item.serverId),
      action: "Answer",
    });
  }
  for (const lost of d.connectionProblems) {
    out.push({
      id: `connection-${lost.id}`,
      tone: lost.refused ? "bad" : "warn",
      title: `${lost.name} is not connected`,
      detail: lost.refused
        ? (lost.reason ?? "").slice(0, 200)
        : `Down since ${dateTime(lost.since)}, and I keep trying. ${lost.reason ?? ""}`.trim().slice(0, 200),
      href: link("system", "connections"),
      action: "See details",
    });
  }
  if (d.metrics.suspiciousCalls) {
    out.push({
      id: "suspicious",
      tone: "bad",
      title: `${plural(d.metrics.suspiciousCalls, "suspicious tool call")} in the last 24 hours`,
      detail: "See what the agent tried and what stopped it.",
      href: link("audit", "flagged"),
      action: "Review",
    });
  }
  if (dead) {
    out.push({
      id: "dead",
      tone: "bad",
      title: `${plural(dead, "event")} could not be handled`,
      detail: "The agent stopped trying. Read the error, then retry.",
      href: link("logs", "dead"),
      action: "Review",
    });
  }
  if (d.metrics.outboxFailed) {
    out.push({
      id: "outbox",
      tone: "bad",
      title: `${plural(d.metrics.outboxFailed, "message was", "messages were")} not confirmed as delivered`,
      detail: "Send again, or say whether it arrived.",
      href: link("logs", "outbox"),
      action: "Review",
    });
  }
  if (d.metrics.backgroundPaused && !d.metrics.budgetReached) {
    out.push({
      id: "background",
      tone: "warn",
      title: "Background work is done for today",
      detail: "The rest of today's limit is kept for your own messages. Routines and events wait until midnight UTC.",
      href: link("usage"),
      action: "See usage",
    });
  }
  if (d.metrics.hourlyLimitReached && !d.metrics.backgroundPaused && !d.metrics.budgetReached) {
    out.push({
      id: "background-hour",
      tone: "warn",
      title: "Background work is paused for up to an hour",
      detail: "It used its tokens for this hour. If you did not expect that, something may be running in a loop.",
      href: link("usage"),
      action: "See usage",
    });
  }
  if (d.pendingSkills) {
    out.push({
      id: "skills",
      tone: "warn",
      title: `${plural(d.pendingSkills, "skill waits", "skills wait")} for your review`,
      detail: "The agent wrote it down to use again. It loads it only after you approve.",
      href: link("agents"),
      action: "Review",
    });
  }
  for (const plugin of d.plugins) {
    out.push({
      id: `plugin-${plugin.name}`,
      tone: plugin.state === "broken" ? "bad" : "warn",
      title:
        plugin.state === "broken"
          ? `The ${plugin.name} plugin could not start`
          : `The ${plugin.name} plugin has a problem`,
      detail: (plugin.error ?? "").slice(0, 160),
      href: link("plugins"),
      action: "Open",
    });
  }
  if (d.policyProblem !== null) {
    out.push({
      id: "policy",
      tone: "bad",
      title: "policy.json has a mistake",
      detail:
        `The agent keeps to the rules from before, and does not start again until it is right. ${d.policyProblem}`.slice(
          0,
          260,
        ),
      href: link("policy"),
      action: "Open",
    });
  }
  if (d.webhookProblems.length) {
    out.push({
      id: "webhooks",
      tone: "warn",
      title: `${plural(d.webhookProblems.length, "webhook setting is", "webhook settings are")} not in use`,
      detail: (d.webhookProblems[0] ?? "").slice(0, 160),
      href: link("webhooks"),
      action: "Open",
    });
  }
  out.push(...brokenServers(d.mcp));
  // Last: nothing is broken.
  if (d.update) {
    out.push({
      id: "update",
      tone: "info",
      title: `Version ${d.update.latest ?? ""} is available`,
      detail: d.update.newDatabase
        ? "It cannot open your current data. Read its notes before you move."
        : "See what changed and how to install it.",
      href: link("system", "updates"),
      action: "See what's new",
    });
  }
  return out;
}

/** `readAt` is when the dashboard last answered (0 for never): the server may be gone, not only the feed. */
export function streamNotice(status: LiveStatus, readAt: number): Notice | undefined {
  return status === "offline"
    ? {
        id: "stream",
        tone: "warn",
        title: "Live updates are off.",
        detail: `Reconnecting.${readAt ? ` The agent's state was last read at ${clock(new Date(readAt).toISOString())}.` : ""}`,
      }
    : undefined;
}
