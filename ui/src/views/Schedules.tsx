import type { RoutineWithLastRun } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Button, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { ago, schedule } from "../lib/format.js";
import { keys, useAction, useSchedules } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";

function RoutineActions({ routine }: { routine: RoutineWithLastRun }) {
  const active = routine.status === "active";
  const run = useAction({
    run: () => call(api.runRoutine, { params: { name: routine.name } }),
    success: `Routine ${routine.name} queued`,
    invalidates: [keys.schedules],
  });
  const toggle = useAction({
    run: () => call(active ? api.pauseRoutine : api.resumeRoutine, { params: { name: routine.name } }),
    success: active ? `Paused ${routine.name}` : `Resumed ${routine.name}`,
    invalidates: [keys.schedules],
  });
  const busy = run.isPending || toggle.isPending;
  return (
    <div className="actions actions-tight">
      <Button size="small" disabled={busy} onClick={() => run.mutate(undefined)}>Run now</Button>
      <Button size="small" variant="ghost" disabled={busy} onClick={() => toggle.mutate(undefined)}>{active ? "Pause" : "Resume"}</Button>
    </div>
  );
}

export function Schedules() {
  const schedules = useSchedules();
  return (
    <QueryView query={schedules} skeleton={<Skeleton lines={8} />}>
      {({ routines, timers }) => (
        <div className="grid">
          <Panel
            title="Routines"
            flush
            actions={<span className="hint">Create with <span className="mono">always-on routine save &lt;name&gt; &lt;every|cron:…&gt; &lt;instruction&gt;</span></span>}
          >
            <DataTable
              wide
              rows={routines}
              rowKey={(row) => row.name}
              empty="No routines yet. Save one with the CLI and it runs on its schedule."
              columns={[
                { header: "Name", render: (row) => <a href={sessionHref(`routine:${row.name}`)}>{row.name}</a> },
                { header: "Schedule", className: "mono", render: (row) => schedule(row.cron, row.everySeconds) },
                { header: "Agent", render: (row) => row.agent ?? "—" },
                { header: "Next", className: "nowrap", render: (row) => (row.status === "active" ? ago(row.dueAt) : "—") },
                {
                  header: "Last run",
                  render: (row) => row.lastRun ? <span className="inline"><StatusBadge status={row.lastRun.outcome} /> <span className="muted small">{ago(row.lastRun.createdAt)}</span></span> : "—",
                },
                { header: "Status", render: (row) => <StatusBadge status={row.status === "active" ? "active" : "paused"} /> },
                { header: "Actions", bare: true, render: (row) => <RoutineActions routine={row} /> },
              ]}
            />
          </Panel>
          <Panel title="Timers and follow-ups" flush>
            <DataTable
              rows={timers}
              rowKey={(row) => row.id}
              empty="No pending timers. The agent sets them with schedule tools; they appear here until they fire."
              columns={[
                { header: "Kind", render: (row) => <Badge tone="info">{row.kind}</Badge> },
                { header: "Due", className: "nowrap", render: (row) => ago(row.dueAt) },
                { header: "Repeats", className: "mono", render: (row) => schedule(row.cron, row.everySeconds) },
                { header: "Session", className: "wrap", render: (row) => (row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> : "—") },
                { header: "Payload", className: "mono small wrap", render: (row) => row.payload },
              ]}
            />
          </Panel>
        </div>
      )}
    </QueryView>
  );
}
