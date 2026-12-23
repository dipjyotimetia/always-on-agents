/** Hash routes: parse and format only (pure). The React hook is in use-route.ts. */

export const VIEW_IDS = [
  "overview",
  "live",
  "sessions",
  "approvals",
  "browser",
  "goals",
  "schedules",
  "agents",
  "memory",
  "mcp",
  "models",
  "plugins",
  "webhooks",
  "usage",
  "policy",
  "secrets",
  "audit",
  "logs",
  "checkpoints",
  "system",
] as const;

export type ViewId = (typeof VIEW_IDS)[number];

export type Route = { view: ViewId; param: string | null };

/** Props every view receives. */
export type ViewProps = { route: Route; navigate(route: Route): void };

export type ViewGroup = "Operate" | "Plan" | "Capabilities" | "Govern";

export type ViewMeta = {
  id: ViewId;
  label: string;
  /** Short label for the phone tab bar. */
  short: string;
  description: string;
  group: ViewGroup;
  /** Letter after `g` that jumps here. */
  key: string;
};

/** In sidebar order; digits 1-9 and 0 jump to the first ten. */
export const VIEWS: readonly ViewMeta[] = [
  {
    id: "overview",
    label: "Overview",
    short: "Overview",
    description: "What the agent is doing right now",
    group: "Operate",
    key: "o",
  },
  {
    id: "live",
    label: "Live runs",
    short: "Live",
    description: "Every model turn and tool call as it happens",
    group: "Operate",
    key: "l",
  },
  {
    id: "sessions",
    label: "Conversations",
    short: "Chat",
    description: "Talk to the agent and read past sessions",
    group: "Operate",
    key: "c",
  },
  {
    id: "approvals",
    label: "Approvals",
    short: "Approvals",
    description: "Actions waiting for your decision",
    group: "Operate",
    key: "a",
  },
  {
    id: "browser",
    label: "Browser",
    short: "Browser",
    description: "See the agent's browser and take it over",
    group: "Operate",
    key: "b",
  },
  {
    id: "goals",
    label: "Goals & outreach",
    short: "Goals",
    description: "Long-running goals, the heartbeat and unsolicited offers",
    group: "Plan",
    key: "g",
  },
  {
    id: "schedules",
    label: "Schedules",
    short: "Schedules",
    description: "Routines and timers",
    group: "Plan",
    key: "s",
  },
  {
    id: "agents",
    label: "Agents & skills",
    short: "Agents",
    description: "Custom agents and the skills they can load",
    group: "Capabilities",
    key: "k",
  },
  {
    id: "memory",
    label: "Memory",
    short: "Memory",
    description: "What the agent remembers",
    group: "Capabilities",
    key: "m",
  },
  {
    id: "mcp",
    label: "MCP servers",
    short: "MCP",
    description: "Outside tools the agent can use",
    group: "Capabilities",
    key: "t",
  },
  {
    id: "models",
    label: "Models",
    short: "Models",
    description: "Which provider answers, and signing in to it",
    group: "Capabilities",
    key: "f",
  },
  {
    id: "plugins",
    label: "Plugins",
    short: "Plugins",
    description: "What watches outside services for the agent",
    group: "Capabilities",
    key: "n",
  },
  {
    id: "webhooks",
    label: "Webhooks",
    short: "Webhooks",
    description: "Events from GitHub, Stripe and other services",
    group: "Capabilities",
    key: "w",
  },
  {
    id: "usage",
    label: "Usage",
    short: "Usage",
    description: "Tokens, estimated spend and the wallet",
    group: "Govern",
    key: "u",
  },
  {
    id: "policy",
    label: "Policy",
    short: "Policy",
    description: "What tools may do without asking",
    group: "Govern",
    key: "p",
  },
  {
    id: "secrets",
    label: "Secrets",
    short: "Secrets",
    description: "Secrets the agent may use, and every use",
    group: "Govern",
    key: "x",
  },
  {
    id: "audit",
    label: "Audit log",
    short: "Audit",
    description: "Who decided what, and every tool call",
    group: "Govern",
    key: "d",
  },
  {
    id: "logs",
    label: "Logs",
    short: "Logs",
    description: "Inbox events and outbound messages",
    group: "Govern",
    key: "e",
  },
  {
    id: "checkpoints",
    label: "Checkpoints",
    short: "Restore",
    description: "See and undo what the agent changed in its files",
    group: "Govern",
    key: "r",
  },
  {
    id: "system",
    label: "System",
    short: "System",
    description: "Host resources, this process and remote access",
    group: "Govern",
    key: "h",
  },
];

export const VIEW_GROUPS: readonly ViewGroup[] = ["Operate", "Plan", "Capabilities", "Govern"];

export function isViewId(value: string): value is ViewId {
  return VIEW_IDS.some((id) => id === value);
}

export function viewMeta(id: ViewId): ViewMeta {
  return (
    VIEWS.find((view) => view.id === id) ?? { id, label: id, short: id, description: "", group: "Operate", key: "" }
  );
}

/**
 * `#/sessions/ui%3Aabc` -> { view: "sessions", param: "ui:abc" }. Each segment is
 * decoded on its own and the rest are joined with "/", so memory paths keep
 * their slashes and session keys may contain any character. Unknown views go
 * to the overview; a malformed escape drops the parameter.
 */
export function parseHash(hash: string): Route {
  const [first = "", ...rest] = hash.replace(/^#\/?/, "").split("/");
  if (!isViewId(first)) return { view: "overview", param: null };
  if (rest.length === 0) return { view: first, param: null };
  try {
    const param = rest.map((segment) => decodeURIComponent(segment)).join("/");
    return { view: first, param: param === "" ? null : param };
  } catch {
    return { view: first, param: null };
  }
}

export function formatRoute(route: Route): string {
  if (route.param === null || route.param === "") return `#/${route.view}`;
  return `#/${route.view}/${route.param
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}

/** Link to a session's tab in the agent's browser. */
export function browserHref(sessionKey: string): string {
  return formatRoute({ view: "browser", param: sessionKey });
}

/** Link to the form for a new routine, starting on `source` when given. Routine names have no spaces. */
export const NEW_ROUTINE = "new routine";
export function newRoutineHref(source: string): string {
  return formatRoute({ view: "schedules", param: `${NEW_ROUTINE}/${source}` });
}

/** The page to start a conversation on. Session keys have no spaces, so it is never one of them. */
export const NEW_SESSION = "new conversation";

/** Link to a conversation. */
export function sessionHref(sessionKey: string): string {
  return formatRoute({ view: "sessions", param: sessionKey });
}
