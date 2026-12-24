/** Wire types of the System screen and of updates, a part of types.ts, which passes them on. Imports nothing. */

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

/** Whether a chat adapter or connector, such as Discord, is connected. */
export type ConnectionStatus = {
  id: string;
  name: string;
  connected: boolean;
  /** When it was connected, or lost. */
  since: string;
  /** Why it is not connected; null on the first try. */
  reason: string | null;
  /** Trying again does not help: the operator has to change something. */
  refused: boolean;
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
  connections: ConnectionStatus[];
  queue: QueueStatus;
  exposure: ExposureReport;
};
