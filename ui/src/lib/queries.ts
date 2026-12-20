import { useMutation, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type {
  ApprovalsResponse, CatalogResponse, DashboardSnapshot, EventsResponse, GoalsResponse, MemoryFileResponse,
  MemoryResponse, OutboxResponse, OutreachResponse, PolicyView, SchedulesResponse, SecretsView, SessionDetail,
  SessionsResponse, SystemStatus, UsageResponse, WalletView,
} from "../../../src/http/ui/types.js";
import { useToast } from "../components/Toasts.js";
import { apiGet, errorText } from "./api.js";

/** Query keys, one per endpoint. Prefixes (["session"], ["events"]) invalidate every variant. */
export const keys = {
  dashboard: ["dashboard"],
  sessions: ["sessions"],
  session: (key: string) => ["session", key],
  approvals: ["approvals"],
  schedules: ["schedules"],
  catalog: ["catalog"],
  memory: ["memory"],
  memoryFile: (path: string) => ["memory", "file", path],
  usage: (days: number) => ["usage", days],
  wallet: ["wallet"],
  policy: ["policy"],
  secrets: ["secrets"],
  events: (status: string) => ["events", status],
  outbox: ["outbox"],
  goals: ["goals"],
  outreach: ["outreach"],
  system: ["system"],
} as const;

/** The shell polls the dashboard on every view: it feeds the paused pill, badges and tab title. */
export const DASHBOARD_POLL_MS = 6_000;
export const APPROVALS_POLL_MS = 10_000;
export const SYSTEM_POLL_MS = 10_000;
export const SESSION_POLL_MS = 6_000;

export const useDashboard = () => useQuery({
  queryKey: keys.dashboard,
  queryFn: ({ signal }) => apiGet<DashboardSnapshot>("/api/dashboard", signal),
  refetchInterval: DASHBOARD_POLL_MS,
});

export const useSessions = () => useQuery({
  queryKey: keys.sessions,
  queryFn: ({ signal }) => apiGet<SessionsResponse>("/api/sessions", signal),
});

export const useSessionDetail = (key: string | null) => useQuery({
  queryKey: keys.session(key ?? ""),
  queryFn: ({ signal }) => apiGet<SessionDetail>(`/api/session?key=${encodeURIComponent(key ?? "")}`, signal),
  enabled: key !== null,
  refetchInterval: SESSION_POLL_MS,
  retry: false,
});

export const useApprovals = () => useQuery({
  queryKey: keys.approvals,
  queryFn: ({ signal }) => apiGet<ApprovalsResponse>("/api/approvals", signal),
  refetchInterval: APPROVALS_POLL_MS,
});

export const useSchedules = () => useQuery({
  queryKey: keys.schedules,
  queryFn: ({ signal }) => apiGet<SchedulesResponse>("/api/schedules", signal),
});

export const useCatalog = () => useQuery({
  queryKey: keys.catalog,
  queryFn: ({ signal }) => apiGet<CatalogResponse>("/api/catalog", signal),
});

export const useMemoryFiles = () => useQuery({
  queryKey: keys.memory,
  queryFn: ({ signal }) => apiGet<MemoryResponse>("/api/memory", signal),
});

export const useMemoryFile = (path: string | null) => useQuery({
  queryKey: keys.memoryFile(path ?? ""),
  queryFn: ({ signal }) => apiGet<MemoryFileResponse>(`/api/memory/file?path=${encodeURIComponent(path ?? "")}`, signal),
  enabled: path !== null,
  retry: false,
});

export const useUsage = (days: number) => useQuery({
  queryKey: keys.usage(days),
  queryFn: ({ signal }) => apiGet<UsageResponse>(`/api/usage?days=${days}`, signal),
});

export const useWallet = () => useQuery({
  queryKey: keys.wallet,
  queryFn: ({ signal }) => apiGet<WalletView>("/api/wallet", signal),
});

export const usePolicy = () => useQuery({
  queryKey: keys.policy,
  queryFn: ({ signal }) => apiGet<PolicyView>("/api/policy", signal),
});

export const useSecrets = () => useQuery({
  queryKey: keys.secrets,
  queryFn: ({ signal }) => apiGet<SecretsView>("/api/secrets", signal),
});

export const useEvents = (status: string) => useQuery({
  queryKey: keys.events(status),
  queryFn: ({ signal }) => apiGet<EventsResponse>(`/api/events${status ? `?status=${encodeURIComponent(status)}` : ""}`, signal),
});

export const useOutbox = () => useQuery({
  queryKey: keys.outbox,
  queryFn: ({ signal }) => apiGet<OutboxResponse>("/api/outbox", signal),
});

export const useGoals = () => useQuery({
  queryKey: keys.goals,
  queryFn: ({ signal }) => apiGet<GoalsResponse>("/api/goals", signal),
});

export const useSystem = () => useQuery({
  queryKey: keys.system,
  queryFn: ({ signal }) => apiGet<SystemStatus>("/api/system", signal),
  refetchInterval: SYSTEM_POLL_MS,
});

export const useOutreach = () => useQuery({
  queryKey: keys.outreach,
  queryFn: ({ signal }) => apiGet<OutreachResponse>("/api/outreach", signal),
});

/** What a finished run can change. */
export const RUN_END_KEYS: readonly QueryKey[] = [
  keys.dashboard, ["session"], keys.sessions, keys.approvals, keys.schedules, ["events"], keys.outbox, keys.goals, keys.outreach,
  keys.catalog, ["usage"], keys.wallet, keys.memory,
];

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
