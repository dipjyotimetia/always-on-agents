import { brainLabel } from "../../agent/brains/label.js";
import { signInMissing } from "../../agent/brains/sign-ins.js";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { brokenLinks } from "../../gateway/links.js";
import { appVersion } from "../../core/version.js";
import { getBacklogMetrics } from "../../ops/metrics.js";
import { listApprovals, withTitles } from "./api.js";
import { listMcpServers } from "../../mcp/store.js";
import { listPendingElicitations } from "../../mcp/elicitations.js";
import { listSkills } from "../../memory/skills.js";
import { loadPolicy } from "../../policy/policy.js";
import { errorMessage } from "../../util/errors.js";
import { loadWebhooks } from "../../webhooks/config.js";
import type { DashboardSnapshot, LocalMcpServer, PluginProblem, SnapshotRunRow, UpdateStatus } from "./types.js";

const RECENT_RUNS = 12;
const SHOWN_APPROVALS = 20;

export function getDashboardSnapshot(
  db: Db,
  config: Config,
  {
    plugins = [],
    updates,
    localMcp = [],
  }: {
    plugins?: PluginProblem[] | undefined;
    updates?: UpdateStatus | undefined;
    localMcp?: LocalMcpServer[] | undefined;
  } = {},
): DashboardSnapshot {
  return {
    at: new Date().toISOString(),
    agentName: config.agentName,
    version: appVersion(),
    update: updates?.available ? { latest: updates.latest, newDatabase: updates.newDatabase } : null,
    engine: config.engine,
    ...brainLabel(config),
    metrics: getBacklogMetrics(db, config),
    runs: withTitles(
      db,
      db
        .query<Omit<SnapshotRunRow, "title">, [number]>(
          "SELECT id, session_key AS sessionKey, outcome, created_at AS createdAt FROM run_log ORDER BY id DESC LIMIT ?",
        )
        .all(RECENT_RUNS),
    ),
    approvals: listApprovals(db, config, SHOWN_APPROVALS, true),
    mcp: {
      servers: listMcpServers(db),
      elicitations: listPendingElicitations(db),
      local: { configPath: config.mcpConfigPath, servers: localMcp },
    },
    pendingSkills: pendingSkills(config.skillsPendingDir),
    plugins,
    webhookProblems: loadWebhooks(config.webhooksConfigPath).problems,
    policyProblem: policyProblem(config.policyPath),
    connectionProblems: brokenLinks(db),
    signInTo: signInMissing(config),
  };
}

function policyProblem(policyPath: string): string | null {
  try {
    loadPolicy(policyPath);
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}

function pendingSkills(dir: string): number {
  try {
    return listSkills(dir).length;
  } catch {
    return 0;
  }
}
