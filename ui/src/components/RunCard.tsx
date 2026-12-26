import { memo } from "react";
import type { ActiveRun, SnapshotRunRow } from "../../../src/http/ui/types.js";
import { Ago } from "./Ago.js";
import { useSessionName } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";
import { Outcome } from "./primitives.js";
import { canStop, StopRun } from "./StopRun.js";

const ActiveRow = memo(function Row({ run, name }: { run: ActiveRun; name: string }) {
  return (
    <li>
      <div className="row">
        <h3 className="row-title">
          <a className="row-cover" href={sessionHref(run.sessionKey)}>
            {name}
          </a>
        </h3>
        <p className="row-note">
          {run.current ? (
            <>
              Running <span className="mono">{run.current}</span>
            </>
          ) : (
            "Thinking"
          )}
        </p>
        <p className="row-side">
          <span className="nowrap">
            started <Ago at={run.startedAt} />
          </span>
          {canStop(run.sessionKey) ? <StopRun sessionKey={run.sessionKey} /> : null}
        </p>
        <span className="chevron" aria-hidden="true" />
      </div>
    </li>
  );
});

function EndedRow({ run }: { run: SnapshotRunRow }) {
  const title = run.title ?? run.sessionKey ?? "Without a conversation";
  return (
    <li>
      <div className="row">
        <h3 className="row-title">
          {run.sessionKey ? (
            <a className="row-cover" href={sessionHref(run.sessionKey)}>
              {title}
            </a>
          ) : (
            title
          )}
        </h3>
        <p className="row-side">
          <Outcome outcome={run.outcome} />
          <span className="nowrap">
            <Ago at={run.createdAt} />
          </span>
        </p>
        {run.sessionKey ? <span className="chevron" aria-hidden="true" /> : null}
      </div>
    </li>
  );
}

const NONE: readonly SnapshotRunRow[] = [];

/** Runs, each a link to its conversation: those at work first, then those that ended, newest first. */
export function RunList({ active, ended = NONE }: { active: readonly ActiveRun[]; ended?: readonly SnapshotRunRow[] }) {
  const name = useSessionName();
  return (
    <ul className="rows">
      {active.map((run) => (
        <ActiveRow key={run.id} run={run} name={name(run.sessionKey)} />
      ))}
      {ended.map((run) => (
        <EndedRow key={run.id} run={run} />
      ))}
    </ul>
  );
}
