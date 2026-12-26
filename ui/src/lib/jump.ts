import { NEW_ROUTINE, NEW_SESSION, VIEWS, type Route } from "./route.js";

/** What the jump box can open, and which of it fits what was typed. Pure. */

export type Target = {
  id: string;
  /** What it is: "Screen", "Conversation" and so on. */
  kind: string;
  label: string;
  detail: string;
  route: Route;
};

/** Words an operator may look for that the screen itself does not use. */
const ALSO: Partial<Record<Route["view"], string>> = {
  overview: "home status waiting",
  live: "activity running tasks",
  sessions: "chat sessions messages talk",
  approvals: "approve deny permissions alerts notifications decisions",
  browser: "take over pages",
  goals: "heartbeat offers",
  schedules: "routines cron timers",
  agents: "skills subagents",
  memory: "remember notes",
  plugins: "watch services",
  secrets: "vault passwords",
  models: "api key provider claude openai gemini openrouter sign in",
  usage: "cost money budget tokens wallet funds",
  policy: "rules permissions allow deny",
  audit: "tool calls history security",
  logs: "events inbox outbox errors deliveries retry",
  checkpoints: "undo restore rollback files",
  system: "cpu memory disk tailscale remote access backup version update release notes",
  webhooks: "github stripe",
  mcp: "tools servers connectors",
};

export const SCREENS: readonly Target[] = [
  ...VIEWS.map((view) => ({
    id: `view:${view.id}`,
    kind: "Screen",
    label: view.label,
    detail: "",
    route: { view: view.id, param: null },
  })),
  {
    id: "new:conversation",
    kind: "New",
    label: "New conversation",
    detail: "",
    route: { view: "sessions", param: NEW_SESSION },
  },
  {
    id: "new:routine",
    kind: "New",
    label: "New routine",
    detail: "",
    route: { view: "schedules", param: NEW_ROUTINE },
  },
];

/** Lower is better; undefined when a word is nowhere in it. */
function rank(target: Target, words: readonly string[]): number | undefined {
  const label = target.label.toLowerCase();
  const also = target.kind === "Screen" ? (ALSO[target.route.view] ?? "") : "";
  const rest = `${target.detail} ${also} ${target.kind}`.toLowerCase();
  let total = 0;
  for (const word of words) {
    if (label.startsWith(word)) continue;
    if (label.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(word))) total += 1;
    else if (label.includes(word)) total += 2;
    else if (rest.split(/\s+/).some((part) => part.startsWith(word))) total += 4;
    else if (rest.includes(word)) total += 6;
    else return undefined;
  }
  return total;
}

/** The targets that have every word of QUERY, best first and otherwise in the order given. */
export function findTargets(targets: readonly Target[], query: string, limit: number): Target[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return targets
    .flatMap((target) => {
      const score = rank(target, words);
      return score === undefined ? [] : [{ target, score }];
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map(({ target }) => target);
}
