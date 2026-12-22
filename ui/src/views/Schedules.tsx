import { useState } from "react";
import type { RoutineWithLastRun, SchedulesResponse } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Field, Select } from "../components/form.js";
import { IconBack, IconPlus } from "../components/icons.js";
import { Badge, Button, EmptyState, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { schedule } from "../lib/format.js";
import { keys, useAction, useCatalog, useRoutineHistory, useSchedules } from "../lib/queries.js";
import { addCondition, CONDITION_OPS, routineBody, routineDraft, START_LABELS, STARTS, startsWhen, type RoutineDraft } from "../lib/routine-form.js";
import { formatRoute, sessionHref, type ViewProps } from "../lib/route.js";

/** Set up by the runtime: they can be paused, but their instruction is not the operator's to edit. */
const MANAGED = new Set(["heartbeat", "dream"]);
/** Not a routine name: those have no spaces. */
const NEW = "new routine";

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
      {routine.trigger ? null : <Button size="small" disabled={busy} onClick={() => run.mutate(undefined)}>Run now</Button>}
      <Button size="small" variant="ghost" disabled={busy} onClick={() => toggle.mutate(undefined)}>{active ? "Pause" : "Resume"}</Button>
    </div>
  );
}

function EventFields({ draft, sources, change }: { draft: RoutineDraft; sources: readonly string[]; change(patch: Partial<RoutineDraft>): void }) {
  return (
    <>
      <div className="form-row">
        <Field label="Event source" hint="email, plugin, or the source your webhook sends.">
          <input required list="event-sources" maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9_.:\-]*" autoComplete="off" spellCheck={false} value={draft.source} onChange={(event) => change({ source: event.target.value })} />
        </Field>
        <datalist id="event-sources">{sources.map((source) => <option key={source} value={source} />)}</datalist>
        <Field label="At most, per hour" hint="More events wait their turn.">
          <input required type="number" min={1} max={60} value={draft.maxPerHour} onChange={(event) => change({ maxPerHour: event.target.value })} />
        </Field>
      </div>
      {draft.where.map((condition, index) => {
        const set = (patch: Partial<typeof condition>) =>
          change({ where: draft.where.map((item) => (item.id === condition.id ? { ...item, ...patch } : item)) });
        return (
          <fieldset key={condition.id} className="condition">
            <legend>{index === 0 ? "Only when" : "and"}</legend>
            <div className="form-row">
              <Field label="Field"><input required maxLength={200} placeholder="subject" autoComplete="off" spellCheck={false} value={condition.field} onChange={(event) => set({ field: event.target.value })} /></Field>
              <Field label="Test"><Select value={condition.op} options={CONDITION_OPS} onChange={(op) => set({ op })} /></Field>
              <Field label="Value"><input required maxLength={200} autoComplete="off" value={condition.value} onChange={(event) => set({ value: event.target.value })} /></Field>
            </div>
            <Button size="small" variant="ghost" onClick={() => change({ where: draft.where.filter((item) => item.id !== condition.id) })}>Remove condition</Button>
          </fieldset>
        );
      })}
      {draft.where.length < 5 ? (
        <div className="actions"><Button size="small" icon={<IconPlus />} onClick={() => change({ where: addCondition(draft.where, draft.source) })}>Add a condition</Button></div>
      ) : null}
      <p className="hint-block">
        An email has from, to, subject and text; a sender can be an address or @example.com. A plugin event has plugin, type and title. The event stays
        untrusted: conditions choose which events start the routine, they do not vouch for them, so risky steps still ask you.
      </p>
    </>
  );
}

function RoutineForm({ routine, sources, onSaved }: { routine: RoutineWithLastRun | undefined; sources: readonly string[]; onSaved(name: string): void }) {
  const [draft, setDraft] = useState(() => routineDraft(routine));
  const change = (patch: Partial<RoutineDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const catalog = useCatalog().data;
  const agents = ["", ...new Set([...(catalog?.agents ?? []).map((item) => item.name), ...(draft.agent ? [draft.agent] : [])])];
  const skills = ["", ...new Set([...(catalog?.skills ?? []).map((item) => item.name), ...(draft.skill ? [draft.skill] : [])])];
  const save = useAction({
    run: () => call(api.saveRoutine, { body: routineBody(draft, routine === undefined) }),
    success: (result) => `Saved ${result.routine.name}`,
    invalidates: [keys.schedules],
    onSuccess: (result) => onSaved(result.routine.name),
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
          <Field label="Name" hint="Letters, digits, hyphens and underscores.">
            <input required maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" autoComplete="off" spellCheck={false} value={draft.name} onChange={(event) => change({ name: event.target.value })} />
          </Field>
        )}
        <Field label="Runs"><Select value={draft.start} options={STARTS} labels={START_LABELS} onChange={(start) => change({ start })} /></Field>
        {draft.start === "cron" ? (
          <Field label="Times" hint="Cron: minute hour day month weekday. 0 9 * * 1-5 is weekdays at 9:00, in the agent's time zone.">
            <input required className="mono" maxLength={200} autoComplete="off" spellCheck={false} value={draft.cron} onChange={(event) => change({ cron: event.target.value })} />
          </Field>
        ) : null}
        {draft.start === "every" ? (
          <Field label="Minutes between runs"><input required type="number" min={1} step="any" max={525_600} value={draft.minutes} onChange={(event) => change({ minutes: event.target.value })} /></Field>
        ) : null}
      </div>
      {draft.start === "event" ? <EventFields draft={draft} sources={sources} change={change} /> : null}
      <Field label="Instruction" hint="What each run does, and when it should stay silent.">
        <textarea required={!draft.skill} rows={5} maxLength={8000} value={draft.instruction} onChange={(event) => change({ instruction: event.target.value })} />
      </Field>
      <div className="form-row">
        <Field label="Agent"><Select value={draft.agent} options={agents} labels={{ "": "The main agent" }} onChange={(agent) => change({ agent })} /></Field>
        <Field label="Skill"><Select value={draft.skill} options={skills} labels={{ "": "None" }} onChange={(skill) => change({ skill })} /></Field>
      </div>
      <div className="actions"><Button type="submit" variant="primary" disabled={save.isPending}>Save</Button></div>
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
            columns={[
              { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
              { header: "Status", render: (row) => <StatusBadge status={row.outcome ?? row.status} /> },
              { header: "Conversation", className: "wrap", render: (row) => <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> },
              { header: "Problem", className: "small wrap", render: (row) => row.error ?? "" },
            ]}
          />
        )}
      </QueryView>
    </Panel>
  );
}

function RoutineDetail({ name, data, navigate }: { name: string; data: SchedulesResponse; navigate: ViewProps["navigate"] }) {
  const confirm = useConfirm();
  const routine = data.routines.find((item) => item.name === name);
  const list = () => navigate({ view: "schedules", param: null });
  const remove = useAction({
    run: () => call(api.deleteRoutine, { params: { name } }),
    success: `Deleted ${name}`,
    invalidates: [keys.schedules],
    onSuccess: list,
  });
  const back = <a className="btn btn-ghost btn-small" href={formatRoute({ view: "schedules", param: null })}><IconBack /><span>All routines</span></a>;
  if (!routine && name !== NEW) return <EmptyState action={back}>There is no routine named {name}.</EmptyState>;
  const managed = routine !== undefined && MANAGED.has(routine.name);
  const askRemove = async () => {
    if (await confirm({ title: `Delete ${name}?`, body: "It stops running. Its past conversations stay.", confirm: "Delete", tone: "danger" })) remove.mutate(undefined);
  };
  return (
    <div className="grid">
      <div>{back}</div>
      <Panel
        title={routine?.name ?? "New routine"}
        actions={routine ? <RoutineActions routine={routine} /> : undefined}
      >
        <div className="stack-large">
          {routine?.status === "cancelled" ? <p className="banner banner-warn">Paused. It does not run until you resume it.</p> : null}
          {managed
            ? <p className="hint-block">{routine.instruction}</p>
            : <RoutineForm key={name} routine={routine} sources={data.eventSources} onSaved={(saved) => navigate({ view: "schedules", param: saved })} />}
          {managed ? <p className="hint-block">This routine is set up by the agent itself, so you can pause it here but not edit it.</p> : null}
          {routine && !managed ? <div className="actions"><Button variant="danger" disabled={remove.isPending} onClick={() => void askRemove()}>Delete routine</Button></div> : null}
        </div>
      </Panel>
      {/* Gone while it is being deleted: a refresh would ask for the history of a routine that no longer exists. */}
      {routine && !remove.isPending && !remove.isSuccess ? <History name={routine.name} /> : null}
    </div>
  );
}

export function Schedules({ route, navigate }: ViewProps) {
  const schedules = useSchedules();
  return (
    <QueryView query={schedules} skeleton={<Skeleton lines={8} />}>
      {(data) => (route.param !== null ? <RoutineDetail key={route.param} name={route.param} data={data} navigate={navigate} /> : (
        <div className="grid">
          <Panel
            title="Routines"
            flush
            actions={<Button size="small" icon={<IconPlus />} onClick={() => navigate({ view: "schedules", param: NEW })}>New routine</Button>}
          >
            <DataTable
              wide
              rows={data.routines}
              rowKey={(row) => row.name}
              empty="No routines yet. Add one here, or ask the agent to propose one."
              columns={[
                { header: "Name", render: (row) => <a href={routineHref(row.name)}>{row.name}</a> },
                { header: "Runs", className: "wrap", render: (row) => (row.trigger ? startsWhen(row) : <span className="mono">{startsWhen(row)}</span>) },
                { header: "Agent", render: (row) => row.agent ?? "—" },
                { header: "Next", className: "nowrap", render: (row) => (row.status !== "active" ? "—" : row.trigger ? "on an event" : <Ago at={row.dueAt} />) },
                {
                  header: "Last run",
                  render: (row) => row.lastRun ? <span className="inline"><StatusBadge status={row.lastRun.outcome} /> <span className="muted small"><Ago at={row.lastRun.createdAt} /></span></span> : "—",
                },
                { header: "Status", render: (row) => <StatusBadge status={row.status === "active" ? "active" : "paused"} /> },
                { header: "Actions", bare: true, render: (row) => <RoutineActions routine={row} /> },
              ]}
            />
          </Panel>
          <Panel title="Timers and follow-ups" flush>
            <DataTable
              rows={data.timers}
              rowKey={(row) => row.id}
              empty="No pending timers. The agent sets them with schedule tools; they appear here until they fire."
              columns={[
                { header: "Kind", render: (row) => <Badge tone="info">{row.kind}</Badge> },
                { header: "Due", className: "nowrap", render: (row) => <Ago at={row.dueAt} /> },
                { header: "Repeats", className: "mono", render: (row) => schedule(row.cron, row.everySeconds) },
                { header: "Session", className: "wrap", render: (row) => (row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> : "—") },
                { header: "Payload", className: "mono small wrap", render: (row) => row.payload },
              ]}
            />
          </Panel>
        </div>
      ))}
    </QueryView>
  );
}
