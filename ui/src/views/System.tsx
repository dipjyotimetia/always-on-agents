import { useEffect } from "react";
import { Ago } from "../components/Ago.js";
import type { ConnectionStatus, ExposureReport, ExposureSeverity, SystemStatus } from "../../../src/http/ui/types.js";
import { DataTable } from "../components/DataTable.js";
import { loadTone, Meter } from "../components/Meter.js";
import { Updates } from "../components/Updates.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Hint, KeyValue, Panel, Skeleton, Stat, Stats, StatusBadge } from "../components/primitives.js";
import { ago, bytes, count, dateTime, dur, plural, tokens, type Tone } from "../lib/format.js";
import { useSystem } from "../lib/queries.js";
import { formatRoute, type ViewProps } from "../lib/route.js";

function severityTone(severity: ExposureSeverity): Tone {
  return severity === "high" ? "bad" : severity === "warn" ? "warn" : "info";
}

const POSTURE: Record<ExposureReport["posture"], { tone: Tone; text: string }> = {
  ok: { tone: "ok", text: "Nothing to act on" },
  review: { tone: "warn", text: "Worth a look" },
  exposed: { tone: "bad", text: "Exposed" },
};

function Overview({ s }: { s: SystemStatus }) {
  const data = s.storage[0];
  const load = s.host.loadAverage[0];
  const loop = s.process.eventLoopDelayMs;
  return (
    <Stats>
      <Stat
        label="CPU"
        value={`${Math.round(s.host.cpuPercent)}%`}
        note={`${s.host.cpuCount} cores · load ${load.toFixed(2)}`}
        attention={s.host.cpuPercent >= 90}
      />
      <Stat
        label="Memory"
        value={`${Math.round(s.host.memory.usedPercent)}%`}
        note={`${bytes(s.host.memory.availableBytes)} free of ${bytes(s.host.memory.totalBytes)}`}
        attention={s.host.memory.usedPercent >= 90}
      />
      {data ? (
        <Stat
          label="Disk (data)"
          value={`${Math.round(data.usedPercent)}%`}
          note={`${bytes(data.freeBytes)} free`}
          attention={data.usedPercent >= 90}
        />
      ) : null}
      <Stat label="Agent memory" value={bytes(s.process.rssBytes)} note={`heap ${bytes(s.process.heapUsedBytes)}`} />
      <Stat
        label="Agent CPU"
        value={`${Math.round(s.process.cpuPercent)}%`}
        note={
          s.process.childCount === null
            ? "children unknown"
            : `${s.process.childCount} child process${s.process.childCount === 1 ? "" : "es"}`
        }
      />
      <Stat
        label="Event loop"
        value={loop ? `${loop.p99.toFixed(1)} ms` : "—"}
        note="p99 delay"
        attention={loop !== null && loop.p99 > 200}
      />
      <Stat
        label="Remote access"
        value={POSTURE[s.exposure.posture].text}
        note={plural(s.exposure.findings.length, "finding")}
        attention={s.exposure.posture !== "ok"}
        href={formatRoute({ view: "system", param: "remote-access" })}
      />
    </Stats>
  );
}

function Host({ s }: { s: SystemStatus }) {
  const { host } = s;
  return (
    <Panel title="Host" actions={host.container ? <Badge tone="info">container view</Badge> : null}>
      <KeyValue
        items={[
          { term: "Machine", value: `${host.hostname} · ${host.platform} ${host.release} (${host.arch})`, mono: true },
          { term: "CPU", value: `${host.cpuCount} × ${host.cpuModel || "unknown"}` },
          {
            term: "Usage",
            value: (
              <span className="meter-row">
                <Meter percent={host.cpuPercent} tone={loadTone(host.cpuPercent)} />
                {`${host.cpuPercent.toFixed(1)}%`}
              </span>
            ),
          },
          { term: "Load", value: host.loadAverage.map((item) => item.toFixed(2)).join(" · "), mono: true },
          {
            term: "Memory",
            value: (
              <span className="meter-row">
                <Meter percent={host.memory.usedPercent} tone={loadTone(host.memory.usedPercent)} />
                {`${bytes(host.memory.totalBytes - host.memory.availableBytes)} of ${bytes(host.memory.totalBytes)}`}
              </span>
            ),
          },
          {
            term: "Swap",
            value:
              host.swap && host.swap.totalBytes > 0
                ? `${bytes(host.swap.totalBytes - host.swap.freeBytes)} of ${bytes(host.swap.totalBytes)}`
                : "none",
          },
          ...(host.cgroup
            ? [
                {
                  term: "Limits",
                  value: [
                    host.cgroup.memoryLimitBytes !== null
                      ? `memory ${bytes(host.cgroup.memoryUsedBytes ?? 0)} of ${bytes(host.cgroup.memoryLimitBytes)}`
                      : null,
                    host.cgroup.cpuLimit !== null ? `${host.cgroup.cpuLimit} CPUs` : null,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                },
              ]
            : []),
          { term: "Processes", value: host.processCount === null ? "unknown" : count(host.processCount) },
          { term: "Up", value: dur(host.uptimeSeconds) },
        ]}
      />
    </Panel>
  );
}

function Agent({ s }: { s: SystemStatus }) {
  const proc = s.process;
  const loop = proc.eventLoopDelayMs;
  return (
    <Panel title="This process" actions={proc.runningAsRoot ? <Badge tone="bad">running as root</Badge> : null}>
      <KeyValue
        items={[
          { term: "Version", value: `${proc.appVersion} on ${proc.runtime}`, mono: true },
          { term: "PID", value: proc.pid, mono: true },
          { term: "Up", value: dur(proc.uptimeSeconds) },
          { term: "Memory", value: `${bytes(proc.rssBytes)} resident · JavaScript heap ${bytes(proc.heapUsedBytes)}` },
          { term: "CPU", value: `${proc.cpuPercent.toFixed(1)}% of one core` },
          {
            term: "Event loop",
            value: loop
              ? `mean ${loop.mean.toFixed(1)} ms · p99 ${loop.p99.toFixed(1)} ms · max ${loop.max.toFixed(1)} ms`
              : "not measured",
          },
          {
            term: "Children",
            value: proc.childCount === null ? "unknown" : `${proc.childCount} (commands, MCP servers, browser)`,
          },
        ]}
      />
    </Panel>
  );
}

function backupText({ keep, latestAt }: SystemStatus["backup"]): string {
  if (keep === 0) return "Daily backup off";
  return latestAt ? `Last backup ${ago(latestAt)}` : "No backup yet";
}

function Storage({ s }: { s: SystemStatus }) {
  return (
    <Panel
      title="Storage"
      flush
      actions={
        <span className="hint">{`Database ${bytes(s.database.bytes)} · WAL ${bytes(s.database.walBytes)} · ${backupText(s.backup)}`}</span>
      }
    >
      <DataTable
        rows={s.storage}
        rowKey={(row) => row.label}
        empty="No disk figures on this platform."
        columns={[
          { header: "For", render: (row) => row.label },
          { header: "Path", className: "mono wrap", render: (row) => row.path },
          {
            header: "Used",
            render: (row) => (
              <span className="meter-row">
                <Meter percent={row.usedPercent} tone={loadTone(row.usedPercent)} />
                {`${Math.round(row.usedPercent)}%`}
              </span>
            ),
          },
          { header: "Free", num: true, render: (row) => bytes(row.freeBytes) },
          { header: "Size", num: true, render: (row) => bytes(row.totalBytes) },
        ]}
      />
    </Panel>
  );
}

function connectionBadge({ connected, refused }: ConnectionStatus) {
  if (connected) return <Badge tone="ok">connected</Badge>;
  return refused ? <Badge tone="bad">refused</Badge> : <Badge tone="warn">not connected</Badge>;
}

/** Chat and email. Nothing is shown when neither is set up. */
function Connections({ links }: { links: readonly ConnectionStatus[] }) {
  if (links.length === 0) return null;
  return (
    <Panel title="Connections" id="connections">
      <KeyValue
        items={links.map((link) => ({
          term: link.name,
          value: (
            <>
              {connectionBadge(link)} since {dateTime(link.since)} (<Ago at={link.since} />)
              {link.reason ? <p className="muted small">{link.reason}</p> : null}
            </>
          ),
        }))}
      />
    </Panel>
  );
}

function Runtime({ s }: { s: SystemStatus }) {
  const { queue } = s;
  return (
    <Panel title="Runtime">
      <KeyValue
        items={[
          {
            term: "State",
            value: <StatusBadge status={queue.stopped ? "paused" : "running"} tone={queue.stopped ? "warn" : "ok"} />,
          },
          { term: "Active runs", value: queue.activeRuns },
          {
            term: "Inbox",
            value:
              Object.entries(queue.events)
                .map(([status, n]) => `${status} ${n}`)
                .join(" · ") || "empty",
          },
          {
            term: "Approvals",
            value: <a href={formatRoute({ view: "approvals", param: null })}>{`${queue.deferredPending} waiting`}</a>,
          },
          { term: "Outbox", value: `${queue.outboxPending} pending` },
          { term: "Today", value: `${count(queue.runsToday)} runs · ${tokens(queue.tokensToday)} tokens` },
        ]}
      />
      {s.loops.length > 0 ? (
        <ul className="chips loop-chips">
          {s.loops.map((loop) => (
            <li key={loop.name}>
              <Badge tone={loop.ok ? "ok" : "bad"}>
                {`${loop.name}${loop.ageMs !== null ? ` · ${Math.round(loop.ageMs / 1000)}s` : ""}${loop.detail ? ` · ${loop.detail}` : ""}`}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}

function RemoteAccess({ report }: { report: ExposureReport }) {
  const posture = POSTURE[report.posture];
  const ts = report.tailscale;
  return (
    <Panel title="Remote access" id="remote-access" actions={<Badge tone={posture.tone}>{posture.text}</Badge>}>
      <KeyValue
        items={[
          {
            term: "Listening",
            value: report.listeners.map((item) => `${item.address} (${item.scope})`).join(" · "),
            mono: true,
          },
          { term: "Sign-in", value: report.operatorAuth.join(" · ") },
          {
            term: "Tailscale",
            value: !ts.configured
              ? "not configured"
              : ts.reachable === false
                ? "tailscaled not answering"
                : [
                    ts.node ?? "connected",
                    ts.nodes.length ? `devices: ${ts.nodes.join(", ")}` : "any untagged device of a listed user",
                  ].join(" · "),
          },
          ...(ts.funnel && ts.funnel.length > 0
            ? [{ term: "Funnel", value: <Badge tone="bad">{ts.funnel.join(", ")}</Badge> }]
            : []),
          {
            term: "Chat",
            value:
              [
                report.chat.discord ? `Discord (approvals ${report.chat.discordApprovals})` : null,
                report.chat.email ? "email" : null,
              ]
                .filter(Boolean)
                .join(" · ") || "none",
          },
        ]}
      />
      {report.findings.length === 0 ? (
        <Hint>No findings. See docs/setup/remote-access.md for the recommended setups.</Hint>
      ) : (
        <ul className="findings">
          {report.findings.map((finding) => (
            <li key={finding.id} className={`finding finding-${severityTone(finding.severity)}`}>
              <Badge tone={severityTone(finding.severity)}>{finding.severity}</Badge>
              <div>
                <p>{finding.message}</p>
                {finding.fix ? <p className="muted small">{finding.fix}</p> : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function System({ route }: ViewProps) {
  const system = useSystem();
  const ready = system.data !== undefined;
  // Links lead to one panel, such as Remote access; hash routes leave no room for a plain anchor.
  useEffect(() => {
    if (ready && route.param) document.getElementById(route.param)?.scrollIntoView({ block: "start" });
  }, [ready, route.param]);
  return (
    <QueryView query={system} skeleton={<Skeleton lines={8} />}>
      {(s) => (
        <div className="grid">
          <Overview s={s} />
          <Updates />
          <div className="grid cols-even">
            <Host s={s} />
            <Agent s={s} />
          </div>
          <Connections links={s.connections} />
          <RemoteAccess report={s.exposure} />
          <div className="grid cols-even">
            <Runtime s={s} />
            <Storage s={s} />
          </div>
        </div>
      )}
    </QueryView>
  );
}
