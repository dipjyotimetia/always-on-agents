import { useEffect } from "react";
import { Ago } from "../components/Ago.js";
import type { ConnectionStatus, ExposureReport, SystemStatus } from "../../../src/http/ui/types.js";
import { loadTone } from "../components/Meter.js";
import { Updates } from "../components/Updates.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Disclosure, KeyValue, Panel, ScreenSkeleton, State } from "../components/primitives.js";
import { bytes, count, dur } from "../lib/format.js";
import { useSystem } from "../lib/queries.js";
import type { ViewProps } from "../lib/route.js";

/** Chat and email. Nothing is shown when neither is set up. */
function Connections({ links }: { links: readonly ConnectionStatus[] }) {
  if (links.length === 0) return null;
  return (
    <Panel title="Connections" id="connections">
      <KeyValue
        items={links.map(({ name, connected, refused, since, reason }) => ({
          term: name,
          value: (
            <>
              {connected ? (
                "connected"
              ) : refused ? (
                <Badge tone="bad">refused</Badge>
              ) : (
                <Badge tone="warn">not connected</Badge>
              )}{" "}
              {connected ? null : (
                <span className="muted">
                  since <Ago at={since} />
                </span>
              )}
              {reason ? <p>{reason}</p> : null}
            </>
          ),
        }))}
      />
    </Panel>
  );
}

/** What to act on first; how the page can be reached is one press away. */
function RemoteAccess({ report }: { report: ExposureReport }) {
  const ts = report.tailscale;
  const chat = [
    report.chat.discord ? `Discord (approvals ${report.chat.discordApprovals})` : "",
    report.chat.email ? "email" : "",
  ].filter(Boolean);
  return (
    <Panel title="Remote access" id="remote-access">
      <div className="stack">
        {report.findings.length === 0 ? <p>Nothing to act on.</p> : null}
        {report.findings.map((finding) => (
          <div key={finding.id}>
            <p>
              {finding.severity === "high" ? <Badge tone="bad">exposed</Badge> : null}
              {finding.severity === "warn" ? <Badge tone="warn">check this</Badge> : null} {finding.message}
            </p>
            {finding.fix ? <p className="muted">{finding.fix}</p> : null}
          </div>
        ))}
        <Disclosure summary="How this can be reached">
          <KeyValue
            items={[
              {
                term: "Listening",
                value: report.listeners.map((item) => `${item.address} (${item.scope})`).join(", "),
                mono: true,
              },
              { term: "Sign-in", value: report.operatorAuth.join(", ") },
              {
                term: "Tailscale",
                value: !ts.configured
                  ? "not set up"
                  : ts.reachable === false
                    ? "tailscaled does not answer"
                    : `${ts.node ?? "connected"}, ${
                        ts.nodes.length ? `for ${ts.nodes.join(", ")}` : "for any untagged device of a listed user"
                      }`,
              },
              ...(chat.length ? [{ term: "Chat", value: chat.join(", ") }] : []),
            ]}
          />
        </Disclosure>
      </div>
    </Panel>
  );
}

/** How full something is. It stands out only when there is little left. */
function Level({ percent, text }: { percent: number; text: string }) {
  return <State tone={loadTone(percent)}>{text}</State>;
}

function backup({ keep, latestAt }: SystemStatus["backup"]) {
  if (keep === 0) return <Badge tone="warn">off</Badge>;
  return latestAt ? <Ago at={latestAt} /> : "none yet";
}

/** Whether the machine has room, and the figures for a bug report behind a press. */
function Machine({ s }: { s: SystemStatus }) {
  const { host, process: proc } = s;
  const { memory, swap, cgroup } = host;
  const loop = proc.eventLoopDelayMs;
  const stuck = s.loops.filter((item) => !item.ok);
  return (
    <Panel title="Machine">
      <div className="stack">
        {proc.runningAsRoot ? <p className="banner banner-bad">The agent runs as root.</p> : null}
        {stuck.map((item) => (
          <p key={item.name} className="banner banner-bad">
            {item.name} has stopped working{item.detail ? `: ${item.detail}` : "."}
          </p>
        ))}
        <KeyValue
          items={[
            { term: "CPU", value: <Level percent={host.cpuPercent} text={`${Math.round(host.cpuPercent)}%`} /> },
            {
              term: "Memory",
              value: (
                <Level
                  percent={memory.usedPercent}
                  text={`${bytes(memory.availableBytes)} free of ${bytes(memory.totalBytes)}`}
                />
              ),
            },
            ...s.storage.map((disk) => ({
              term: `Disk for ${disk.label}`,
              value: (
                <Level percent={disk.usedPercent} text={`${bytes(disk.freeBytes)} free of ${bytes(disk.totalBytes)}`} />
              ),
            })),
            { term: "Last backup", value: backup(s.backup) },
          ]}
        />
        <Disclosure summary="Technical details">
          <KeyValue
            items={[
              {
                term: "Machine",
                value: `${host.hostname}, ${host.platform} ${host.release} (${host.arch})${host.container ? ", in a container" : ""}`,
                mono: true,
              },
              { term: "Processor", value: `${host.cpuCount} × ${host.cpuModel || "unknown"}` },
              { term: "Load", value: host.loadAverage.map((item) => item.toFixed(2)).join(", "), mono: true },
              ...(swap && swap.totalBytes > 0
                ? [{ term: "Swap", value: `${bytes(swap.freeBytes)} free of ${bytes(swap.totalBytes)}` }]
                : []),
              ...(cgroup && cgroup.memoryLimitBytes !== null
                ? [
                    {
                      term: "Memory limit",
                      value: `${bytes(cgroup.memoryUsedBytes ?? 0)} of ${bytes(cgroup.memoryLimitBytes)}`,
                    },
                  ]
                : []),
              ...(cgroup && cgroup.cpuLimit !== null ? [{ term: "CPU limit", value: cgroup.cpuLimit }] : []),
              ...(host.processCount === null ? [] : [{ term: "Processes", value: count(host.processCount) }]),
              { term: "Agent", value: `${proc.appVersion} on ${proc.runtime}, process ${proc.pid}`, mono: true },
              { term: "Agent up for", value: dur(proc.uptimeSeconds) },
              {
                term: "Agent uses",
                value: `${bytes(proc.rssBytes)} of memory (heap ${bytes(proc.heapUsedBytes)}), ${proc.cpuPercent.toFixed(1)}% of one core`,
              },
              ...(loop
                ? [
                    {
                      term: "Event loop delay",
                      value: `mean ${loop.mean.toFixed(1)} ms, p99 ${loop.p99.toFixed(1)} ms, most ${loop.max.toFixed(1)} ms`,
                    },
                  ]
                : []),
              ...(proc.childCount === null ? [] : [{ term: "Child processes", value: proc.childCount }]),
              {
                term: "Database",
                value: `${bytes(s.database.bytes)}, and ${bytes(s.database.walBytes)} not merged yet`,
              },
              ...s.storage.map((disk) => ({ term: `Path of ${disk.label}`, value: disk.path, mono: true })),
            ]}
          />
        </Disclosure>
      </div>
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
    <QueryView query={system} skeleton={<ScreenSkeleton />}>
      {(s) => (
        <div className="grid">
          <Updates />
          <RemoteAccess report={s.exposure} />
          <Connections links={s.connections} />
          <Machine s={s} />
        </div>
      )}
    </QueryView>
  );
}
