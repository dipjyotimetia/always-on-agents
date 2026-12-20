import type { DashboardSnapshot, SnapshotDeferredRow } from "../../../src/http/ui/types.js";
import { ApprovalCard, type ApprovalItem } from "../components/ApprovalCard.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Feed } from "../components/FeedItem.js";
import { Badge, EmptyState, Panel, Skeleton, Stat, Stats, StatusBadge } from "../components/primitives.js";
import { RunList } from "../components/RunCard.js";
import { ago, count, tokens, usd } from "../lib/format.js";
import { useLive } from "../lib/live.js";
import { visibleFeed } from "../lib/live-reducer.js";
import { useDashboard, useGoals } from "../lib/queries.js";
import { formatRoute, sessionHref } from "../lib/route.js";

function toApproval(row: SnapshotDeferredRow): ApprovalItem {
  return {
    id: row.id, sessionKey: row.session_key, toolName: row.tool_name, arguments: row.arguments_json,
    status: row.status, createdAt: row.created_at, expiresAt: row.expires_at,
  };
}

function StatRow({ d, running }: { d: DashboardSnapshot; running: number }) {
  const m = d.metrics;
  const events = m.events;
  const inbox = (events["pending"] ?? 0) + (events["running"] ?? 0);
  const dead = events["dead"] ?? 0;
  return (
    <Stats>
      <Stat label="Running now" value={running} note={m.stopped ? "agent is paused" : "active runs"} href={formatRoute({ view: "live", param: null })} />
      <Stat label="Approvals" value={m.deferredPending} note={`${m.deferredExpired} expired`} attention={m.deferredPending > 0} href={formatRoute({ view: "approvals", param: null })} />
      <Stat label="Inbox" value={inbox} note={`${dead} dead · ${events["failed"] ?? 0} retrying`} attention={dead > 0} href={formatRoute({ view: "logs", param: null })} />
      <Stat label="Runs today" value={count(m.runsToday)} note={`${tokens(m.tokensToday)} tokens`} />
      <Stat label="Spend · 14 days" value={usd(d.usage.totals.costUsd)} note={`${count(d.usage.totals.runs)} runs`} href={formatRoute({ view: "usage", param: null })} />
      <Stat label="Wallet" value={m.walletOpen ? usd(m.walletAvailableUsd) : "Off"} note={m.walletOpen ? `${usd(m.walletHeldUsd)} held` : "daily caps only"} />
      <Stat label="Brain" value={d.brain || "—"} note={`${d.model}${d.engine && d.engine !== "native" ? ` · ${d.engine}` : ""}`} />
      <Stat label="Active goals" value={d.goals.active} note={`${d.goals.total} total · ${d.offers.open} open offers`} href={formatRoute({ view: "goals", param: null })} />
    </Stats>
  );
}

function GoalsStrip() {
  const goals = useGoals();
  return (
    <Panel title="Active goals" actions={<a className="small" href={formatRoute({ view: "goals", param: null })}>All goals</a>}>
      <QueryView query={goals} skeleton={<Skeleton lines={2} />}>
        {(data) => {
          const active = data.goals.filter((goal) => goal.status === "active");
          if (active.length === 0) {
            return <EmptyState>No active goals. Ask the agent in a conversation to set one; the heartbeat then advances it.</EmptyState>;
          }
          return (
            <ul className="goal-strip">
              {active.map((goal) => (
                <li key={goal.slug}>
                  <a href={formatRoute({ view: "goals", param: goal.slug })} className="goal-strip-item">
                    <span className="goal-strip-slug mono">{goal.slug}</span>
                    <span className="goal-strip-outcome">{goal.outcome.split("\n")[0]}</span>
                    {goal.nextStep ? <span className="muted small">Next: {goal.nextStep.split("\n")[0]}</span> : null}
                  </a>
                </li>
              ))}
            </ul>
          );
        }}
      </QueryView>
    </Panel>
  );
}

export function Overview() {
  const dashboard = useDashboard();
  const { state } = useLive();
  const runs = [...state.active.values()];
  return (
    <QueryView query={dashboard} skeleton={<><Skeleton lines={2} block /><Skeleton lines={6} /></>}>
      {(d) => {
        const pending = d.deferred.filter((row) => row.status === "pending");
        return (
          <>
            <StatRow d={d} running={runs.length} />
            <div className="grid cols-main">
              <div className="grid">
                <Panel title="Running now" actions={<a className="small" href={formatRoute({ view: "live", param: null })}>Open live view</a>}>
                  <RunList runs={runs} />
                </Panel>
                <Panel title="Live activity" flush>
                  <Feed events={visibleFeed(state.feed, { limit: 40 })} feed={state.feed} />
                </Panel>
              </div>
              <div className="grid">
                <Panel title="Needs your decision" actions={pending.length ? <Badge tone="warn">{pending.length}</Badge> : null}>
                  {pending.length ? (
                    <div className="stack">{pending.map((row) => <ApprovalCard key={row.id} item={toApproval(row)} compact />)}</div>
                  ) : (
                    <EmptyState>No approvals waiting.</EmptyState>
                  )}
                </Panel>
                <GoalsStrip />
                <Panel title="Recent runs" flush>
                  <DataTable
                    rows={d.runs.slice(0, 12)}
                    rowKey={(row) => row.id}
                    empty="No runs yet."
                    columns={[
                      { header: "Session", render: (row) => row.session_key ? <a className="wrap" href={sessionHref(row.session_key)}>{row.session_key}</a> : "—" },
                      { header: "Outcome", render: (row) => <StatusBadge status={row.outcome} /> },
                      { header: "Tokens", num: true, render: (row) => tokens((row.tokens_in ?? 0) + (row.tokens_out ?? 0)) },
                      { header: "When", className: "nowrap muted", render: (row) => ago(row.created_at) },
                    ]}
                  />
                </Panel>
              </div>
            </div>
          </>
        );
      }}
    </QueryView>
  );
}
