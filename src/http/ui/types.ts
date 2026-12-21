/**
 * Wire types of the control API: every response shape the UI reads. This file
 * imports nothing, so the browser bundle can share it with the server without
 * reaching node:* or bun:sqlite. The server's read models are annotated with
 * these types, so a change to a query that breaks the UI fails to compile.
 */

export type JsonObject = Record<string, unknown>;

/* ---------- live feed ---------- */

export type LiveEventType =
  | "run.start" | "run.agent" | "turn" | "text" | "tool.start" | "tool.end" | "run.end";

export type LiveEvent = {
  seq: number;
  at: string;
  runId: string;
  sessionKey: string;
  type: LiveEventType;
  /** 0 for the run itself, 1+ for its subagents. */
  depth: number;
  agent?: string;
  data: Record<string, unknown>;
};

export type ActiveRun = {
  id: string;
  sessionKey: string;
  agent: string;
  sources: string[];
  startedAt: string;
  turns: number;
  tokens: number;
  toolCalls: number;
  current?: string;
  lastActivityAt: string;
};

/** First frame of /api/stream. */
export type StreamHello = { epoch: string; seq: number; active: ActiveRun[] };

/* ---------- auth ---------- */

export type Operator =
  | { via: "secret"; expiresAt?: number }
  | { via: "password"; expiresAt: number }
  | { via: "tailscale"; login: string; name: string; node: string };

export type WhoamiResponse = {
  operator: Operator | null;
  passwordConfigured: boolean;
  loginAllowed: boolean;
  agentName: string;
  tailscale: { enabled: boolean; hostname: string | null };
};

/* ---------- sessions ---------- */

export type SessionListRow = {
  sessionKey: string;
  inboxId: string;
  status: string;
  tainted: number;
  updatedAt: string;
  summary: string;
  messages: number;
  runs: number;
  costUsd: number;
  lastOutcome: string | null;
  pendingApprovals: number;
};

export type SessionRunRow = {
  id: number;
  outcome: string;
  silenceReason: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  agent: string | null;
  createdAt: string;
  /** OpenTelemetry trace id of the run, when telemetry was on. */
  traceId: string | null;
  /** Link built from TRACE_URL_TEMPLATE, when set. */
  traceUrl: string | null;
};

export type SessionEventRow = {
  id: number;
  source: string;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  payload: string;
};

/** A transcript entry as the UI shows it: the stored message with its content clipped. */
export type TranscriptEntry = JsonObject & { content: string };

export type SessionDetail = {
  sessionKey: string;
  inboxId: string;
  status: string;
  tainted: boolean;
  updatedAt: string | null;
  summary: string | null;
  engine: "claude-agent-sdk" | "native";
  transcript: TranscriptEntry[];
  runs: SessionRunRow[];
  events: SessionEventRow[];
};

export type SessionsResponse = { sessions: SessionListRow[] };

export type SendMessageResponse = { ok: true; sessionKey: string; eventId: number | null };

/* ---------- approvals ---------- */

export type ApprovalRow = {
  id: string;
  sessionKey: string;
  toolName: string;
  arguments: string;
  status: string;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  executedAt: string | null;
  result: string;
};

export type ApprovalsResponse = { approvals: ApprovalRow[] };

/* ---------- schedules ---------- */

export type TimerRow = {
  id: number;
  kind: string;
  dueAt: string;
  everySeconds: number | null;
  cron: string | null;
  status: string;
  sessionKey: string | null;
  payload: string;
  updatedAt: string;
};

export type RoutineRow = {
  name: string;
  instruction: string;
  timer_id: number;
  due_at: string;
  every_s: number | null;
  cron: string | null;
  agent: string | null;
  skill: string | null;
  status: "active" | "cancelled";
};

export type LastRun = { outcome: string; created_at: string };

export type RoutineWithLastRun = RoutineRow & { lastRun: LastRun | null };

export type SchedulesResponse = { routines: RoutineWithLastRun[]; timers: TimerRow[] };

/* ---------- agents and skills ---------- */

export type AgentCard = {
  name: string;
  description: string;
  tools: string[] | null;
  model: string | null;
  maxTurns: number | null;
  prompt: string;
};

export type SkillCard = { name: string; description: string; content: string };

export type CatalogResponse = { agents: AgentCard[]; skills: SkillCard[]; pendingSkills: SkillCard[] };

/* ---------- memory ---------- */

export type MemoryFileRow = { path: string; bytes: number; updatedAt: string };
export type MemoryResponse = { files: MemoryFileRow[] };
export type MemoryFileResponse = { path: string; content: string };

/* ---------- usage and wallet ---------- */

export type UsageRow = {
  day: string;
  agent: string;
  runs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
};

export type UsageTotals = { runs: number; tokensIn: number; tokensOut: number; costUsd: number };

export type UsageResponse = { days: number; rows: UsageRow[]; totals: UsageTotals };

export type LedgerKind = "fund" | "debit" | "hold" | "release" | "commit" | "transfer_in" | "transfer_out";
export type LedgerActor = "operator" | "runtime" | "approval" | "tool";

export type WalletEntryView = {
  id: number;
  kind: LedgerKind;
  amountUsd: number;
  reason: string;
  actor: LedgerActor;
  createdAt: string;
  expiresAt: string | null;
};

export type WalletView = {
  open: boolean;
  availableMicros: number;
  heldMicros: number;
  spentMicros: number;
  creditedMicros: number;
  accountId: string;
  availableUsd: number;
  heldUsd: number;
  spentUsd: number;
  creditedUsd: number;
  entries: WalletEntryView[];
};

export type FundWalletResponse = { ok: true; wallet: WalletView };

/* ---------- policy ---------- */

export type Decision = "allow" | "ask" | "deny";

export type PolicyRule = {
  tool: string;
  command?: string | undefined;
  path?: string | undefined;
  host?: string | undefined;
  decision: Decision;
  reason?: string | undefined;
};

export type Policy = {
  rules: PolicyRule[];
  defaults: Record<string, Decision>;
  escalateWhenTainted: string[];
};

export type PolicyView =
  | { path: string; custom: boolean; policy: Policy; error: null }
  | { path: string; custom: boolean; policy: null; error: string };

/* ---------- secrets ---------- */

export type SecretAuditOutcome = "requested" | "denied" | "used" | "failed";

export type SecretAccessRow = {
  id: number;
  at: string;
  secret: string;
  sessionKey: string;
  tool: string;
  target: string;
  outcome: SecretAuditOutcome;
  deferredId: string | null;
  detail: string | null;
};

export type VaultEntryView = {
  name: string;
  kind: string;
  label: string;
  version: number;
  status: string;
  expiresAt: string | null;
  keyId: string;
};

export type SecretsView = {
  path: string;
  onePassword: boolean;
  /** Catalog entries; read with guards, since their shape follows secrets.json. */
  catalog: JsonObject[];
  error: string | null;
  audit: SecretAccessRow[];
  vault: VaultEntryView[];
};

/* ---------- system status and remote access ---------- */

export type DiskUsage = {
  /** What lives there: "data" (DATA_DIR) or "workspace" (WORKSPACE_DIR). */
  label: string;
  path: string;
  totalBytes: number;
  freeBytes: number;
  usedPercent: number;
};

export type HostStatus = {
  hostname: string;
  platform: string;
  release: string;
  arch: string;
  cpuCount: number;
  cpuModel: string;
  /** 1, 5 and 15 minute load averages (zeros on Windows). */
  loadAverage: [number, number, number];
  /** Busy share of all CPUs since the previous sample (or since boot on the first). */
  cpuPercent: number;
  memory: { totalBytes: number; availableBytes: number; usedPercent: number };
  swap: { totalBytes: number; freeBytes: number } | null;
  uptimeSeconds: number;
  /** Processes on the host (or in the container's PID namespace); null where /proc is missing. */
  processCount: number | null;
  /** True in a Docker or Podman container: host figures then describe the container's view. */
  container: boolean;
  /** cgroup v2 memory limit and use, when this process runs under one with a limit. */
  cgroup: { memoryLimitBytes: number | null; memoryUsedBytes: number | null; cpuLimit: number | null } | null;
};

export type ProcessStatus = {
  pid: number;
  uptimeSeconds: number;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  /** One core is 100. */
  cpuPercent: number;
  /** Event-loop delay in milliseconds; null where the runtime cannot measure it. */
  eventLoopDelayMs: { mean: number; p99: number; max: number } | null;
  /** Direct child processes (commands, MCP servers, the browser); null where /proc is missing. */
  childCount: number | null;
  runningAsRoot: boolean;
  runtime: string;
  appVersion: string;
};

export type LoopStatus = { name: string; ok: boolean; ageMs: number | null; detail: string | null };

export type QueueStatus = {
  stopped: boolean;
  events: Record<string, number>;
  outboxPending: number;
  deferredPending: number;
  runsToday: number;
  tokensToday: number;
  activeRuns: number;
};

export type ExposureSeverity = "high" | "warn" | "info";

export type ExposureFinding = {
  id: string;
  severity: ExposureSeverity;
  message: string;
  /** What to change, when there is something to change. */
  fix: string | null;
};

export type ListenerView = {
  kind: "tcp" | "unix" | "serve-socket";
  address: string;
  /** Who can reach it: this machine, the tailnet, the local network, or every interface. */
  scope: "local" | "tailnet" | "lan" | "all";
};

export type ExposureReport = {
  /** ok: nothing to act on; review: warnings; exposed: at least one high finding. */
  posture: "ok" | "review" | "exposed";
  listeners: ListenerView[];
  /** Ways an operator can sign in right now. */
  operatorAuth: string[];
  tailscale: {
    configured: boolean;
    reachable: boolean | null;
    node: string | null;
    users: string[];
    nodes: string[];
    funnel: string[] | null;
    serveTargets: string[] | null;
  };
  chat: { discord: boolean; discordApprovals: string; email: boolean };
  findings: ExposureFinding[];
};

export type SystemStatus = {
  at: string;
  host: HostStatus;
  process: ProcessStatus;
  storage: DiskUsage[];
  database: { bytes: number; walBytes: number };
  loops: LoopStatus[];
  queue: QueueStatus;
  exposure: ExposureReport;
};

/* ---------- logs ---------- */

export type EventRow = {
  id: number;
  source: string;
  sourceId: string;
  sessionKey: string | null;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  payload: string;
};

export type OutboxRow = {
  id: number;
  channel: string;
  status: string;
  attempts: number;
  body: string;
  createdAt: string;
  sentAt: string | null;
};

export type EventsResponse = { events: EventRow[] };
export type OutboxResponse = { outbox: OutboxRow[] };

/* ---------- goals and outreach ---------- */

export const GOAL_STATUSES = ["active", "paused", "completed", "abandoned"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
/** A goal's file name under memory/goals/, without the .md. */
export const GOAL_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const MEMORY_PROVENANCES = ["user", "agent", "inferred_untrusted", "verified"] as const;
export type MemoryProvenance = (typeof MEMORY_PROVENANCES)[number];

export type Goal = {
  slug: string;
  status: GoalStatus;
  created: string;
  updated: string;
  provenance: MemoryProvenance;
  outcome: string;
  doneWhen: string;
  state: string;
  nextStep: string;
};

export type GoalsResponse = {
  goals: Goal[];
  maxActive: number;
  heartbeat: { cron: string | null; routine: RoutineWithLastRun | null };
};

export type GoalStatusResponse = { ok: true; goal: Goal };

export type OfferStatus = "sent" | "accepted" | "declined" | "reopened";

/** Kept in the offers table's snake_case. */
export type Offer = {
  id: number;
  inbox_id: string;
  topic: string;
  message: string;
  status: OfferStatus;
  created_at: string;
  resolved_at: string | null;
};

export type OutreachState = { allowed: boolean; reason?: string };

export type OutreachResponse = {
  state: OutreachState;
  config: { maxPerDay: number; hours: { start: number; end: number }; backoffDays: number };
  /** Offers made in the last 24 hours: the rolling count the budget uses. */
  sentLast24h: number;
  offers: Offer[];
};

export type ReopenResponse = { ok: true; reopened: number };

/* ---------- dashboard ---------- */

export type BacklogMetrics = {
  stopped: boolean;
  stopPath: string;
  events: Record<string, number>;
  outboxPending: number;
  outboxSending: number;
  deferredPending: number;
  deferredExpired: number;
  activeFollowups: number;
  runsToday: number;
  tokensToday: number;
  walletOpen: boolean;
  walletAvailableUsd: number;
  walletHeldUsd: number;
};

export type SnapshotEventRow = {
  id: number; source: string; source_id: string; session_key: string | null; status: string;
  attempts: number; last_error: string | null; created_at: string;
};
export type SnapshotRunRow = {
  id: number; session_key: string | null; outcome: string; silence_reason: string | null;
  tokens_in: number | null; tokens_out: number | null; created_at: string;
};
export type SnapshotDeferredRow = {
  id: string; tool_name: string; status: string; session_key: string; arguments_json: string;
  expires_at: string; created_at: string;
};
export type SnapshotOutboxRow = {
  id: number; channel: string; status: string; body: string; created_at: string; sent_at: string | null;
};
export type SnapshotTimerRow = {
  id: number; kind: string; due_at: string; status: string; session_key: string | null; payload: string;
};

export type SilenceStats = {
  totalRuns: number;
  silences: number;
  notifies: number;
  deferred: number;
  silenceRate: number;
};

export type DashboardSnapshot = {
  at: string;
  brain: string;
  model: string;
  metrics: BacklogMetrics;
  silence: SilenceStats;
  recentSilences: unknown[];
  events: SnapshotEventRow[];
  runs: SnapshotRunRow[];
  deferred: SnapshotDeferredRow[];
  outbox: SnapshotOutboxRow[];
  timers: SnapshotTimerRow[];
  active: ActiveRun[];
  usage: UsageResponse;
  engine: string;
  agentName: string;
  tailscale: boolean;
  mcp: { servers: unknown[]; elicitations: unknown[] };
  goals: { active: number; total: number };
  offers: { open: number };
};

/* ---------- writes ---------- */

export type OkResponse = { ok: true };
export type StopResponse = { ok: true; stopped: boolean };
export type ApprovalDecisionResponse = { ok: true; status: string; eventId: number | null };
export type RoutineToggleResponse = { ok: true; routine: RoutineRow };
export type RoutineRunResponse = { ok: true; eventId: number };

/** GET /api/live: the runs in flight and the buffered events after ?since=. */
export type LiveSnapshot = { active: ActiveRun[]; events: LiveEvent[] };

/** Browsers get the cookie and the expiry; the CLI (client "cli") also gets the bearer token. */
export type LoginResponse = { expiresAt: number; token?: string };
export type AuthStatusResponse = { passwordConfigured: boolean; tailscale: boolean };

/** Machine-readable failure class; the message is for people. */
export type ErrorCode =
  | "invalid_request" | "unauthorized" | "forbidden" | "not_found" | "conflict" | "payload_too_large"
  | "unsupported_media_type" | "rate_limited" | "internal" | "error";
export type ErrorResponse = { error: string; code?: ErrorCode };
