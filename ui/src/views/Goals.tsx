import type { Goal, GoalStatus, GoalsResponse, OutreachResponse } from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { IconBack } from "../components/icons.js";
import { Button, EmptyState, KeyValue, Outcome, Panel, ScreenSkeleton } from "../components/primitives.js";
import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import { label as statusWord, plural, schedule } from "../lib/format.js";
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
            <a className="btn" href={formatRoute({ view: "sessions", param: NEW_SESSION })}>
              Start a conversation
            </a>
          }
        >
          No goals yet. Ask the agent to set one.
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
            <p className="list-group-label">{label}</p>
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
  if (!text) return null;
  return (
    <section className="goal-section">
      <h3>{title}</h3>
      <p className="prose">{text}</p>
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
            ? "The agent stops working on it. You can resume it later."
            : "The agent stops working on it. You can resume it later.",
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
        <h2 className="mono wrap">{goal.slug}</h2>
      </header>
      <div className="panel-body goal-body">
        {goal.provenance === "inferred_untrusted" ? (
          <p className="banner banner-warn">Untrusted content shaped this goal.</p>
        ) : null}
        <Section title="Outcome" text={goal.outcome} />
        <Section title="Done when" text={goal.doneWhen} />
        <Section title="Current state" text={goal.state} />
        <Section title="Next step" text={goal.nextStep} />
        <div className="actions">
          {goal.status === "active" ? (
            <Button disabled={busy} onClick={() => void set("paused")}>
              Pause goal
            </Button>
          ) : null}
          {goal.status !== "active" ? (
            <Button
              variant="primary"
              disabled={busy || atCap}
              title={atCap ? `There are already ${maxActive} active goals` : undefined}
              onClick={() => void set("active")}
            >
              Resume goal
            </Button>
          ) : null}
          {goal.status === "active" || goal.status === "paused" ? (
            <>
              <Button disabled={busy} onClick={() => void set("completed")}>
                Complete goal
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => void set("abandoned")}>
                Abandon goal
              </Button>
            </>
          ) : null}
          <a className="btn btn-ghost" href={formatRoute({ view: "sessions", param: NEW_SESSION })}>
            Ask the agent to change it
          </a>
        </div>
      </div>
    </section>
  );
}

/** What works on the goals by itself, and when. */
function Heartbeat({ data }: { data: GoalsResponse }) {
  const { routine, cron } = data.heartbeat;
  const turnOn = useAction({
    run: () => call(api.enableRoutine, { params: { name: "heartbeat" }, body: {} }),
    success: (result) => `The heartbeat runs ${schedule(result.routine.cron, result.routine.everySeconds)}`,
    invalidates: [keys.goals, keys.schedules],
  });
  const settings = formatRoute({ view: "schedules", param: "heartbeat" });
  return (
    <Panel title="Heartbeat" help="The routine that works on active goals by itself.">
      {routine ? (
        <KeyValue
          items={[
            {
              term: "Schedule",
              value: (
                <>
                  {routine.status === "active" ? schedule(routine.cron, routine.everySeconds) : "paused"},{" "}
                  <a href={settings}>change</a>
                </>
              ),
            },
            ...(routine.status === "active" ? [{ term: "Next run", value: <Ago at={routine.dueAt} /> }] : []),
            ...(routine.lastRun
              ? [
                  {
                    term: "Last run",
                    value: (
                      <a href={sessionHref(`routine:${routine.name}`)}>
                        <Outcome outcome={routine.lastRun.outcome} /> <Ago at={routine.lastRun.createdAt} />
                      </a>
                    ),
                  },
                ]
              : []),
          ]}
        />
      ) : (
        <div className="stack">
          <p>
            It is off, so nothing works on active goals by itself.
            {cron ? " Its times are in the settings, so it starts with the agent." : ""}
          </p>
          <div className="actions">
            <Button disabled={turnOn.isPending} onClick={() => turnOn.mutate(undefined)}>
              Turn on every hour
            </Button>
            <a className="btn btn-ghost" href={settings}>
              Choose other times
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

/** What the agent offered to do, and whether it may offer more now. */
function Offers({ data }: { data: OutreachResponse }) {
  const confirm = useConfirm();
  const reopen = useAction({
    run: (topic: string) => call(api.reopenOutreach, { body: { topic } }),
    success: (result, topic) =>
      result.reopened ? `Offers about ${topic} are allowed again` : `Nothing to reopen for ${topic}`,
    invalidates: [keys.outreach],
  });
  const { state, config } = data;
  if (data.offers.length === 0) return null;
  return (
    <Panel
      title="Offers"
      flush
      help={`Things the agent suggested by itself: at most ${plural(config.maxPerDay, "offer")} in 24 hours, between ${pad(config.hours.start)} and ${pad(config.hours.end)} server time, and none for ${plural(config.backoffDays, "day")} after one you did not answer. A topic you declined is not raised again.`}
    >
      {state.allowed ? null : <p className="table-note">{state.reason ?? "No offer is allowed now."}</p>}
      <DataTable
        wide
        rows={data.offers}
        rowKey={(row) => row.id}
        columns={[
          { header: "Topic", className: "mono", render: (row) => row.topic },
          { header: "Message", className: "wrap cell-message", render: (row) => row.message },
          { header: "Status", render: (row) => statusWord(row.status) },
          { header: "Sent", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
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
                      body: "The agent may offer help about this topic again.",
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
      <QueryView query={goals} skeleton={<ScreenSkeleton split />}>
        {(data) => {
          const shown =
            data.goals.find((goal) => goal.slug === slug) ??
            (slug ? undefined : (data.goals.find((goal) => goal.status === "active") ?? data.goals[0]));
          const activeCount = data.goals.filter((goal) => goal.status === "active").length;
          return (
            <>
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
                ) : slug ? (
                  <section className="panel split-detail">
                    <EmptyState>No goal is named {slug}.</EmptyState>
                  </section>
                ) : null}
              </div>
              <div className="goals-aside">
                <Heartbeat data={data} />
              </div>
            </>
          );
        }}
      </QueryView>
      <div className="goals-aside">
        <QueryView query={outreach} skeleton={null}>
          {(data) => <Offers data={data} />}
        </QueryView>
      </div>
    </div>
  );
}
