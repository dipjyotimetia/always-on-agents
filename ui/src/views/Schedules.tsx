import { useQueryClient } from "@tanstack/react-query";
import type { ManagedRoutine, RoutineWithLastRun, SchedulesView, TimerRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { FormProblem } from "../components/FormProblem.js";
import { Field, Select, Unsaved } from "../components/form.js";
import { HelpTip } from "../components/HelpTip.js";
import { IconBack, IconPlus } from "../components/icons.js";
import {
  Button,
  Disclosure,
  EmptyState,
  Outcome,
  Panel,
  ScreenSkeleton,
  Skeleton,
  Status,
} from "../components/primitives.js";
import { call } from "../lib/api.js";
import { forgetForm } from "../lib/drafts.js";
import { cronWords, schedule } from "../lib/format.js";
import { eventSummary } from "../lib/describe-call.js";
import { keys, useAction, useCatalog, useRoutineHistory, useSchedules } from "../lib/queries.js";
import { useRecordDraft } from "../lib/record-draft.js";
import {
  addCondition,
  CONDITION_OPS,
  routineBody,
  routineDraft,
  START_LABELS,
  STARTS,
  startsWhen,
  withRoutine,
  type RoutineDraft,
} from "../lib/routine-form.js";
import { formatRoute, NEW_ROUTINE, sessionHref, type ViewProps } from "../lib/route.js";

/** What an edited routine is kept under; a new one by what it starts on. */
const routineForm = (name: string | undefined, source?: string) =>
  name === undefined ? `new routine:${source ?? ""}` : `routine:${name}`;

const routineHref = (name: string) => formatRoute({ view: "schedules", param: name });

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
      {routine.trigger ? null : (
        <Button
          size="small"
          disabled={busy}
          aria-label={`Run now: ${routine.name}`}
          onClick={() => run.mutate(undefined)}
        >
          Run now
        </Button>
      )}
      <Button
        size="small"
        variant="ghost"
        disabled={busy}
        aria-label={`${active ? "Pause" : "Resume"} ${routine.name}`}
        onClick={() => toggle.mutate(undefined)}
      >
        {active ? "Pause" : "Resume"}
      </Button>
    </div>
  );
}

function EventFields({
  draft,
  sources,
  change,
}: {
  draft: RoutineDraft;
  sources: readonly string[];
  change(patch: Partial<RoutineDraft>): void;
}) {
  return (
    <>
      <div className="form-row">
        <Field label="Event source" help="email, plugin, or the name of a webhook.">
          <input
            required
            list="event-sources"
            maxLength={64}
            pattern="[A-Za-z0-9][A-Za-z0-9_.:\-]*"
            title="Letters, digits and _ . : - without spaces."
            autoComplete="off"
            spellCheck={false}
            value={draft.source}
            onChange={(event) => change({ source: event.target.value })}
          />
        </Field>
        <datalist id="event-sources">
          {sources.map((source) => (
            <option key={source} value={source} />
          ))}
        </datalist>
        <Field label="At most, per hour" help="More events wait their turn.">
          <input
            required
            type="number"
            min={1}
            max={60}
            value={draft.maxPerHour}
            onChange={(event) => change({ maxPerHour: event.target.value })}
          />
        </Field>
      </div>
      {draft.where.map((condition, index) => {
        const set = (patch: Partial<typeof condition>) =>
          change({ where: draft.where.map((item) => (item.id === condition.id ? { ...item, ...patch } : item)) });
        return (
          <fieldset key={condition.id} className="condition">
            <legend>{index === 0 ? "Only when" : "and"}</legend>
            <div className="form-row">
              <Field
                label="Field"
                help="An email has from, to, subject and text; a sender can be an address or @example.com. A plugin event has plugin, type and title. A webhook event has event, such as issues.opened, and data with what the service sent, such as data.repository.full_name."
              >
                <input
                  required
                  maxLength={200}
                  placeholder="subject"
                  autoComplete="off"
                  spellCheck={false}
                  value={condition.field}
                  onChange={(event) => set({ field: event.target.value })}
                />
              </Field>
              <Field label="Test">
                <Select value={condition.op} options={CONDITION_OPS} onChange={(op) => set({ op })} />
              </Field>
              <Field label="Value">
                <input
                  required
                  maxLength={200}
                  autoComplete="off"
                  value={condition.value}
                  onChange={(event) => set({ value: event.target.value })}
                />
              </Field>
            </div>
            <Button
              size="small"
              variant="ghost"
              onClick={() => change({ where: draft.where.filter((item) => item.id !== condition.id) })}
            >
              Remove condition
            </Button>
          </fieldset>
        );
      })}
      {draft.where.length < 5 ? (
        <div className="actions">
          <Button
            size="small"
            icon={<IconPlus />}
            onClick={() => change({ where: addCondition(draft.where, draft.source) })}
          >
            Add a condition
          </Button>
          <HelpTip about="Conditions">
            They choose which events start the routine. They do not vouch for them: an event stays untrusted, so risky
            steps still ask you.
          </HelpTip>
        </div>
      ) : null}
    </>
  );
}

function CronField({ value, timeZone, onChange }: { value: string; timeZone: string; onChange(value: string): void }) {
  const words = cronWords(value);
  return (
    <div className="cron">
      <Field
        label="Times"
        help={`Cron: minute, hour, day, month, weekday. 0 9 * * 1-5 is weekdays at 9:00. Times are in the agent's time zone, ${timeZone}.`}
      >
        <input
          required
          className="mono"
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      {/* What was typed, read back: cron is easy to get wrong. */}
      <p className="meta" role="status">
        {words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}.` : ""}
      </p>
    </div>
  );
}

function RoutineForm({
  routine,
  source,
  sources,
  timeZone,
  onSaved,
}: {
  routine: RoutineWithLastRun | undefined;
  source: string | undefined;
  sources: readonly string[];
  timeZone: string;
  onSaved(name: string): void;
}) {
  const form = useRecordDraft(routineForm(routine?.name, source), routineDraft(routine, source));
  const { draft, setDraft } = form;
  const change = (patch: Partial<RoutineDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const client = useQueryClient();
  const catalog = useCatalog().data;
  const agents = [
    "",
    ...new Set([...(catalog?.agents ?? []).map((item) => item.name), ...(draft.agent ? [draft.agent] : [])]),
  ];
  const skills = [
    "",
    ...new Set([...(catalog?.skills ?? []).map((item) => item.name), ...(draft.skill ? [draft.skill] : [])]),
  ];
  const save = useAction({
    run: () => call(api.saveRoutine, { body: routineBody(draft, routine === undefined) }),
    success: (result) => `Saved ${result.routine.name}`,
    invalidates: [keys.schedules],
    onSuccess: ({ routine: saved }) => {
      client.setQueryData<SchedulesView>(keys.schedules, (data) => data && { ...data, ...withRoutine(data, saved) });
      form.settle(routine ? routineDraft(saved) : undefined);
    },
    next: ({ routine: saved }) => onSaved(saved.name),
  });
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!save.isPending) save.mutate(undefined);
      }}
    >
      <div className="form-row">
        {routine ? null : (
          <Field label="Name">
            <input
              required
              maxLength={64}
              pattern="[A-Za-z0-9][A-Za-z0-9_\-]*"
              title="Letters, digits, hyphens and underscores, starting with a letter or digit."
              autoComplete="off"
              spellCheck={false}
              value={draft.name}
              onChange={(event) => change({ name: event.target.value })}
            />
          </Field>
        )}
        <Field label="Runs">
          <Select value={draft.start} options={STARTS} labels={START_LABELS} onChange={(start) => change({ start })} />
        </Field>
        {draft.start === "cron" ? (
          <CronField value={draft.cron} timeZone={timeZone} onChange={(cron) => change({ cron })} />
        ) : null}
        {draft.start === "every" ? (
          <Field label="Minutes between runs">
            <input
              required
              type="number"
              min={1}
              step="any"
              max={525_600}
              value={draft.minutes}
              onChange={(event) => change({ minutes: event.target.value })}
            />
          </Field>
        ) : null}
      </div>
      {draft.start === "event" ? <EventFields draft={draft} sources={sources} change={change} /> : null}
      <Field label="Instruction" help="What each run does, and when it should stay silent.">
        <textarea
          required={!draft.skill}
          rows={5}
          maxLength={8000}
          value={draft.instruction}
          onChange={(event) => change({ instruction: event.target.value })}
        />
      </Field>
      <div className="form-row">
        <Field label="Agent">
          <Select
            value={draft.agent}
            options={agents}
            labels={{ "": "The main agent" }}
            onChange={(agent) => change({ agent })}
          />
        </Field>
        <Field label="Skill">
          <Select
            value={draft.skill}
            options={skills}
            labels={{ "": "None" }}
            onChange={(skill) => change({ skill })}
          />
        </Field>
      </div>
      <FormProblem action={save} />
      <div className="actions">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {routine ? "Save changes" : "Create routine"}
        </Button>
        <Unsaved form={form} save={save} />
      </div>
    </form>
  );
}

function History({ name }: { name: string }) {
  const history = useRoutineHistory(name);
  return (
    <Panel title="Recent runs" flush>
      <QueryView query={history} skeleton={<Skeleton lines={4} />}>
        {({ runs }) => (
          <DataTable
            rows={runs}
            rowKey={(row) => row.eventId}
            empty="It has not run yet."
            href={(row) => sessionHref(row.sessionKey)}
            columns={[
              {
                header: "Status",
                render: (row) => (row.outcome ? <Outcome outcome={row.outcome} /> : <Status status={row.status} />),
              },
              { header: "Problem", className: "small wrap", render: (row) => row.error ?? "" },
              { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
            ]}
          />
        )}
      </QueryView>
    </Panel>
  );
}

/** Change when a routine the agent brings runs; saving also turns it on. */
function ManagedForm({
  managed,
  timeZone,
  routine,
}: {
  managed: ManagedRoutine;
  timeZone: string;
  routine: RoutineWithLastRun | undefined;
}) {
  const form = useRecordDraft(routineForm(managed.name), { cron: routine?.cron ?? managed.defaultCron });
  const { cron } = form.draft;
  const client = useQueryClient();
  const save = useAction({
    run: () => call(api.enableRoutine, { params: { name: managed.name }, body: { cron } }),
    success: `${managed.name} runs ${cronWords(cron) ?? cron}`,
    invalidates: [keys.schedules, keys.goals],
    onSuccess: ({ routine: saved }) => {
      client.setQueryData<SchedulesView>(keys.schedules, (data) => data && { ...data, ...withRoutine(data, saved) });
      form.settle({ cron: saved.cron ?? cron });
    },
  });
  if (managed.setBy)
    return (
      <p>
        <span className="mono">{managed.setBy}</span> in the agent's settings says when it runs. Change it there and
        restart the agent.
      </p>
    );
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!save.isPending) save.mutate(undefined);
      }}
    >
      <CronField value={cron} timeZone={timeZone} onChange={(next) => form.setDraft({ cron: next })} />
      <FormProblem action={save} />
      <div className="actions">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {routine?.status === "active" ? "Save changes" : "Turn on routine"}
        </Button>
        <Unsaved form={form} save={save} />
      </div>
    </form>
  );
}

function RoutineDetail({
  name,
  data,
  navigate,
}: {
  name: string;
  data: SchedulesView;
  navigate: ViewProps["navigate"];
}) {
  const confirm = useConfirm();
  const routine = data.routines.find((item) => item.name === name);
  const list = () => navigate({ view: "schedules", param: null });
  const remove = useAction({
    run: () => call(api.deleteRoutine, { params: { name } }),
    success: `Deleted ${name}`,
    invalidates: [keys.schedules],
    onSuccess: () => forgetForm(routineForm(name)),
    next: list,
  });
  const managed = data.managed.find((item) => item.name === name);
  const adding = name === NEW_ROUTINE || name.startsWith(`${NEW_ROUTINE}/`);
  const back = (
    <a className="btn btn-ghost btn-small" href={formatRoute({ view: "schedules", param: null })}>
      <IconBack />
      <span>All routines</span>
    </a>
  );
  if (!routine && !adding && !managed) return <EmptyState action={back}>There is no routine named {name}.</EmptyState>;
  const askRemove = async () => {
    if (
      await confirm({
        title: `Delete ${name}?`,
        body: "It stops running. Its past conversations stay.",
        confirm: "Delete routine",
        tone: "danger",
      })
    )
      remove.mutate(undefined);
  };
  return (
    <div className="grid">
      <div>{back}</div>
      <Panel
        title={managed?.name ?? routine?.name ?? "New routine"}
        actions={
          routine ? (
            <>
              <RoutineActions routine={routine} />
              {managed ? null : (
                <Button size="small" variant="danger" disabled={remove.isPending} onClick={() => void askRemove()}>
                  Delete routine
                </Button>
              )}
            </>
          ) : undefined
        }
      >
        <div className="stack-large">
          {routine?.status === "cancelled" ? (
            <p className="banner banner-warn">Paused. It does not run until you resume it.</p>
          ) : null}
          {managed ? (
            <>
              <p>{managed.description}</p>
              <ManagedForm managed={managed} timeZone={data.timeZone} routine={routine} />
              {routine ? (
                <Disclosure summary="What it is told to do">
                  <p className="prose">{routine.instruction}</p>
                </Disclosure>
              ) : null}
            </>
          ) : (
            <RoutineForm
              key={name}
              routine={routine}
              source={adding ? name.slice(NEW_ROUTINE.length + 1) || undefined : undefined}
              sources={data.eventSources}
              timeZone={data.timeZone}
              onSaved={(saved) => navigate({ view: "schedules", param: saved })}
            />
          )}
        </div>
      </Panel>
      {/* Gone while it is being deleted: a refresh would ask for the history of a routine that no longer exists. */}
      {routine && !remove.isPending && !remove.isSuccess ? <History name={routine.name} /> : null}
    </div>
  );
}

/** Routines the agent brings that were never turned on. */
function Available({ managed }: { managed: readonly ManagedRoutine[] }) {
  if (managed.length === 0) return null;
  return (
    <Panel title="Not turned on" flush>
      <ul className="rows">
        {managed.map((item) => (
          <li key={item.name}>
            <div className="row">
              <h3 className="row-title">
                <a className="row-cover" href={routineHref(item.name)}>
                  {item.name}
                </a>
              </h3>
              <p className="row-note row-note-full">{item.description}</p>
              <span className="chevron" aria-hidden="true" />
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function CancelTimer({ timer }: { timer: TimerRow }) {
  const confirm = useConfirm();
  const cancel = useAction({
    run: () => call(api.cancelTimer, { params: { id: String(timer.id) } }),
    success: "Timer cancelled",
    invalidates: [keys.schedules],
  });
  // The task's own Stop button drops its timer with it.
  if (timer.sessionKey?.startsWith("task:"))
    return (
      <a className="small nowrap" href={formatRoute({ view: "live", param: null })}>
        Open its task
      </a>
    );
  const ask = async () => {
    const ok = await confirm({
      title: "Cancel this timer?",
      body: "The agent is not told, and does not come back to this by itself. This cannot be undone.",
      confirm: "Cancel timer",
      tone: "danger",
    });
    if (ok) cancel.mutate(undefined);
  };
  return (
    <Button size="small" variant="ghost" disabled={cancel.isPending} onClick={() => void ask()}>
      Cancel timer
    </Button>
  );
}

export function Schedules({ route, navigate }: ViewProps) {
  const schedules = useSchedules();
  return (
    <QueryView query={schedules} skeleton={<ScreenSkeleton />}>
      {(data) =>
        route.param !== null ? (
          <RoutineDetail key={route.param} name={route.param} data={data} navigate={navigate} />
        ) : (
          <div className="grid">
            <Panel
              title="Routines"
              flush
              actions={
                <a className="btn btn-small" href={routineHref(NEW_ROUTINE)}>
                  <IconPlus />
                  <span>New routine</span>
                </a>
              }
            >
              <DataTable
                wide
                rows={data.routines}
                rowKey={(row) => row.name}
                empty="No routines yet."
                href={(row) => routineHref(row.name)}
                columns={[
                  { header: "Name", render: (row) => row.name },
                  {
                    header: "Runs",
                    className: "wrap",
                    render: (row) => <span title={row.cron ?? undefined}>{startsWhen(row)}</span>,
                  },
                  {
                    header: "Next",
                    className: "nowrap",
                    render: (row) =>
                      row.status !== "active" ? "paused" : row.trigger ? "on an event" : <Ago at={row.dueAt} />,
                  },
                  {
                    header: "Last run",
                    render: (row) =>
                      row.lastRun ? (
                        <>
                          <Outcome outcome={row.lastRun.outcome} />{" "}
                          <span className="muted">
                            <Ago at={row.lastRun.createdAt} />
                          </span>
                        </>
                      ) : null,
                  },
                  { header: "Actions", bare: true, render: (row) => <RoutineActions routine={row} /> },
                ]}
              />
            </Panel>
            <Available
              managed={data.managed.filter((item) => !data.routines.some((routine) => routine.name === item.name))}
            />
            {data.timers.length ? (
              <Panel title="Timers" flush>
                <DataTable
                  rows={data.timers}
                  rowKey={(row) => row.id}
                  columns={[
                    { header: "What for", className: "wrap", render: (row) => eventSummary(row.payload) },
                    { header: "Due", className: "nowrap", render: (row) => <Ago at={row.dueAt} /> },
                    { header: "Repeats", render: (row) => schedule(row.cron, row.everySeconds) },
                    {
                      header: "Conversation",
                      className: "wrap",
                      render: (row) =>
                        row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.title ?? row.sessionKey}</a> : null,
                    },
                    { header: "Actions", bare: true, render: (row) => <CancelTimer timer={row} /> },
                  ]}
                />
              </Panel>
            ) : null}
          </div>
        )
      }
    </QueryView>
  );
}
