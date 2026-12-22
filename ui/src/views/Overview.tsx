import type { DashboardSnapshot, SnapshotDeferredRow } from "../../../src/http/ui/types.js";
import { ApprovalCard, type ApprovalItem } from "../components/ApprovalCard.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Feed } from "../components/FeedItem.js";
import { LimitMeter, Limits } from "../components/Meter.js";
import { NoticeList } from "../components/Notices.js";
import { Badge, EmptyState, Panel, Skeleton, Stat, Stats, StatusBadge } from "../components/primitives.js";
import { RunList } from "../components/RunCard.js";
import { attention } from "../lib/attention.js";
import { ago, count, plural, tokens, usd } from "../lib/format.js";
import { useLive } from "../lib/live.js";
import { visibleFeed } from "../lib/live-reducer.js";
import { useDashboard, useGoals } from "../lib/queries.js";
import { formatRoute, sessionHref } from "../lib/route.js";

function toApproval(row: SnapshotDeferredRow): ApprovalItem {
  return {
    id: row.id, sessionKey: row.sessionKey, toolName: row.toolName, arguments: row.argumentsJson,
    status: row.status, createdAt: row.createdAt, expiresAt: row.expiresAt,
    tainted: row.tainted, note: row.note, remember: row.remember,
  };
}

function Summary({ d, running }: { d: DashboardSnapshot; running: number }) {
  const m = d.metrics;
  const waiting = (m.events["pending"] ?? 0) + (m.events["running"] ?? 0);
  const retrying = m.events["failed"] ?? 0;
  const headline = m.stopped ? "Paused" : m.budgetReached ? "Waiting for tomorrow" : running ? `Working on ${plural(running, "run")}` : "Idle, ready for work";
  return (
    <section className="summary" aria-label="Today">
      <div className="summary-state">
        <p className={`summary-headline ${running && !m.stopped ? "is-running" : ""}`}><span className="pulse-dot" aria-hidden="true" />{headline}</p>
        <p className="muted">
          {d.model && d.model !== d.brain ? `${d.model} on ${d.brain}` : d.brain || "no model"}
          {d.engine && d.engine !== "native" ? ` · ${d.engine}` : ""}
        </p>
      </div>
      <Limits>
        <LimitMeter label="Runs today" used={m.runsToday} limit={m.runsLimit} format={count} />
        <LimitMeter label="Tokens today" used={m.tokensToday} limit={m.tokensLimit} format={tokens} />
      </Limits>
      <Stats>
        <Stat label="Inbox" value={waiting} note={retrying ? `${retrying} retrying` : "waiting"} href={formatRoute({ view: "logs", param: null })} />
        <Stat label="Active goals" value={d.goals.active} note={`${plural(d.offers.open, "open offer")}`} href={formatRoute({ view: "goals", param: null })} />
        <Stat label="Spend, 14 days" value={usd(d.usage.totals.costUsd)} note={plural(d.usage.totals.runs, "run")} href={formatRoute({ view: "usage", param: null })} />
        <Stat label="Wallet" value={m.walletOpen ? usd(m.walletAvailableUsd) : "Off"} note={m.walletOpen ? `${usd(m.walletHeldUsd)} held` : "daily limits only"} href={formatRoute({ view: "usage", param: null })} />
      </Stats>
    </section>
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
    <QueryView query={dashboard} skeleton={<><Skeleton lines={3} block /><Skeleton lines={6} block /></>}>
      {(d) => {
        const pending = d.deferred.filter((row) => row.status === "pending");
        return (
          <div className="grid">
            <Summary d={d} running={runs.length} />
            <NoticeList label="Needs attention" items={attention(d)} />
            <div className="grid cols-main">
              <div className="grid">
                {pending.length ? (
                  <Panel title="Needs your decision" actions={<Badge tone="warn">{d.metrics.deferredPending}</Badge>}>
                    <div className="stack">{pending.map((row) => <ApprovalCard key={row.id} item={toApproval(row)} />)}</div>
                  </Panel>
                ) : null}
                {runs.length ? (
                  <Panel title="Running now" actions={<a className="small" href={formatRoute({ view: "live", param: null })}>Open live view</a>}>
                    <RunList runs={runs} />
                  </Panel>
                ) : null}
                <Panel title="Live activity" flush>
                  <Feed events={visibleFeed(state.feed, { limit: 40 })} feed={state.feed} />
                </Panel>
              </div>
              <div className="grid">
                <GoalsStrip />
                <Panel title="Recent runs" flush>
                  <DataTable
                    rows={d.runs.slice(0, 12)}
                    rowKey={(row) => row.id}
                    empty="No runs yet."
                    columns={[
                      { header: "Session", className: "wrap", render: (row) => row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> : "—" },
                      { header: "Outcome", render: (row) => <StatusBadge status={row.outcome} /> },
                      { header: "Tokens", num: true, render: (row) => tokens((row.tokensIn ?? 0) + (row.tokensOut ?? 0)) },
                      { header: "When", className: "nowrap muted", render: (row) => ago(row.createdAt) },
                    ]}
                  />
                </Panel>
              </div>
            </div>
          </div>
        );
      }}
    </QueryView>
  );
}
