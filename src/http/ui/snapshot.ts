import { brainLabel } from "../../agent/brains/label.js";
import { signInMissing } from "../../agent/brains/sign-ins.js";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { brokenLinks } from "../../gateway/links.js";
import { appVersion } from "../../core/version.js";
import { getBacklogMetrics, getUsageTotals } from "../../ops/metrics.js";
import { listApprovals } from "./api.js";
import { listMcpServers } from "../../mcp/store.js";
import { listPendingElicitations } from "../../mcp/elicitations.js";
import { listGoals } from "../../memory/goals.js";
import { listSkills } from "../../memory/skills.js";
import { loadPolicy } from "../../policy/policy.js";
import { errorMessage } from "../../util/errors.js";
import { loadWebhooks } from "../../webhooks/config.js";
import type { DashboardSnapshot, LocalMcpServer, PluginProblem, SnapshotRunRow, UpdateStatus } from "./types.js";

const RECENT_RUNS = 12;
const SHOWN_APPROVALS = 20;
const USAGE_DAYS = 14;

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
    runs: db
      .query<SnapshotRunRow, [number]>(
        `SELECT id, session_key AS sessionKey, outcome, tokens_in AS tokensIn, tokens_out AS tokensOut, created_at AS createdAt
       FROM run_log ORDER BY id DESC LIMIT ?`,
      )
      .all(RECENT_RUNS),
    approvals: listApprovals(db, config, SHOWN_APPROVALS, true),
    usage: { days: USAGE_DAYS, totals: getUsageTotals(db, USAGE_DAYS) },
    mcp: {
      servers: listMcpServers(db),
      elicitations: listPendingElicitations(db),
      local: { configPath: config.mcpConfigPath, servers: localMcp },
    },
    goals: goalCounts(config.memoryDir),
    offers: {
      open:
        db
          .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM offers WHERE inbox_id = 'default' AND status = 'sent'")
          .get()?.c ?? 0,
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

/** Goal counts for the dashboard; a goals directory that cannot be listed counts as none. */
function goalCounts(memoryDir: string): { active: number; total: number } {
  try {
    const goals = listGoals(memoryDir);
    return { active: goals.filter((goal) => goal.status === "active").length, total: goals.length };
  } catch {
    return { active: 0, total: 0 };
  }
}
