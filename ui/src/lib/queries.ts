import { useMemo } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { api } from "../../../src/http/ui/contract.js";
import type {
  AuditResponse, ChangeTopic, EventsResponse, OutboxResponse, SessionsResponse, ToolCallShow, ToolCallsResponse,
} from "../../../src/http/ui/types.js";
import { usePollInterval } from "./stream-status.js";
import { useToast } from "../components/Toasts.js";
import { call, errorText } from "./api.js";

/** Query keys, one per endpoint. Prefixes (["session"], ["events"]) invalidate every variant. */
export const keys = {
  dashboard: ["dashboard"],
  sessions: ["sessions"],
  session: (key: string) => ["session", key],
  approvals: ["approvals"],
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
  events: (status: string) => ["events", status],
  outbox: ["outbox"],
  goals: ["goals"],
  outreach: ["outreach"],
  system: ["system"],
  plugins: ["plugins"],
  webhooks: ["webhooks"],
  checkpoints: ["checkpoints"],
  checkpoint: (id: string) => ["checkpoints", "detail", id],
  browserTabs: ["browser", "tabs"],
  browserFrame: (key: string) => ["browser", "frame", key],
} as const;

/**
 * Poll intervals for when the live feed is down. While it is up, "changed"
 * frames refetch what changed and these drop to a slow safety net
 * (usePollInterval). The system view always polls: host metrics have no events.
 */
export const DASHBOARD_POLL_MS = 6_000;
export const APPROVALS_POLL_MS = 10_000;
export const SYSTEM_POLL_MS = 10_000;
export const SESSION_POLL_MS = 6_000;

/** Pages and plugins change outside the database, so these have no change topic either. */
export const PLUGINS_POLL_MS = 15_000;
export const BROWSER_TABS_POLL_MS = 4_000;
export const BROWSER_HELD_POLL_MS = 1_500;

export const useDashboard = () => useQuery({
  queryKey: keys.dashboard,
  queryFn: ({ signal }) => call(api.dashboard, {}, signal),
  refetchInterval: usePollInterval(DASHBOARD_POLL_MS),
});

/** MCP server names by id. */
export function useMcpNames(): ReadonlyMap<string, string> {
  const servers = useDashboard().data?.mcp.servers;
  return useMemo(() => new Map((servers ?? []).map((server) => [server.id, server.name])), [servers]);
}

// Kept outside the hooks: with a new function on each render, TanStack Query would join the pages every time.
type Pages<T> = { pages: T[] };
const allSessions = (data: Pages<SessionsResponse>) => ({ sessions: data.pages.flatMap((page) => page.sessions) });
const allEntries = (data: Pages<AuditResponse>) => ({ entries: data.pages.flatMap((page) => page.entries) });
const allCalls = (data: Pages<ToolCallsResponse>) => ({ calls: data.pages.flatMap((page) => page.calls) });
const allEvents = (data: Pages<EventsResponse>) => ({ events: data.pages.flatMap((page) => page.events) });
const allOutbox = (data: Pages<OutboxResponse>) => ({
  outbox: data.pages.flatMap((page) => page.outbox), receiver: data.pages[0]?.receiver ?? true,
});

/** Paged lists: newest first, one page fetched per "Load more". A refetch reloads every loaded page. */
export const useSessions = () => useInfiniteQuery({
  queryKey: keys.sessions,
  queryFn: ({ signal, pageParam }) => call(api.sessions, { query: pageParam ? { cursor: pageParam } : {} }, signal),
  initialPageParam: "",
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  select: allSessions,
});

export const useSessionDetail = (key: string | null) => useQuery({
  queryKey: keys.session(key ?? ""),
  queryFn: ({ signal }) => call(api.session, { query: { key: key ?? "" } }, signal),
  enabled: key !== null,
  refetchInterval: usePollInterval(SESSION_POLL_MS),
  retry: false,
});

export const useApprovals = () => useQuery({
  queryKey: keys.approvals,
  queryFn: ({ signal }) => call(api.approvals, {}, signal),
  refetchInterval: usePollInterval(APPROVALS_POLL_MS),
});

export const useTasks = () => useQuery({
  queryKey: keys.tasks,
  queryFn: ({ signal }) => call(api.tasks, {}, signal),
  refetchInterval: usePollInterval(APPROVALS_POLL_MS),
});

export const useSchedules = () => useQuery({
  queryKey: keys.schedules,
  queryFn: ({ signal }) => call(api.schedules, {}, signal),
});

export const useCatalog = () => useQuery({
  queryKey: keys.catalog,
  queryFn: ({ signal }) => call(api.catalog, {}, signal),
});

export const useMemoryFiles = () => useQuery({
  queryKey: keys.memory,
  queryFn: ({ signal }) => call(api.memory, {}, signal),
});

export const useMemoryFile = (path: string | null) => useQuery({
  queryKey: keys.memoryFile(path ?? ""),
  queryFn: ({ signal }) => call(api.memoryFile, { query: { path: path ?? "" } }, signal),
  enabled: path !== null,
  retry: false,
});

export const useUsage = (days: number) => useQuery({
  queryKey: keys.usage(days),
  queryFn: ({ signal }) => call(api.usage, { query: { days } }, signal),
});

export const useWallet = () => useQuery({
  queryKey: keys.wallet,
  queryFn: ({ signal }) => call(api.wallet, {}, signal),
});

export const usePolicy = () => useQuery({
  queryKey: keys.policy,
  queryFn: ({ signal }) => call(api.policy, {}, signal),
});

export const useRules = () => useQuery({
  queryKey: keys.rules,
  queryFn: ({ signal }) => call(api.rules, {}, signal),
});

export const useAudit = () => useInfiniteQuery({
  queryKey: keys.audit,
  queryFn: ({ signal, pageParam }) => call(api.audit, { query: pageParam ? { cursor: pageParam } : {} }, signal),
  initialPageParam: "",
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  select: allEntries,
});

export const useToolCalls = (show: ToolCallShow) => useInfiniteQuery({
  queryKey: [...keys.toolCalls, show],
  queryFn: ({ signal, pageParam }) => call(api.toolCalls, { query: pageParam ? { show, cursor: pageParam } : { show } }, signal),
  initialPageParam: "",
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  select: allCalls,
});

export const useRoutineHistory = (name: string) => useQuery({
  queryKey: keys.routineHistory(name),
  queryFn: ({ signal }) => call(api.routineHistory, { params: { name } }, signal),
});

export const useSecrets = () => useQuery({
  queryKey: keys.secrets,
  queryFn: ({ signal }) => call(api.secrets, {}, signal),
});

export const useEvents = (status: string) => useInfiniteQuery({
  queryKey: keys.events(status),
  queryFn: ({ signal, pageParam }) => call(api.events, { query: { status, ...(pageParam ? { cursor: pageParam } : {}) } }, signal),
  initialPageParam: "",
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  select: allEvents,
});

export const useOutbox = () => useInfiniteQuery({
  queryKey: keys.outbox,
  queryFn: ({ signal, pageParam }) => call(api.outbox, { query: pageParam ? { cursor: pageParam } : {} }, signal),
  initialPageParam: "",
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  select: allOutbox,
});

export const useGoals = () => useQuery({
  queryKey: keys.goals,
  queryFn: ({ signal }) => call(api.goals, {}, signal),
});

export const useSystem = () => useQuery({
  queryKey: keys.system,
  queryFn: ({ signal }) => call(api.system, {}, signal),
  refetchInterval: SYSTEM_POLL_MS,
});

export const usePlugins = () => useQuery({
  queryKey: keys.plugins,
  queryFn: ({ signal }) => call(api.plugins, {}, signal),
  refetchInterval: PLUGINS_POLL_MS,
});

export const useWebhooks = () => useQuery({
  queryKey: keys.webhooks,
  queryFn: ({ signal }) => call(api.webhooks, {}, signal),
});

export const useCheckpoints = () => useQuery({
  queryKey: keys.checkpoints,
  queryFn: ({ signal }) => call(api.checkpoints, {}, signal),
});

/** Comparing reads the whole workspace, so it is not repeated on focus or on a timer. */
export const useCheckpoint = (id: string | null) => useQuery({
  queryKey: keys.checkpoint(id ?? ""),
  queryFn: ({ signal }) => call(api.checkpoint, { params: { id: id ?? "" } }, signal),
  enabled: id !== null,
  refetchOnWindowFocus: false,
  retry: false,
});

export const useBrowserTabs = () => useQuery({
  queryKey: keys.browserTabs,
  queryFn: ({ signal }) => call(api.browserTabs, {}, signal),
  refetchInterval: BROWSER_TABS_POLL_MS,
});

/** A picture of one tab, often while the operator has it. Pauses while this page is in the background. */
export const useBrowserFrame = (key: string | null) => useQuery({
  queryKey: keys.browserFrame(key ?? ""),
  queryFn: ({ signal }) => call(api.browserFrame, { query: { key: key ?? "" } }, signal),
  enabled: key !== null,
  refetchInterval: (query) => (query.state.data?.held ? BROWSER_HELD_POLL_MS : BROWSER_TABS_POLL_MS),
  retry: false,
  // Pictures of signed-in pages are not worth keeping around.
  gcTime: 0,
});

export const useOutreach = () => useQuery({
  queryKey: keys.outreach,
  queryFn: ({ signal }) => call(api.outreach, {}, signal),
});

/** What each "changed" topic of the live feed can change. */
export const TOPIC_KEYS: Record<ChangeTopic, readonly QueryKey[]> = {
  events: [keys.dashboard, ["events"], keys.tasks, keys.webhooks],
  outbox: [keys.dashboard, keys.outbox],
  approvals: [keys.dashboard, keys.approvals, ["session"], keys.tasks],
  sessions: [keys.dashboard, keys.sessions, ["session"]],
  runs: [keys.dashboard, keys.sessions, ["session"], ["usage"]],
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

export function invalidate(client: QueryClient, queryKeys: readonly QueryKey[]): void {
  for (const queryKey of queryKeys) void client.invalidateQueries({ queryKey });
}

/**
 * A write: on success it toasts and invalidates the queries it affects; on
 * failure it toasts the server's error. isPending disables its buttons.
 */
export function useAction<TArgs, TResult>(options: {
  run: (args: TArgs) => Promise<TResult>;
  success: string | ((result: TResult, args: TArgs) => string);
  invalidates: readonly QueryKey[];
  onSuccess?: (result: TResult, args: TArgs) => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: options.run,
    onSuccess: (result, args) => {
      toast(typeof options.success === "string" ? options.success : options.success(result, args));
      invalidate(client, [keys.dashboard, ...options.invalidates]);
      options.onSuccess?.(result, args);
    },
    onError: (error) => toast(errorText(error), true),
  });
}
