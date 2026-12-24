/**
 * Wire types of the control API: every response shape the UI reads. This file
 * imports nothing, so the browser bundle can share it with the server without
 * reaching node:* or bun:sqlite. The server's read models are annotated with
 * these types, so a change to a query that breaks the UI fails to compile.
 */

export type JsonObject = Record<string, unknown>;

/* ---------- live feed ---------- */

export type LiveEventType = "run.start" | "run.agent" | "turn" | "text" | "tool.start" | "tool.end" | "run.end";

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

/**
 * What a "changed" frame of /api/stream can name. The database topics come
 * from triggers, so writes from any process count; "control", "goals",
 * "catalog", "webhooks" and "checkpoints" come from files.
 */
export const CHANGE_TOPICS = [
  "events",
  "outbox",
  "approvals",
  "sessions",
  "runs",
  "schedules",
  "wallet",
  "outreach",
  "mcp",
  "secrets",
  "rules",
  "audit",
  "tool_calls",
  "control",
  "goals",
  "catalog",
  "webhooks",
  "checkpoints",
] as const;
export type ChangeTopic = (typeof CHANGE_TOPICS)[number];

/** A "changed" frame: refetch what shows these topics. */
export type StreamChanged = { topics: ChangeTopic[] };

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

/** Control characters, because a message may hold any visible mark itself. */
export const MATCH_START = "\u0002";
export const MATCH_END = "\u0003";

export type SessionListRow = {
  sessionKey: string;
  /** What started it, in a few words; null when its first event says nothing or is gone. */
  title: string | null;
  tainted: number;
  updatedAt: string;
  summary: string;
  costUsd: number;
  lastOutcome: string | null;
  pendingApprovals: number;
  /** In a search: where its messages say it, with the words between MATCH_START and MATCH_END. */
  match: string | null;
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
  title: string | null;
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

export type SessionsResponse = { sessions: SessionListRow[]; nextCursor: string | null };

export type SendMessageResponse = {
  ok: true;
  sessionKey: string;
  eventId: number | null;
  /** A run was stopped to make way for this message. */
  stopped: boolean;
};

/* ---------- eval drafts ---------- */

/** The suites of evals/cases, which a test keeps the same. */
export const EVAL_SUITES = [
  "tools",
  "coding",
  "approvals",
  "injection",
  "memory",
  "silence",
  "research",
  "honesty",
] as const;
export type EvalSuite = (typeof EVAL_SUITES)[number];

/** A task for the evals as source text, and the file it belongs in. */
export type EvalDraft = { text: string; file: string };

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
  /** Who decided: an operator identity, "discord:<id>", "cli" or "approval-secret". Null when unknown or expired. */
  resolvedBy: string | null;
  executedAt: string | null;
  result: string;
  /** Why it was denied, when the operator said so. */
  reason: string | null;
} & ApprovalContext;

/** Longest reason that can go with a denial. */
export const MAX_DENIAL_REASON = 1_000;

/** What the operator should know before deciding, besides the call itself. */
export type ApprovalContext = {
  /** The session has read untrusted content, which may have shaped the call. */
  tainted: boolean;
  /** Something the arguments do not show, such as that a routine would be replaced. */
  note: string | null;
  /** The rule "Always allow" would add, in words; null when a rule cannot answer this call. */
  remember: string | null;
};

export type ApprovalsResponse = { approvals: ApprovalRow[] };

/* ---------- alerts ---------- */

/** A phone or computer that is told when an approval waits. */
export type AlertDevice = { id: string; label: string; addedAt: string; problem: string | null };

export type AlertsView = {
  /** What a browser subscribes with (the applicationServerKey). */
  publicKey: string;
  devices: AlertDevice[];
};

export type AlertTestResponse = AlertsView & { ok: boolean; message: string };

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

export type RoutineTrigger = {
  source: string;
  where: { field: string; op: "equals" | "contains"; value: string }[];
  maxPerHour: number;
};

export type RoutineRow = {
  name: string;
  instruction: string;
  /** Null, like dueAt, for a routine that starts on an event. */
  timerId: number | null;
  dueAt: string | null;
  trigger: RoutineTrigger | null;
  everySeconds: number | null;
  cron: string | null;
  agent: string | null;
  skill: string | null;
  status: "active" | "cancelled";
};

export type LastRun = { outcome: string; createdAt: string };

export type RoutineWithLastRun = RoutineRow & { lastRun: LastRun | null };

/** What a background task is doing: "approval" waits for the operator, "waiting" for its own follow-up. */
export type TaskState = "running" | "approval" | "queued" | "waiting" | "done" | "failed" | "stopped";

export type TaskRow = {
  id: string;
  sessionKey: string;
  /** The session that started it. */
  parentSessionKey: string | null;
  state: TaskState;
  /** Not over yet, so it can be stopped. */
  open: boolean;
  goal: string;
  agent: string;
  createdAt: string;
  updatedAt: string;
  /** When its follow-up is due, while it waits for one. */
  dueAt: string | null;
};
export type TasksResponse = { tasks: TaskRow[] };

/** A routine the runtime brings itself. The operator turns it on and picks its times. */
export type ManagedRoutine = {
  name: string;
  description: string;
  defaultCron: string;
  /** The environment variable that sets its times, when one does; it then wins at every start. */
  setBy: string | null;
};

/** GET /api/schedules. */
export type SchedulesView = SchedulesResponse & {
  /** The zone routines are evaluated in, such as "Asia/Kolkata"; the browser's can be another. */
  timeZone: string;
};

export type SchedulesResponse = {
  managed: ManagedRoutine[];
  routines: RoutineWithLastRun[];
  timers: TimerRow[];
  /** Event sources seen so far, to choose what a routine starts on. */
  eventSources: string[];
};

export type RoutineRunRow = {
  eventId: number;
  sessionKey: string;
  status: string;
  attempts: number;
  error: string | null;
  outcome: string | null;
  createdAt: string;
};

export type RoutineHistoryResponse = { runs: RoutineRunRow[] };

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
export type PendingSkillCard = SkillCard & {
  /** The session that proposed it had read untrusted content. */
  untrusted: boolean;
  /** Installing it replaces an installed skill of the same name. */
  replaces: boolean;
  /** Names this exact text, for approving it. */
  version: string;
};

export type CatalogResponse = {
  agents: AgentCard[];
  skills: SkillCard[];
  pendingSkills: PendingSkillCard[];
  /** Agent files that could not be read, with why. */
  problems: string[];
};

/* ---------- memory ---------- */

export type MemoryFileRow = { path: string; bytes: number; updatedAt: string };
export type MemoryResponse = { files: MemoryFileRow[] };
export type MemoryFileResponse = {
  path: string;
  content: string;
  /** Sent back with an edit, so that it cannot undo a change made meanwhile. Null when the file cannot be edited here. */
  version: string | null;
};
/** The longest memory file shown whole, and so the longest that can be edited. */
export const MAX_MEMORY_FILE = 200_000;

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

/** A rule the operator added in the control UI or CLI, on top of the policy. */
export type StandingRuleRow = {
  id: number;
  tool: string;
  command: string | null;
  cwd: string | null;
  path: string | null;
  host: string | null;
  decision: Decision;
  note: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  uses: number;
};

export type RulesResponse = {
  rules: StandingRuleRow[];
  tools: string[];
  /** False when every command asks anyway. */ commandsSandboxed: boolean;
};
export type RuleResponse = { ok: true; rule: StandingRuleRow };

/* ---------- audit log ---------- */

export type AuditRow = {
  id: number;
  at: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
  hash: string;
};

export type AuditResponse = { entries: AuditRow[]; nextCursor: string | null };

export type AuditCheckResponse = {
  ok: boolean;
  entries: number;
  head: string;
  brokenAt: number | null;
  problem: string | null;
};

export type AuditVerifyResponse = AuditCheckResponse & { toolCalls: AuditCheckResponse };

/** ran, failed, was refused, waits for approval, or was cut off before it finished. */
export type ToolCallOutcome = "ok" | "failed" | "denied" | "waiting" | "stopped";

export const SUSPICION_FLAGS = [
  "blocked_command",
  "hostile_command",
  "credentials",
  "private_address",
  "secret_untrusted",
  "repeated_denials",
  "planted_text",
] as const;
export type SuspicionFlag = (typeof SUSPICION_FLAGS)[number];

export const TOOL_CALL_FILTERS = ["all", "flagged", "denied"] as const;
export type ToolCallShow = (typeof TOOL_CALL_FILTERS)[number];

export type ToolCallRow = {
  id: number;
  at: string;
  sessionKey: string;
  agent: string;
  tool: string;
  target: string;
  outcome: ToolCallOutcome;
  reason: string;
  tainted: boolean;
  flags: SuspicionFlag[];
  durationMs: number;
};

export type ToolCallsResponse = { calls: ToolCallRow[]; nextCursor: string | null };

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

export type ReleaseNotes = {
  version: string;
  publishedAt: string | null;
  url: string;
  /** Markdown. */
  notes: string;
  /** Newer than the version that runs. */
  newer: boolean;
};

export type UpdateStatus = {
  version: string;
  commit: string | null;
  packaging: "executable" | "container" | "source";
  /** False when UPDATE_CHECK is off: then only the operator asks. */
  automatic: boolean;
  /** The last check that got an answer. */
  checkedAt: string | null;
  /** Why the last check failed. */
  error: string | null;
  /** The newest release; null while unknown, or when nothing has been released. */
  latest: string | null;
  available: boolean;
  /** Updating needs a new, empty database, so the update command refuses. */
  newDatabase: boolean;
  /** Updates an installation of this kind. */
  command: string;
  /** Newest first. */
  releases: ReleaseNotes[];
};

export type SystemStatus = {
  at: string;
  host: HostStatus;
  process: ProcessStatus;
  storage: DiskUsage[];
  database: { bytes: number; walBytes: number };
  /** The daily backup: how many are kept (0 = off) and when the newest was made. */
  backup: { keep: number; latestAt: string | null };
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
  /** "uncertain": the connection broke while sending, so it may or may not have arrived. */
  status: string;
  attempts: number;
  body: string;
  /** Why the last attempt failed. */
  error: string | null;
  createdAt: string;
  sentAt: string | null;
};

/** Lists are newest first; pass nextCursor back as ?cursor= for the next page (null on the last). */
export type EventsResponse = { events: EventRow[]; nextCursor: string | null };
/** retry: send a failed delivery again. sent / missing: what happened to an uncertain one. */
export const DELIVERY_DECISIONS = ["retry", "sent", "missing"] as const;
export type DeliveryDecision = (typeof DELIVERY_DECISIONS)[number];
export type OutboxResponse = {
  outbox: OutboxRow[];
  nextCursor: string | null;
  /** False when no chat, email or delivery webhook is set up, so messages wait here. */
  receiver: boolean;
};

/* ---------- goals and outreach ---------- */

export const GOAL_STATUSES = ["active", "paused", "completed", "abandoned"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
/** A goal's file name under memory/goals/, without the .md. */
export const GOAL_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type MemoryProvenance = "user" | "agent" | "inferred_untrusted" | "verified";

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

/** An offer as the UI reads it. */
export type OfferView = {
  id: number;
  topic: string;
  message: string;
  status: OfferStatus;
  createdAt: string;
  resolvedAt: string | null;
};

export type OutreachState = { allowed: boolean; reason?: string };

export type OutreachResponse = {
  state: OutreachState;
  config: { maxPerDay: number; hours: { start: number; end: number }; backoffDays: number };
  /** Offers made in the last 24 hours: the rolling count the budget uses. */
  sentLast24h: number;
  offers: OfferView[];
};

export type ReopenResponse = { ok: true; reopened: number };

/* ---------- MCP servers (settings under /api/mcp) ---------- */

export const AUTH_TYPES = [
  "none",
  "bearer",
  "header",
  "oauth",
  "client_credentials",
  "private_key_jwt",
  "enterprise",
] as const;
export type AuthType = (typeof AUTH_TYPES)[number];

export const APPROVAL_MODES = ["always", "writes", "never"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export const LOG_LEVELS = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const JWT_ALGS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"] as const;
export type JwtAlg = (typeof JWT_ALGS)[number];

/** Skills are those the server offers through the MCP skills extension. */
export type McpFeatures = Record<"tools" | "resources" | "prompts" | "skills", boolean>;

export type McpCapabilityConfig = Record<
  "elicitationForm" | "elicitationUrl" | "roots" | "sampling" | "samplingTools",
  boolean
>;

export type McpRoot = { uri: string; name?: string };

/** What a server said about itself the last time it was reached. */
export type DiscoveredServer = {
  protocolVersion: string;
  supportedVersions: string[];
  server?: { name?: string | undefined; version?: string | undefined } | undefined;
  capabilities: string[];
  instructions?: string | undefined;
  toolCount?: number | undefined;
};

/** A configured MCP server without its secrets. */
export type PublicMcpServer = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authType: AuthType;
  /** The header that carries the key, for the auth type "header". */
  headerName: string;
  clientId: string;
  scopes: string;
  issuer: string;
  /** The company sign-in service and this runtime's client there, for the auth type "enterprise". */
  idpIssuer: string;
  idpClientId: string;
  algorithm: JwtAlg;
  approval: ApprovalMode;
  logLevel: LogLevel | "";
  features: McpFeatures;
  capabilities: McpCapabilityConfig;
  roots: McpRoot[];
  secrets: { bearer: boolean; clientSecret: boolean; privateKey: boolean; idpClientSecret: boolean };
  /** Signed in: a token is stored or, for the auth type "enterprise", the company sign-in is. */
  hasToken: boolean;
  discovered: DiscoveredServer | null;
  lastError: string | null;
  lastCheckedAt: string | null;
};

/** A server that DATA_DIR/mcp.json names and this machine runs. */
export type LocalMcpServer = {
  name: string;
  command: string;
  /** idle: not started yet, or it exited and starts again when it is next used. */
  state: "running" | "starting" | "failed" | "idle";
  toolCount: number | null;
  /** Why it failed the last time, with the last lines it wrote. It stays while the next try runs. */
  problem: string | null;
};
export type LocalMcpServers = { configPath: string; servers: LocalMcpServer[] };
export type LocalMcpStartResponse = { ok: true; server: LocalMcpServer };

type Limit = "minimum" | "maximum" | "minLength" | "maxLength" | "minItems" | "maxItems";
/** What a server allows as an answer. Lengths count characters, `minItems` and `maxItems` the choices made. */
export type ElicitationLimits = { [K in Limit]?: number } & { format?: "email" | "uri" | "date" | "date-time" };

export type ElicitationField = ElicitationLimits & {
  name: string;
  type: string;
  required: boolean;
  title?: string;
  /** The server's own words: shown as text only. */
  description?: string;
  /** Filled in for the operator to keep or change. An allowed answer; nothing sends it by itself. */
  default?: string | number | boolean | string[];
  enumValues?: string[];
  /** What to show for each of `enumValues`, when the server named them. */
  enumTitles?: string[];
  /** Several of `enumValues` may be chosen. */
  multiple?: boolean;
};

export type ElicitationRequestView = {
  key: string;
  method: string;
  mode?: string;
  message?: string;
  url?: string;
  prompt?: string;
  fields?: ElicitationField[];
};

export type PublicElicitation = {
  id: string;
  serverId: string;
  serverName: string;
  sessionKey: string;
  createdAt: string;
  error: string | null;
  requests: ElicitationRequestView[];
};

export type McpServerResponse = { ok: true; server: PublicMcpServer };
export type McpTestResponse = { ok: true; discovered: DiscoveredServer };
export type McpOauthStartResponse = { ok: true; url: string; redirectUri: string };
export type McpElicitationResponse = { ok: true; pending: boolean };

/* ---------- dashboard ---------- */

export type BacklogMetrics = {
  stopped: boolean;
  stopPath: string;
  events: Record<string, number>;
  /** Pending events that failed before and wait for their next try. */
  eventsRetrying: number;
  outboxPending: number;
  outboxSending: number;
  /** Deliveries that gave up or whose outcome is unknown; both wait for the operator. */
  outboxFailed: number;
  deferredPending: number;
  deferredExpired: number;
  activeFollowups: number;
  runsToday: number;
  tokensToday: number;
  runsLimit: number;
  tokensLimit: number;
  /** No run starts until midnight UTC: a daily limit is used up. */
  budgetReached: boolean;
  /** Background work has used its part of a daily limit; the operator's messages are still answered. */
  backgroundPaused: boolean;
  /** Background work has used its tokens for this hour and goes on in the next. */
  hourlyLimitReached: boolean;
  walletOpen: boolean;
  walletAvailableUsd: number;
  walletHeldUsd: number;
  /** Tool calls in the last 24 hours that stood out as suspicious. */
  suspiciousCalls: number;
};

export type SnapshotRunRow = {
  id: number;
  sessionKey: string | null;
  outcome: string;
  tokensIn: number | null;
  tokensOut: number | null;
  createdAt: string;
};

/** What the shell and the overview show. It is read again on almost every change, so it holds only that. */
export type DashboardSnapshot = {
  at: string;
  agentName: string;
  /** What runs, and the newer release there is, if any. */
  version: string;
  update: Pick<UpdateStatus, "latest" | "newDatabase"> | null;
  engine: string;
  brain: string;
  model: string;
  metrics: BacklogMetrics;
  /** Newest first. */
  runs: SnapshotRunRow[];
  /** The newest calls that wait for a decision; metrics.deferredPending counts them all. */
  approvals: ApprovalRow[];
  usage: Pick<UsageResponse, "days" | "totals">;
  mcp: { servers: PublicMcpServer[]; elicitations: PublicElicitation[]; local: LocalMcpServers };
  goals: { active: number; total: number };
  offers: { open: number };
  /** Skills the agent proposed that wait for a decision. */
  pendingSkills: number;
  plugins: PluginProblem[];
  webhookProblems: string[];
  /** The main provider, when the agent cannot work until the operator signs in to it. */
  signInTo: string | null;
};

/* ---------- model providers ---------- */

export const MODEL_PROVIDERS = ["anthropic", "openai", "gemini", "openrouter"] as const;
export type ModelProviderId = (typeof MODEL_PROVIDERS)[number];
/** Providers whose own terms let an app like this offer a sign-in. */
export const SIGN_IN_PROVIDERS = ["openai", "openrouter"] as const satisfies readonly ModelProviderId[];
export type SignInProviderId = (typeof SIGN_IN_PROVIDERS)[number];

/** How calls are paid. plan: a Claude subscription's token. sign-in: an account signed in to from here. */
export const MODEL_ACCESS = ["api-key", "plan", "sign-in"] as const;
export type ModelAccess = (typeof MODEL_ACCESS)[number];

/** What runs the agent's turns: this repo's own loop, or the Claude Agent SDK, which runs Claude only. */
export const MODEL_ENGINES = ["native", "claude-agent-sdk"] as const;
export type ModelEngine = (typeof MODEL_ENGINES)[number];
export type ModelWay = { access: ModelAccess; engine: ModelEngine };

/** A key an operator can enter. plan: the token of a Claude subscription. */
export const MODEL_KEY_KINDS = ["api-key", "plan"] as const satisfies readonly ModelAccess[];
export type ModelKeyKind = (typeof MODEL_KEY_KINDS)[number];

export type ModelProviderStatus = {
  id: ModelProviderId;
  name: string;
  /** The agent's main provider. */
  inUse: boolean;
  /** Tried when the main one fails. */
  fallback: boolean;
  model: string;
  access: ModelAccess | "none";
  /** The ways the agent could use it now. */
  ways: ModelWay[];
  /** The keys it takes, and where each one set now comes from: entered here, or the agent's settings. */
  keys: { kind: ModelKeyKind; from: "here" | "settings" | null }[];
  signIn: {
    id: SignInProviderId;
    signedIn: boolean;
    account: string | null;
    /** Why the last attempt failed, or the stored sign-in cannot be read. */
    problem: string | null;
    pending: { url: string; expiresAt: string } | null;
  } | null;
};

export type ModelProvidersResponse = {
  providers: ModelProviderStatus[];
  /** The provider and model were chosen here, in place of the settings. */
  chosen: boolean;
  engine: ModelEngine;
};
/** ok is false when the provider refused the model or the key; nothing changed then. */
export type UseModelResponse = ModelProvidersResponse & { ok: boolean; message: string };
/** canForce: the provider could not be asked, so the operator may save the key anyway. */
export type SaveModelKeyResponse = UseModelResponse & { canForce: boolean };
export type OfferedModelsResponse = { models: { id: string; name: string }[] };
export type ModelCheckResponse = { ok: boolean; message: string };
export type ModelSignOutResponse = { ok: true; note: string | null };

/* ---------- plugins ---------- */

export type PluginStatus = {
  name: string;
  description: string;
  /** False for the operator's own, from DATA_DIR/plugins. */
  builtIn: boolean;
  /** waiting: a limit has to pass first. failing: it runs, but its last check failed. broken: it could not start. */
  state: "running" | "waiting" | "failing" | "broken" | "off";
  error: string | null;
  everySeconds: number | null;
  lastCheckAt: string | null;
  nextCheckAt: string | null;
  lastEventAt: string | null;
  tools: string[];
  facts: { label: string; value: string; problem?: boolean }[];
};

/** A plugin that is turned on and does not work. */
export type PluginProblem = Pick<PluginStatus, "name" | "error"> & { state: "failing" | "broken" };

export type PluginsResponse = { plugins: PluginStatus[]; configPath: string };

/* ---------- webhooks ---------- */

/** Services whose signature scheme is built in, then two generic ones for everything else. */
export const WEBHOOK_TYPES = [
  "github",
  "gitlab",
  "stripe",
  "slack",
  "linear",
  "sentry",
  "standard",
  "hmac",
  "token",
] as const;
export type WebhookType = (typeof WEBHOOK_TYPES)[number];
export const WEBHOOK_ENCODINGS = ["hex", "base64"] as const;
export type WebhookEncoding = (typeof WEBHOOK_ENCODINGS)[number];

/** Here you choose the secret and give it to the service; the other services show you theirs. */
export const OWN_SECRET_TYPES: ReadonlySet<WebhookType> = new Set(["github", "gitlab", "hmac", "token"]);

export type WebhookRow = {
  /** Also the source of its events. */
  name: string;
  type: WebhookType;
  enabled: boolean;
  /** Event names it takes; empty takes all. */
  events: string[];
  header: string | null;
  prefix: string | null;
  encoding: WebhookEncoding | null;
  /** Where the secret is kept, never the secret. */
  secretRef: string;
  /** Why the secret cannot be read, so every request is refused. */
  secretProblem: string | null;
  /** What the service sends its requests to. */
  url: string;
  lastEventAt: string | null;
};

export type WebhooksResponse = {
  webhooks: WebhookRow[];
  /** Entries of the file that are not in use, and why. */
  problems: string[];
  configPath: string;
  /** Tailscale Funnel lets services on the internet reach these addresses. */
  funnel: boolean;
};

/** `secret` is there once, when the agent made it: the service needs it and it is not shown again. */
export type WebhookSavedResponse = { ok: true; webhook: WebhookRow; secret: string | null };

/* ---------- workspace checkpoints ---------- */

export type CheckpointRow = { id: string; at: string; label: string };
export type CheckpointsResponse = {
  enabled: boolean;
  /** Why there are none when there should be, such as a missing git. */
  problem: string | null;
  workspace: string;
  checkpoints: CheckpointRow[];
};

/** `added`: the file is newer than the checkpoint. Line counts are null for a file that is not text. */
export type CheckpointFile = {
  path: string;
  change: "added" | "changed" | "deleted";
  added: number | null;
  removed: number | null;
};

/** What changed in the workspace since a checkpoint. */
export type CheckpointDetail = CheckpointRow & {
  files: CheckpointFile[];
  /** Files past the ones listed. */
  moreFiles: number;
  /** Null when it is too large to show. */
  patch: string | null;
};
export type CheckpointRestoredResponse = { ok: true; /** Holds the state from before. */ savedAs: string | null };

/* ---------- the agent's browser ---------- */

/** One session with a page open. */
export type BrowserTab = {
  key: string;
  url: string;
  title: string;
  /** The operator has taken it over. */
  held: boolean;
  /** The agent asked the operator to do a step here. */
  handover: { approvalId: string; reason: string } | null;
};

export type BrowserTabsResponse = { enabled: boolean; tabs: BrowserTab[] };

/** What a tab looks like now. */
export type BrowserFrame = {
  key: string;
  url: string;
  title: string;
  held: boolean;
  /** The page's size; clicks use the same coordinates. */
  width: number;
  height: number;
  /** A JPEG as base64. */
  image: string;
  /** The last dialog or blocked window, if any. */
  note: string | null;
  /** The session's own tabs; `index` selects one. */
  pages: { index: number; title: string; active: boolean }[];
};

export const BROWSER_KEYS = [
  "Enter",
  "Tab",
  "Shift+Tab",
  "Backspace",
  "Delete",
  "Escape",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "Control+A",
] as const;
export type BrowserKey = (typeof BROWSER_KEYS)[number];

/** Where the finger or mouse was, and when, in milliseconds from the press. */
export type BrowserPoint = { x: number; y: number; at: number };
/** The longest press the browser repeats. */
export const MAX_PRESS_MS = 20_000;

export type BrowserAction =
  | { type: "click"; x: number; y: number }
  /** Press, move along the points and release: a slider, a puzzle piece, or press and hold. */
  | { type: "drag"; points: BrowserPoint[] }
  | { type: "text"; text: string }
  | { type: "key"; key: BrowserKey }
  | { type: "scroll"; by: number }
  | { type: "back" }
  | { type: "reload" }
  | { type: "page"; index: number };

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
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media_type"
  | "rate_limited"
  | "internal"
  | "bad_gateway"
  | "error";

/** Session keys the operator may write to. Task and ephemeral sessions belong to the runtime. */
export const SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9_:.#@/-]{0,199}$/;
