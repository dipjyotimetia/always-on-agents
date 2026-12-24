import type { ChangeTopic } from "../../../src/http/ui/types.js";

/** Query keys, and which of them each kind of change makes stale. Pure. */

type QueryKey = readonly unknown[];

/** Query keys, one per endpoint. Prefixes (["session"], ["events"]) invalidate every variant. */
export const keys = {
  dashboard: ["dashboard"],
  sessions: ["sessions"],
  sessionSearch: (q: string) => ["sessions", q],
  session: (key: string) => ["session", key],
  approvals: ["approvals"],
  alerts: ["alerts"],
  tasks: ["tasks"],
  schedules: ["schedules"],
  catalog: ["catalog"],
  memory: ["memory"],
  memoryFile: (path: string) => ["memory", "file", path],
  usage: (days: number) => ["usage", days],
  wallet: ["wallet"],
  policy: ["policy"],
  rules: ["rules"],
  audit: ["audit"],
  toolCalls: ["tool-calls"],
  routineHistory: (name: string) => ["schedules", "history", name],
  secrets: ["secrets"],
  events: (status: string, q: string) => ["events", status, q],
  outbox: ["outbox"],
  outboxSearch: (q: string) => ["outbox", q],
  goals: ["goals"],
  outreach: ["outreach"],
  system: ["system"],
  updates: ["updates"],
  models: ["models"],
  offeredModels: (id: string, access: string) => ["models", "offered", id, access],
  plugins: ["plugins"],
  webhooks: ["webhooks"],
  checkpoints: ["checkpoints"],
  checkpoint: (id: string) => ["checkpoints", "detail", id],
  browserTabs: ["browser", "tabs"],
  browserFrame: (key: string) => ["browser", "frame", key],
} as const;

/** What each "changed" topic of the live feed can change. */
const TOPIC_KEYS: Record<ChangeTopic, readonly QueryKey[]> = {
  // A conversation shows which of its messages wait or failed, and is listed from its first one on.
  events: [keys.dashboard, ["events"], keys.sessions, ["session"], keys.tasks, keys.webhooks, keys.schedules],
  outbox: [keys.dashboard, keys.outbox],
  approvals: [keys.dashboard, keys.approvals, ["session"], keys.tasks],
  sessions: [keys.dashboard, keys.sessions, ["session"]],
  // Routines and the heartbeat show how their last run went.
  runs: [keys.dashboard, keys.sessions, ["session"], ["usage"], keys.schedules, keys.goals],
  schedules: [keys.dashboard, keys.schedules, keys.goals, keys.tasks],
  wallet: [keys.dashboard, keys.wallet],
  outreach: [keys.dashboard, keys.outreach],
  mcp: [keys.dashboard],
  secrets: [keys.secrets],
  // A rule changes which waiting calls can be allowed ahead of time.
  rules: [keys.rules, keys.approvals, keys.dashboard],
  audit: [keys.audit],
  tool_calls: [keys.toolCalls],
  control: [keys.dashboard],
  goals: [keys.dashboard, keys.goals],
  catalog: [keys.catalog, keys.dashboard],
  webhooks: [keys.webhooks, keys.dashboard, keys.schedules],
  checkpoints: [keys.checkpoints],
  connections: [keys.dashboard, keys.system],
};

export function topicKeys(topics: readonly ChangeTopic[]): QueryKey[] {
  const seen = new Set<string>();
  const out: QueryKey[] = [];
  for (const queryKey of topics.flatMap((topic) => TOPIC_KEYS[topic])) {
    const id = JSON.stringify(queryKey);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(queryKey);
    }
  }
  return out;
}

/** Memory and workspace files have no change topic: a finished run refetches them. */
export const RUN_END_KEYS: readonly QueryKey[] = [keys.memory, keys.checkpoints];
