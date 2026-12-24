import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import os from "node:os";
import { monitorEventLoopDelay, type ELDHistogram } from "node:perf_hooks";
import type { Config } from "../core/config.js";
import { runningInContainer } from "../core/hosts.js";
import type { Db } from "../core/db.js";
import { appVersion } from "../core/version.js";
import type { DiskUsage, HostStatus, LoopStatus, ProcessStatus, QueueStatus } from "../http/ui/types.js";
import type { Health } from "./health.js";
import { getBacklogMetrics } from "./metrics.js";

type CpuSample = { busy: number; total: number };
type ProcessSample = { cpuMicros: number; at: number };

/**
 * Samples the host and this process for the operator's system view. CPU figures
 * are deltas since the previous sample, so the first call after start reports
 * the average since boot. Read-only, and never exposed to the model: hostnames,
 * paths and process counts are reconnaissance for a prompt-injected run.
 */
export class SystemMonitor {
  private cpu: CpuSample;
  private proc: ProcessSample;
  private readonly loop: ELDHistogram | undefined;

  constructor() {
    this.cpu = cpuSample();
    this.proc = processSample();
    this.loop = startLoopMonitor();
  }

  host(): HostStatus {
    const now = cpuSample();
    const busy = now.busy - this.cpu.busy;
    const total = now.total - this.cpu.total;
    // A sample taken too soon after the last one has no signal; report since boot.
    const cpuPercent = total > 0 ? busy / total : now.total > 0 ? now.busy / now.total : 0;
    this.cpu = now;
    const cpus = os.cpus();
    const meminfo = readMeminfo();
    const totalBytes = os.totalmem();
    const availableBytes = meminfo?.available ?? macAvailable(totalBytes) ?? os.freemem();
    const [one = 0, five = 0, fifteen = 0] = os.loadavg();
    return {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpuCount: cpus.length || os.availableParallelism(),
      cpuModel: cpus[0]?.model.trim() ?? "",
      loadAverage: [round(one), round(five), round(fifteen)],
      cpuPercent: round(cpuPercent * 100),
      memory: {
        totalBytes,
        availableBytes,
        usedPercent: totalBytes > 0 ? round((1 - availableBytes / totalBytes) * 100) : 0,
      },
      swap:
        meminfo?.swapTotal !== undefined && meminfo.swapFree !== undefined
          ? { totalBytes: meminfo.swapTotal, freeBytes: meminfo.swapFree }
          : null,
      uptimeSeconds: Math.round(os.uptime()),
      processCount: countProcesses(),
      container: runningInContainer(),
      cgroup: readCgroup(),
    };
  }

  process(): ProcessStatus {
    const now = processSample();
    const elapsedMicros = (now.at - this.proc.at) * 1000;
    const cpuPercent = elapsedMicros > 0 ? (now.cpuMicros - this.proc.cpuMicros) / elapsedMicros : 0;
    this.proc = now;
    const memory = process.memoryUsage();
    const loop = this.loop;
    const eventLoopDelayMs =
      loop && loop.count > 0
        ? {
            mean: round(loop.mean / 1e6),
            p99: round(loop.percentile(99) / 1e6),
            max: round(loop.max / 1e6),
          }
        : null;
    loop?.reset();
    const { versions } = process;
    return {
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      cpuPercent: round(Math.max(0, cpuPercent) * 100),
      eventLoopDelayMs,
      childCount: countChildren(process.pid),
      runningAsRoot: process.getuid?.() === 0,
      runtime: versions.bun ? `bun ${versions.bun}` : `node ${versions.node}`,
      appVersion: appVersion(),
    };
  }

  /** Stop the event-loop histogram; the monitor still answers afterwards. */
  close(): void {
    this.loop?.disable();
  }
}

/** Space left where the database and the workspace live. */
export function diskUsage(config: Config): DiskUsage[] {
  const places = [
    { label: "data", path: config.dataDir },
    { label: "workspace", path: config.workspaceDir },
  ];
  const seen = new Set<string>();
  const out: DiskUsage[] = [];
  for (const place of places) {
    try {
      const stats = statfsSync(place.path);
      const totalBytes = stats.blocks * stats.bsize;
      const freeBytes = stats.bavail * stats.bsize;
      // The same filesystem twice adds nothing; keep the first label.
      const key = `${stats.type}:${stats.blocks}:${stats.bfree}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const usedBytes = totalBytes - stats.bfree * stats.bsize;
      out.push({
        label: place.label,
        path: place.path,
        totalBytes,
        freeBytes,
        usedPercent: totalBytes > 0 ? round((usedBytes / totalBytes) * 100) : 0,
      });
    } catch {
      // Missing directory or no statfs: leave it out.
    }
  }
  return out;
}

/** SQLite file and write-ahead log sizes. */
export function databaseSize(config: Config): { bytes: number; walBytes: number } {
  const size = (file: string) => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  };
  return { bytes: size(config.dbPath), walBytes: size(`${config.dbPath}-wal`) };
}

export function loopStatus(health: Health | undefined, db: Db, config: Config): LoopStatus[] {
  if (!health) return [];
  const report = health.report(db, config);
  return Object.entries(report.checks).map(([name, check]) => ({
    name,
    ok: check.ok,
    ageMs: check.ageMs ?? null,
    detail: check.detail ?? (typeof check["lease"] === "string" ? `lease ${check["lease"]}` : null),
  }));
}

export function queueStatus(db: Db, config: Config, activeRuns: number): QueueStatus {
  const metrics = getBacklogMetrics(db, config);
  return {
    stopped: metrics.stopped,
    events: metrics.events,
    outboxPending: metrics.outboxPending,
    deferredPending: metrics.deferredPending,
    runsToday: metrics.runsToday,
    tokensToday: metrics.tokensToday,
    activeRuns,
  };
}

function cpuSample(): CpuSample {
  let busy = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const { user, nice, sys, irq, idle } = cpu.times;
    busy += user + nice + sys + irq;
    total += user + nice + sys + irq + idle;
  }
  return { busy, total };
}

function processSample(): ProcessSample {
  const usage = process.cpuUsage();
  return { cpuMicros: usage.user + usage.system, at: performance.now() };
}

function startLoopMonitor(): ELDHistogram | undefined {
  try {
    const histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
    return histogram;
  } catch {
    return undefined;
  }
}

/** MemAvailable and swap from /proc/meminfo (Linux), in bytes. */
export function parseMeminfo(text: string): { available?: number; swapTotal?: number; swapFree?: number } {
  const field = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
    return match?.[1] === undefined ? undefined : Number(match[1]) * 1024;
  };
  const out: { available?: number; swapTotal?: number; swapFree?: number } = {};
  const available = field("MemAvailable");
  const swapTotal = field("SwapTotal");
  const swapFree = field("SwapFree");
  if (available !== undefined) out.available = available;
  if (swapTotal !== undefined) out.swapTotal = swapTotal;
  if (swapFree !== undefined) out.swapFree = swapFree;
  return out;
}

function readMeminfo() {
  try {
    return parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
  } catch {
    return undefined;
  }
}

/** What macOS counts as available. `os.freemem()` leaves out its caches, so a healthy Mac would look full. */
function macAvailable(totalBytes: number): number | undefined {
  if (process.platform !== "darwin") return undefined;
  const result = spawnSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"], { encoding: "utf8", timeout: 2_000 });
  const percent = /^\d+$/.test(result.stdout?.trim() ?? "") ? Number(result.stdout) : Number.NaN;
  return percent <= 100 ? Math.round((totalBytes * percent) / 100) : undefined;
}

function numericEntries(dir: string): string[] | undefined {
  try {
    return readdirSync(dir).filter((name) => /^\d+$/.test(name));
  } catch {
    return undefined;
  }
}

function countProcesses(): number | null {
  return numericEntries("/proc")?.length ?? null;
}

/** Children of pid, from /proc/<pid>/task/<tid>/children (Linux 3.5+). */
function countChildren(pid: number): number | null {
  const tasks = numericEntries(`/proc/${pid}/task`);
  if (!tasks) return null;
  const children = new Set<string>();
  for (const tid of tasks) {
    try {
      for (const child of readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").split(/\s+/)) {
        if (child) children.add(child);
      }
    } catch {
      // The thread ended, or the kernel lacks the file.
    }
  }
  return children.size;
}

/** cgroup v2 limits of this process, when it has any. */
function readCgroup(): HostStatus["cgroup"] {
  const base = cgroupDir();
  if (!base) return null;
  const read = (file: string) => {
    try {
      return readFileSync(`${base}/${file}`, "utf8").trim();
    } catch {
      return undefined;
    }
  };
  const max = read("memory.max");
  const current = read("memory.current");
  const cpuMax = read("cpu.max");
  const [quota, period] = cpuMax?.split(/\s+/) ?? [];
  const memoryLimitBytes = max && /^\d+$/.test(max) ? Number(max) : null;
  const cpuLimit =
    quota && period && /^\d+$/.test(quota) && /^\d+$/.test(period) ? round(Number(quota) / Number(period)) : null;
  if (memoryLimitBytes === null && cpuLimit === null) return null;
  return {
    memoryLimitBytes,
    memoryUsedBytes: current && /^\d+$/.test(current) ? Number(current) : null,
    cpuLimit,
  };
}

function cgroupDir(): string | undefined {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8")
      .split("\n")
      .find((item) => item.startsWith("0::"));
    if (line === undefined) return undefined;
    const dir = `/sys/fs/cgroup${line.slice(3).trim()}`.replace(/\/$/, "");
    return existsSync(`${dir}/memory.max`) || existsSync(`${dir}/cpu.max`)
      ? dir
      : existsSync("/sys/fs/cgroup/memory.max")
        ? "/sys/fs/cgroup"
        : undefined;
  } catch {
    return undefined;
  }
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
