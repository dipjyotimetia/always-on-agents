import { useEffect, useMemo, useRef } from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { api } from "../../../src/http/ui/contract.js";
import type {
  AuditResponse,
  EventsResponse,
  OutboxResponse,
  SessionsResponse,
  ToolCallShow,
  ToolCallsResponse,
} from "../../../src/http/ui/types.js";
import { thisDevice } from "./alerts.js";
import { keys } from "./query-keys.js";
import { usePollInterval } from "./stream-status.js";
import { useToast } from "./toast.js";
import { ApiError, call, errorText } from "./api.js";

export { keys };

/**
 * Poll intervals for when the live feed is down. While it is up, "changed"
 * frames refetch what changed and these drop to a slow safety net
 * (usePollInterval). The system view always polls: host metrics have no events.
 */
const DASHBOARD_POLL_MS = 6_000;
const APPROVALS_POLL_MS = 10_000;
const SYSTEM_POLL_MS = 10_000;
const SESSION_POLL_MS = 6_000;

/** Pages and plugins change outside the database, so these have no change topic either. */
const PLUGINS_POLL_MS = 15_000;
const SIGN_IN_POLL_MS = 3_000;
const BROWSER_TABS_POLL_MS = 4_000;
const BROWSER_HELD_POLL_MS = 1_500;

export const useDashboard = () =>
  useQuery({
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
  outbox: data.pages.flatMap((page) => page.outbox),
  receiver: data.pages[0]?.receiver ?? true,
});

/**
 * Paged lists: newest first, one page fetched per "Load more". A refetch reloads every loaded page. With Q, the
 * server looks through everything it has; the rows from before stay on screen until it has answered.
 */
export const useSessions = (q = "") =>
  useInfiniteQuery({
    queryKey: keys.sessionSearch(q),
    queryFn: ({ signal, pageParam }) =>
      call(api.sessions, { query: { q, ...(pageParam ? { cursor: pageParam } : {}) } }, signal),
    placeholderData: keepPreviousData,
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    select: allSessions,
  });

/** What a conversation is called where only its key is at hand: its title when it is a recent one, or the key. */
export function useSessionName(): (key: string) => string {
  const recent = useSessions().data?.sessions;
  return (key) => recent?.find((row) => row.sessionKey === key)?.title ?? key;
}

export const useSessionDetail = (key: string | null) =>
  useQuery({
    queryKey: keys.session(key ?? ""),
    queryFn: ({ signal }) => call(api.session, { query: { key: key ?? "" } }, signal),
    enabled: key !== null,
    refetchInterval: usePollInterval(SESSION_POLL_MS),
    retry: false,
  });

export const useApprovals = () =>
  useQuery({
    queryKey: keys.approvals,
    queryFn: ({ signal }) => call(api.approvals, {}, signal),
    refetchInterval: usePollInterval(APPROVALS_POLL_MS),
  });

export const useAlerts = () =>
  useQuery({
    queryKey: keys.alerts,
    queryFn: ({ signal }) => call(api.alerts, {}, signal),
  });

/** The id the agent knows this device by, or null while it gets no alerts. */
export const useThisDevice = () => useQuery({ queryKey: [...keys.alerts, "here"], queryFn: () => thisDevice() });

export const useTasks = () =>
  useQuery({
    queryKey: keys.tasks,
    queryFn: ({ signal }) => call(api.tasks, {}, signal),
    refetchInterval: usePollInterval(APPROVALS_POLL_MS),
  });

export const useSchedules = () =>
  useQuery({
    queryKey: keys.schedules,
    queryFn: ({ signal }) => call(api.schedules, {}, signal),
  });

export const useCatalog = () =>
  useQuery({
    queryKey: keys.catalog,
    queryFn: ({ signal }) => call(api.catalog, {}, signal),
  });

export const useMemoryFiles = () =>
  useQuery({
    queryKey: keys.memory,
    queryFn: ({ signal }) => call(api.memory, {}, signal),
  });

/** `leaving`: it is being deleted, and asking for it again would only bring an error. */
export const useMemoryFile = (path: string, leaving = false) =>
  useQuery({
    queryKey: keys.memoryFile(path),
    queryFn: ({ signal }) => call(api.memoryFile, { query: { path } }, signal),
    enabled: !leaving,
    retry: false,
  });

export const useUsage = (days: number) =>
  useQuery({
    queryKey: keys.usage(days),
    queryFn: ({ signal }) => call(api.usage, { query: { days } }, signal),
    placeholderData: keepPreviousData,
  });

export const useWallet = () =>
  useQuery({
    queryKey: keys.wallet,
    queryFn: ({ signal }) => call(api.wallet, {}, signal),
  });

export const usePolicy = () =>
  useQuery({
    queryKey: keys.policy,
    queryFn: ({ signal }) => call(api.policy, {}, signal),
  });

export const useRules = () =>
  useQuery({
    queryKey: keys.rules,
    queryFn: ({ signal }) => call(api.rules, {}, signal),
  });

export const useAudit = () =>
  useInfiniteQuery({
    queryKey: keys.audit,
    queryFn: ({ signal, pageParam }) => call(api.audit, { query: pageParam ? { cursor: pageParam } : {} }, signal),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    select: allEntries,
  });

export const useToolCalls = (show: ToolCallShow) =>
  useInfiniteQuery({
    queryKey: [...keys.toolCalls, show],
    queryFn: ({ signal, pageParam }) =>
      call(api.toolCalls, { query: pageParam ? { show, cursor: pageParam } : { show } }, signal),
    placeholderData: keepPreviousData,
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    select: allCalls,
  });

export const useRoutineHistory = (name: string) =>
  useQuery({
    queryKey: keys.routineHistory(name),
    queryFn: ({ signal }) => call(api.routineHistory, { params: { name } }, signal),
  });

export const useSecrets = () =>
  useQuery({
    queryKey: keys.secrets,
    queryFn: ({ signal }) => call(api.secrets, {}, signal),
  });

export const useEvents = (status: string, q: string) =>
  useInfiniteQuery({
    queryKey: keys.events(status, q),
    placeholderData: keepPreviousData,
    queryFn: ({ signal, pageParam }) =>
      call(api.events, { query: { status, q, ...(pageParam ? { cursor: pageParam } : {}) } }, signal),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    select: allEvents,
  });

export const useOutbox = (q: string) =>
  useInfiniteQuery({
    queryKey: keys.outboxSearch(q),
    placeholderData: keepPreviousData,
    queryFn: ({ signal, pageParam }) =>
      call(api.outbox, { query: { q, ...(pageParam ? { cursor: pageParam } : {}) } }, signal),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    select: allOutbox,
  });

export const useGoals = () =>
  useQuery({
    queryKey: keys.goals,
    queryFn: ({ signal }) => call(api.goals, {}, signal),
  });

export const useSystem = () =>
  useQuery({
    queryKey: keys.system,
    queryFn: ({ signal }) => call(api.system, {}, signal),
    refetchInterval: SYSTEM_POLL_MS,
  });

/** The server asks GitHub every few hours by itself; the page only reads what it knows. */
export const useUpdates = () =>
  useQuery({
    queryKey: keys.updates,
    queryFn: ({ signal }) => call(api.updates, {}, signal),
  });

/** A sign-in can end in the browser alone, so it is watched while one waits. */
export const useModelProviders = () =>
  useQuery({
    queryKey: keys.models,
    queryFn: ({ signal }) => call(api.modelProviders, {}, signal),
    refetchInterval: ({ state }) =>
      state.data?.providers.some((provider) => provider.signIn?.pending) ? SIGN_IN_POLL_MS : false,
  });

export const usePlugins = () =>
  useQuery({
    queryKey: keys.plugins,
    queryFn: ({ signal }) => call(api.plugins, {}, signal),
    refetchInterval: PLUGINS_POLL_MS,
  });

export const useWebhooks = () =>
  useQuery({
    queryKey: keys.webhooks,
    queryFn: ({ signal }) => call(api.webhooks, {}, signal),
  });

export const useCheckpoints = () =>
  useQuery({
    queryKey: keys.checkpoints,
    queryFn: ({ signal }) => call(api.checkpoints, {}, signal),
  });

/** Comparing reads the whole workspace, so it is not repeated on focus or on a timer. */
export const useCheckpoint = (id: string | null) =>
  useQuery({
    queryKey: keys.checkpoint(id ?? ""),
    queryFn: ({ signal }) => call(api.checkpoint, { params: { id: id ?? "" } }, signal),
    enabled: id !== null,
    refetchOnWindowFocus: false,
    retry: false,
  });

export const useBrowserTabs = () =>
  useQuery({
    queryKey: keys.browserTabs,
    queryFn: ({ signal }) => call(api.browserTabs, {}, signal),
    refetchInterval: BROWSER_TABS_POLL_MS,
  });

/** A picture of one tab, often while the operator has it. Pauses while this page is in the background. */
export const useBrowserFrame = (key: string | null) =>
  useQuery({
    queryKey: keys.browserFrame(key ?? ""),
    queryFn: ({ signal }) => call(api.browserFrame, { query: { key: key ?? "" } }, signal),
    enabled: key !== null,
    refetchInterval: (query) => (query.state.data?.held ? BROWSER_HELD_POLL_MS : BROWSER_TABS_POLL_MS),
    retry: false,
    // Pictures of signed-in pages are not worth keeping around.
    gcTime: 0,
  });

export const useOutreach = () =>
  useQuery({
    queryKey: keys.outreach,
    queryFn: ({ signal }) => call(api.outreach, {}, signal),
  });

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
  /** The server answered, but the answer is a no: said as a failure. */
  refused?: (result: TResult) => boolean;
  invalidates: readonly QueryKey[];
  onSuccess?: (result: TResult, args: TArgs) => void;
  /** Where to go next. Skipped when the operator has left meanwhile, so a slow answer does not take them away from where they are. */
  next?: (result: TResult, args: TArgs) => void;
}) {
  const shown = useRef(false);
  const pressed = useRef<Element | null>(null);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const client = useQueryClient();
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: options.run,
    onMutate: () => {
      pressed.current = document.activeElement;
    },
    onSuccess: (result, args) => {
      toast(
        typeof options.success === "string" ? options.success : options.success(result, args),
        options.refused?.(result),
      );
      invalidate(client, [keys.dashboard, ...options.invalidates]);
      options.onSuccess?.(result, args);
      if (shown.current) options.next?.(result, args);
    },
    onError: (error) => {
      toast(errorText(error), true);
      // Refused because it changed or went away meanwhile: show what is there now, also where no change is announced.
      if (error instanceof ApiError && error.status < 500) invalidate(client, [keys.dashboard, ...options.invalidates]);
    },
  });
  const { isPending } = mutation;
  // A button loses the focus while it is disabled: give it back once it works again.
  useEffect(() => {
    if (isPending) return;
    const button = pressed.current;
    pressed.current = null;
    if (button instanceof HTMLElement && document.activeElement === document.body)
      button.focus({ preventScroll: true });
  }, [isPending]);
  return mutation;
}
