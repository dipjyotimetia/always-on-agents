import type { Goal, GoalStatus, GoalsResponse, OutreachResponse } from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { IconBack, IconHeart, IconMegaphone } from "../components/icons.js";
import { Badge, Button, EmptyState, KeyValue, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import { ago, dateTime, schedule } from "../lib/format.js";
import { keys, useAction, useGoals, useOutreach } from "../lib/queries.js";
import { NEW_SESSION, formatRoute, sessionHref, type ViewProps } from "../lib/route.js";
import { useListScroll } from "../lib/use-route.js";

const GROUPS: readonly { status: GoalStatus; label: string }[] = [
  { status: "active", label: "Active" },
  { status: "paused", label: "Paused" },
  { status: "completed", label: "Completed" },
  { status: "abandoned", label: "Abandoned" },
];

function firstLine(text: string): string {
  return text.split("\n")[0] ?? "";
}

function GoalList({ goals, selected }: { goals: readonly Goal[]; selected: string | null }) {
  if (goals.length === 0) {
    return (
      <section className="panel split-list" aria-label="Goals">
        <EmptyState
          action={
            <a className="btn btn-small" href={formatRoute({ view: "sessions", param: NEW_SESSION })}>
              Start a conversation
            </a>
          }
        >
          No goals yet. Ask the agent to set one, with an outcome and how you will know it is done.
        </EmptyState>
      </section>
    );
  }
  return (
    <section className="panel split-list" aria-label="Goals">
      {GROUPS.map(({ status, label }) => {
        const items = goals.filter((goal) => goal.status === status);
        if (items.length === 0) return null;
        return (
          <div key={status} className="list-group">
            <p className="list-group-label">
              {label} <span className="muted">{items.length}</span>
            </p>
            <ul className="list">
              {items.map((goal) => (
                <li key={goal.slug}>
                  <a
                    className="list-item"
                    href={formatRoute({ view: "goals", param: goal.slug })}
                    aria-current={goal.slug === selected ? "true" : undefined}
                  >
                    <span className="list-title mono">{goal.slug}</span>
                    <span className="list-summary">{firstLine(goal.outcome)}</span>
                    <span className="list-meta">
                      <StatusBadge status={goal.status} />
                      <span>
                        updated <Ago at={goal.updated} />
                      </span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}

function Section({ title, text }: { title: string; text: string }) {
  return (
    <section className="goal-section">
      <h3>{title}</h3>
      {text ? <p className="prose">{text}</p> : <p className="muted">Not written yet.</p>}
    </section>
  );
}

function GoalDetail({
  goal,
  maxActive,
  activeCount,
  onBack,
}: {
  goal: Goal;
  maxActive: number;
  activeCount: number;
  onBack(): void;
}) {
  const confirm = useConfirm();
  const change = useAction({
    run: (status: GoalStatus) => call(api.setGoalStatus, { params: { slug: goal.slug }, body: { status } }),
    success: (result) => `Goal ${result.goal.slug} is now ${result.goal.status}`,
    invalidates: [keys.goals],
  });
  const set = async (status: GoalStatus) => {
    if (status === "completed" || status === "abandoned") {
      const ok = await confirm({
        title: status === "completed" ? `Mark ${goal.slug} completed?` : `Abandon ${goal.slug}?`,
        body:
          status === "completed"
            ? "The heartbeat stops working on it. You can resume it later."
            : "The heartbeat stops working on it and it moves to Abandoned. You can resume it later.",
        confirm: status === "completed" ? "Mark completed" : "Abandon goal",
        tone: status === "completed" ? "primary" : "danger",
      });
      if (!ok) return;
    }
    change.mutate(status);
  };
  const busy = change.isPending;
  const atCap = goal.status !== "active" && activeCount >= maxActive;
  return (
    <section className="panel split-detail" aria-label={`Goal ${goal.slug}`}>
      <header className="panel-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>
          Back
        </Button>
        <div className="chat-title">
          <h2 className="mono wrap">{goal.slug}</h2>
          <p className="list-meta">
            <StatusBadge status={goal.status} />
            <Badge tone={goal.provenance === "inferred_untrusted" ? "warn" : "neutral"}>
              {goal.provenance === "inferred_untrusted" ? "shaped by untrusted content" : `by ${goal.provenance}`}
            </Badge>
          </p>
        </div>
      </header>
      <div className="panel-body goal-body">
        <Section title="Outcome" text={goal.outcome} />
        <Section title="Done when" text={goal.doneWhen} />
        <Section title="Current state" text={goal.state} />
        <Section title="Next step" text={goal.nextStep} />
        <KeyValue
          items={[
            { term: "Created", value: `${dateTime(goal.created)} (${ago(goal.created)})` },
            { term: "Updated", value: `${dateTime(goal.updated)} (${ago(goal.updated)})` },
            { term: "File", value: `memory/goals/${goal.slug}.md`, mono: true },
          ]}
        />
        <div className="actions">
          {goal.status === "active" ? (
            <Button disabled={busy} onClick={() => void set("paused")}>
              Pause
            </Button>
          ) : null}
          {goal.status !== "active" ? (
            <Button
              variant="primary"
              disabled={busy || atCap}
              title={atCap ? `There are already ${maxActive} active goals` : undefined}
              onClick={() => void set("active")}
            >
              Resume
            </Button>
          ) : null}
          {goal.status === "active" || goal.status === "paused" ? (
            <>
              <Button variant="ok" disabled={busy} onClick={() => void set("completed")}>
                Complete
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => void set("abandoned")}>
                Abandon
              </Button>
            </>
          ) : null}
        </div>
        <p className="hint-block">
          The agent owns the goal text. To change the outcome or next step,{" "}
          <a href={formatRoute({ view: "sessions", param: NEW_SESSION })}>ask it in a conversation</a>.
        </p>
      </div>
    </section>
  );
}

function HeartbeatCard({ data }: { data: GoalsResponse }) {
  const { routine, cron } = data.heartbeat;
  const turnOn = useAction({
    run: () => call(api.enableRoutine, { params: { name: "heartbeat" }, body: {} }),
    success: (result) => `The heartbeat runs ${schedule(result.routine.cron, result.routine.everySeconds)}`,
    invalidates: [keys.goals, keys.schedules],
  });
  const settings = formatRoute({ view: "schedules", param: "heartbeat" });
  return (
    <Panel
      title={
        <>
          <IconHeart /> Heartbeat
        </>
      }
      actions={
        routine ? <StatusBadge status={routine.status === "active" ? "active" : "paused"} /> : <Badge>off</Badge>
      }
    >
      {routine ? (
        <KeyValue
          items={[
            {
              term: "Schedule",
              value: (
                <>
                  {schedule(routine.cron, routine.everySeconds)}, <a href={settings}>change</a>
                </>
              ),
            },
            { term: "Next run", value: routine.status === "active" ? <Ago at={routine.dueAt} /> : "paused" },
            {
              term: "Last run",
              value: routine.lastRun ? (
                <>
                  <StatusBadge status={routine.lastRun.outcome} /> <Ago at={routine.lastRun.createdAt} />
                </>
              ) : (
                "never"
              ),
            },
            {
              term: "Conversation",
              value: <a href={sessionHref(`routine:${routine.name}`)}>routine:{routine.name}</a>,
            },
          ]}
        />
      ) : (
        <div className="stack">
          <p className="muted">
            Not turned on, so nothing works on active goals by itself.
            {cron
              ? " HEARTBEAT_CRON is set, so it starts with the agent."
              : " It runs every hour unless you choose other times."}
          </p>
          <div className="actions">
            <Button variant="primary" disabled={turnOn.isPending} onClick={() => turnOn.mutate(undefined)}>
              Turn on
            </Button>
            <a className="btn btn-ghost" href={settings}>
              Choose the times
            </a>
          </div>
        </div>
      )}
    </Panel>
  );
}

function pad(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function OutreachCard({ data }: { data: OutreachResponse }) {
  const { state, config } = data;
  return (
    <Panel
      title={
        <>
          <IconMegaphone /> Outreach budget
        </>
      }
      actions={<Badge tone={state.allowed ? "ok" : "warn"}>{state.allowed ? "offer allowed" : "not now"}</Badge>}
    >
      {state.allowed ? null : <p className="banner banner-warn">{state.reason ?? "No offer is allowed now."}</p>}
      <KeyValue
        items={[
          {
            term: "Last 24 hours",
            value: `${data.sentLast24h} of ${config.maxPerDay} offer${config.maxPerDay === 1 ? "" : "s"}`,
          },
          { term: "Hours", value: `${pad(config.hours.start)}–${pad(config.hours.end)} server time` },
          {
            term: "Back-off",
            value: `${config.backoffDays} day${config.backoffDays === 1 ? "" : "s"} after an unanswered offer`,
          },
        ]}
      />
    </Panel>
  );
}

function Offers({ data }: { data: OutreachResponse }) {
  const confirm = useConfirm();
  const reopen = useAction({
    run: (topic: string) => call(api.reopenOutreach, { body: { topic } }),
    success: (result, topic) =>
      result.reopened ? `Offers about ${topic} are allowed again` : `Nothing to reopen for ${topic}`,
    invalidates: [keys.outreach],
  });
  return (
    <Panel
      title="Offers"
      flush
      actions={
        <span className="hint">The agent suggests through offer_help only; a declined topic is not raised again.</span>
      }
    >
      <DataTable
        wide
        rows={data.offers}
        rowKey={(row) => row.id}
        empty="No offers yet. When the budget allows, the heartbeat may suggest something you would want."
        columns={[
          { header: "Topic", className: "mono", render: (row) => row.topic },
          { header: "Message", className: "wrap cell-message", render: (row) => row.message },
          { header: "Status", render: (row) => <StatusBadge status={row.status} /> },
          { header: "Sent", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
          {
            header: "Answered",
            className: "nowrap muted",
            render: (row) => (row.resolvedAt ? <Ago at={row.resolvedAt} /> : "—"),
          },
          {
            header: "Actions",
            bare: true,
            render: (row) =>
              row.status === "declined" ? (
                <Button
                  size="small"
                  disabled={reopen.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      title: `Reopen “${row.topic}”?`,
                      body: "The agent may offer help about this topic again, within the daily budget.",
                      confirm: "Reopen topic",
                    });
                    if (ok) reopen.mutate(row.topic);
                  }}
                >
                  Reopen topic
                </Button>
              ) : null,
          },
        ]}
      />
    </Panel>
  );
}

export function Goals({ route, navigate }: ViewProps) {
  const goals = useGoals();
  const outreach = useOutreach();
  const slug = route.param;
  useListScroll(slug !== null);
  return (
    <div className="goals-page" data-detail={slug ? "true" : "false"}>
      <div className="grid cols-even goals-aside">
        <QueryView query={goals} skeleton={<Skeleton lines={4} block />}>
          {(data) => <HeartbeatCard data={data} />}
        </QueryView>
        <QueryView query={outreach} skeleton={<Skeleton lines={4} block />}>
          {(data) => <OutreachCard data={data} />}
        </QueryView>
      </div>
      <QueryView query={goals} skeleton={<Skeleton lines={8} />}>
        {(data) => {
          const shown =
            data.goals.find((goal) => goal.slug === slug) ??
            (slug ? undefined : (data.goals.find((goal) => goal.status === "active") ?? data.goals[0]));
          const activeCount = data.goals.filter((goal) => goal.status === "active").length;
          return (
            <div className="split" data-detail={slug ? "true" : "false"}>
              <GoalList goals={data.goals} selected={shown?.slug ?? null} />
              {shown ? (
                <GoalDetail
                  key={shown.slug}
                  goal={shown}
                  maxActive={data.maxActive}
                  activeCount={activeCount}
                  onBack={() => navigate({ view: "goals", param: null })}
                />
              ) : (
                <section className="panel split-detail">
                  <EmptyState>
                    {slug ? `No goal named ${slug}.` : "Select a goal to see its outcome and next step."}
                  </EmptyState>
                </section>
              )}
            </div>
          );
        }}
      </QueryView>
      <div className="goals-aside">
        <QueryView query={outreach} skeleton={<Skeleton lines={4} />}>
          {(data) => <Offers data={data} />}
        </QueryView>
      </div>
    </div>
  );
}
