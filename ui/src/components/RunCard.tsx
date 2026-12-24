import { memo } from "react";
import type { ActiveRun } from "../../../src/http/ui/types.js";
import { Ago } from "./Ago.js";
import { plural, tokens } from "../lib/format.js";
import { sessionHref } from "../lib/route.js";
import { EmptyState, Badge } from "./primitives.js";
import { canStop, StopRun } from "./StopRun.js";

const RunCard = memo(function Card({ run }: { run: ActiveRun }) {
  return (
    <article className="run">
      <div className="run-head">
        <a className="run-key wrap" href={sessionHref(run.sessionKey)}>
          {run.sessionKey}
        </a>
        <Badge tone="info">{run.agent || "main"}</Badge>
        {canStop(run.sessionKey) ? <StopRun sessionKey={run.sessionKey} /> : null}
      </div>
      <p className="run-now">
        <span className="pulse-dot" aria-hidden="true" />
        {run.current ? (
          <>
            running <span className="mono">{run.current}</span>
          </>
        ) : (
          "thinking…"
        )}
      </p>
      <p className="run-facts">
        <span>
          started <Ago at={run.startedAt} />
        </span>
        <span>{plural(run.turns, "turn")}</span>
        <span>{tokens(run.tokens)} tokens</span>
        <span>{plural(run.toolCalls, "tool call")}</span>
        {run.sources.length ? <span>{run.sources.join(", ")}</span> : null}
      </p>
    </article>
  );
});

export function RunList({ runs }: { runs: readonly ActiveRun[] }) {
  if (runs.length === 0) {
    return <EmptyState>Nothing is running. New events, routines and messages start runs automatically.</EmptyState>;
  }
  return (
    <div className="runs">
      {runs.map((run) => (
        <RunCard key={run.id} run={run} />
      ))}
    </div>
  );
}
