import { useDeferredValue, useMemo, useState } from "react";
import type { DashboardSnapshot } from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { ApprovalCard } from "../components/ApprovalCard.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Feed } from "../components/FeedItem.js";
import { LimitMeter, Limits } from "../components/Meter.js";
import { NoticeList } from "../components/Notices.js";
import { Button, Count, EmptyState, Panel, Skeleton, Stat, Stats, StatusBadge } from "../components/primitives.js";
import { RunList } from "../components/RunCard.js";
import { attention, type Notice } from "../lib/attention.js";
import { count, plural, tokens, usd } from "../lib/format.js";
import { selectActive, selectFeed, selectRunning, useLiveState } from "../lib/live.js";
import { visibleFeed } from "../lib/live-reducer.js";
import { useDashboard, useGoals } from "../lib/queries.js";
import { useStreamStatus } from "../lib/stream-status.js";
import { formatRoute, NEW_SESSION, sessionHref } from "../lib/route.js";

/** Approvals and notices on this page before it links to the rest. */
const SHOWN_APPROVALS = 3;
const SHOWN_NOTICES = 4;

function RunningNow() {
  const active = useLiveState(selectActive);
  const offline = useStreamStatus() === "offline";
  if (active.size === 0) return null;
  return (
    <Panel
      title={offline ? "Running when last seen" : "Running now"}
      actions={
        <a className="small" href={formatRoute({ view: "live", param: null })}>
          Open live view
        </a>
      }
    >
      <RunList runs={[...active.values()]} />
    </Panel>
  );
}

function LiveActivity() {
  const feed = useDeferredValue(useLiveState(selectFeed));
  const events = useMemo(() => visibleFeed(feed, { limit: 40 }), [feed]);
  return (
    <Panel title="Live activity" flush>
      <Feed events={events} feed={feed} />
    </Panel>
  );
}

function Summary({ d }: { d: DashboardSnapshot }) {
  const m = d.metrics;
  const running = useLiveState(selectRunning);
  const offline = useStreamStatus() === "offline";
  const works = running > 0 && !m.stopped && !offline;
  const waiting = (m.events["pending"] ?? 0) + (m.events["running"] ?? 0);
  const retrying = m.eventsRetrying;
  const headline = m.stopped
    ? "Paused"
    : m.budgetReached
      ? "Waiting for tomorrow"
      : offline
        ? running
          ? `Last seen working on ${plural(running, "run")}`
          : "Last seen idle"
        : running
          ? `Working on ${plural(running, "run")}`
          : "Idle, ready for work";
  return (
    <section className="summary" aria-label="Today">
      <div className="summary-state">
        <p className={`summary-headline ${works ? "is-running" : ""}`}>
          {works ? <span className="pulse-dot" aria-hidden="true" /> : null}
          {headline}
        </p>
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
        <Stat
          label="Inbox"
          value={waiting}
          note={retrying ? `${retrying} retrying` : "waiting"}
          href={formatRoute({ view: "logs", param: null })}
        />
        <Stat
          label="Active goals"
          value={d.goals.active}
          note={plural(d.offers.open, "open offer")}
          href={formatRoute({ view: "goals", param: null })}
        />
        <Stat
          label="Spend, 14 days"
          value={usd(d.usage.totals.costUsd)}
          note={plural(d.usage.totals.runs, "run")}
          href={formatRoute({ view: "usage", param: null })}
        />
        <Stat
          label="Wallet"
          value={m.walletOpen ? usd(m.walletAvailableUsd) : "Off"}
          note={m.walletOpen ? `${usd(m.walletHeldUsd)} held` : "daily limits only"}
          href={formatRoute({ view: "usage", param: null })}
        />
      </Stats>
    </section>
  );
}

function GoalsStrip() {
  const goals = useGoals();
  return (
    <Panel
      title="Active goals"
      actions={
        <a className="small" href={formatRoute({ view: "goals", param: null })}>
          All goals
        </a>
      }
    >
      <QueryView query={goals} skeleton={<Skeleton lines={2} />}>
        {(data) => {
          const active = data.goals.filter((goal) => goal.status === "active");
          const beats = data.heartbeat.routine?.status === "active";
          if (active.length === 0) {
            return (
              <EmptyState
                action={
                  <a className="btn btn-small" href={formatRoute({ view: "sessions", param: NEW_SESSION })}>
                    Start a conversation
                  </a>
                }
              >
                No active goals. Ask the agent to set one.{" "}
                {beats
                  ? "The heartbeat then works on it."
                  : "To have it work on goals by itself, turn on the heartbeat."}
              </EmptyState>
            );
          }
          return (
            <>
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
              {beats ? null : (
                <p className="hint-block">
                  The heartbeat is off, so nothing works on these by itself.{" "}
                  <a href={formatRoute({ view: "goals", param: null })}>Turn it on</a>
                </p>
              )}
            </>
          );
        }}
      </QueryView>
    </Panel>
  );
}

/** The first few, so that a bad day does not push the rest of the page out of sight. */
function Attention({ items }: { items: readonly Notice[] }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  // One more than the cut is shown as is: a button would take the same room.
  const long = items.length > SHOWN_NOTICES + 1;
  const cut = long && !all;
  return (
    <Panel
      title="Needs attention"
      flush
      actions={
        // It stays after a press: a keyboard that pressed it would otherwise start again at the top of the page.
        long ? (
          <Button variant="ghost" size="small" aria-expanded={all} onClick={() => setAll(cut)}>
            {cut ? `Show all ${items.length}` : "Show fewer"}
          </Button>
        ) : null
      }
    >
      <NoticeList label="Needs attention" items={cut ? items.slice(0, SHOWN_NOTICES) : items} />
    </Panel>
  );
}

export function Overview() {
  const dashboard = useDashboard();
  return (
    <QueryView
      query={dashboard}
      skeleton={
        <>
          <Skeleton lines={3} block />
          <Skeleton lines={6} block />
        </>
      }
    >
      {(d) => {
        const pending = d.approvals;
        return (
          <div className="grid">
            <Summary d={d} />
            <Attention items={attention(d)} />
            <div className="grid cols-main">
              <div className="grid">
                {pending.length ? (
                  <Panel
                    plain
                    title="Needs your decision"
                    actions={
                      d.metrics.deferredPending > SHOWN_APPROVALS ? (
                        <a className="small" href={formatRoute({ view: "approvals", param: null })}>
                          See all {d.metrics.deferredPending}
                        </a>
                      ) : (
                        <Count>{d.metrics.deferredPending}</Count>
                      )
                    }
                  >
                    <div className="stack">
                      {pending.slice(0, SHOWN_APPROVALS).map((row) => (
                        <ApprovalCard key={row.id} item={row} />
                      ))}
                    </div>
                  </Panel>
                ) : null}
                <RunningNow />
                <LiveActivity />
              </div>
              <div className="grid">
                <GoalsStrip />
                <Panel title="Recent runs" flush>
                  <DataTable
                    rows={d.runs}
                    rowKey={(row) => row.id}
                    empty="No runs yet."
                    columns={[
                      {
                        header: "Conversation",
                        className: "wrap",
                        render: (row) =>
                          row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> : "—",
                      },
                      { header: "Outcome", render: (row) => <StatusBadge status={row.outcome} /> },
                      {
                        header: "Tokens",
                        num: true,
                        render: (row) => tokens((row.tokensIn ?? 0) + (row.tokensOut ?? 0)),
                      },
                      { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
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
