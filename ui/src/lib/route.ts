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

/** `query` holds the tab, filters and search of a view, so that a link opens it the same way. Absent when there are none. */
export type Route = { view: ViewId; param: string | null; query?: Readonly<Record<string, string>> };

/** Props every view receives. */
export type ViewProps = { route: Route; navigate(route: Route): void };

export type ViewGroup = "Operate" | "Plan" | "Capabilities" | "Govern";

export type ViewMeta = {
  id: ViewId;
  label: string;
  /** Short label for the phone tab bar. */
  short: string;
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
    group: "Operate",
    key: "o",
  },
  {
    id: "live",
    label: "Live runs",
    short: "Live",
    group: "Operate",
    key: "l",
  },
  {
    id: "sessions",
    label: "Conversations",
    short: "Chat",
    group: "Operate",
    key: "c",
  },
  {
    id: "approvals",
    label: "Approvals",
    short: "Approvals",
    group: "Operate",
    key: "a",
  },
  {
    id: "browser",
    label: "Browser",
    short: "Browser",
    group: "Operate",
    key: "b",
  },
  {
    id: "goals",
    label: "Goals",
    short: "Goals",
    group: "Plan",
    key: "g",
  },
  {
    id: "schedules",
    label: "Schedules",
    short: "Schedules",
    group: "Plan",
    key: "s",
  },
  {
    id: "agents",
    label: "Agents & skills",
    short: "Agents",
    group: "Capabilities",
    key: "k",
  },
  {
    id: "memory",
    label: "Memory",
    short: "Memory",
    group: "Capabilities",
    key: "m",
  },
  {
    id: "mcp",
    label: "MCP servers",
    short: "MCP",
    group: "Capabilities",
    key: "t",
  },
  {
    id: "models",
    label: "Models",
    short: "Models",
    group: "Capabilities",
    key: "f",
  },
  {
    id: "plugins",
    label: "Plugins",
    short: "Plugins",
    group: "Capabilities",
    key: "n",
  },
  {
    id: "webhooks",
    label: "Webhooks",
    short: "Webhooks",
    group: "Capabilities",
    key: "w",
  },
  {
    id: "usage",
    label: "Usage",
    short: "Usage",
    group: "Govern",
    key: "u",
  },
  {
    id: "policy",
    label: "Policy",
    short: "Policy",
    group: "Govern",
    key: "p",
  },
  {
    id: "secrets",
    label: "Secrets",
    short: "Secrets",
    group: "Govern",
    key: "x",
  },
  {
    id: "audit",
    label: "Audit log",
    short: "Audit",
    group: "Govern",
    key: "d",
  },
  {
    id: "logs",
    label: "Logs",
    short: "Logs",
    group: "Govern",
    key: "e",
  },
  {
    id: "checkpoints",
    label: "Checkpoints",
    short: "Checkpoints",
    group: "Govern",
    key: "r",
  },
  {
    id: "system",
    label: "System",
    short: "System",
    group: "Govern",
    key: "h",
  },
];

export const VIEW_GROUPS: readonly ViewGroup[] = ["Operate", "Plan", "Capabilities", "Govern"];

function isViewId(value: string): value is ViewId {
  return VIEW_IDS.some((id) => id === value);
}

export function viewMeta(id: ViewId): ViewMeta {
  return VIEWS.find((view) => view.id === id) ?? { id, label: id, short: id, group: "Operate", key: "" };
}

/**
 * `#/sessions/ui%3Aabc` -> { view: "sessions", param: "ui:abc" }. Each segment is
 * decoded on its own and the rest are joined with "/", so memory paths keep
 * their slashes and session keys may contain any character. What follows a "?"
 * is the query. Unknown views go to the overview; a malformed escape drops the
 * parameter.
 */
export function parseHash(hash: string): Route {
  const [path = "", search = ""] = hash.replace(/^#\/?/, "").split("?", 2);
  const [first = "", ...rest] = path.split("/");
  if (!isViewId(first)) return { view: "overview", param: null };
  const query = Object.fromEntries(new URLSearchParams(search));
  return {
    view: first,
    param: decodeParam(rest),
    ...(Object.keys(query).length > 0 ? { query } : {}),
  };
}

function decodeParam(segments: readonly string[]): string | null {
  try {
    return segments.map((segment) => decodeURIComponent(segment)).join("/") || null;
  } catch {
    return null;
  }
}

export function formatRoute({ view, param, query }: Route): string {
  const path = param ? `/${param.split("/").map(encodeURIComponent).join("/")}` : "";
  const search = new URLSearchParams(query).toString();
  return `#/${view}${path}${search ? `?${search}` : ""}`;
}

/** The route with `key` set to `value`, or without it when the value is empty. */
export function withQuery(route: Route, key: string, value: string): Route {
  const { query, ...rest } = route;
  const next: Record<string, string> = { ...query, [key]: value };
  if (!value) delete next[key];
  return Object.keys(next).length > 0 ? { ...rest, query: next } : rest;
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
