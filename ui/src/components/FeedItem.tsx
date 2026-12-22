import { memo, useMemo, type ReactNode } from "react";
import type { LiveEvent } from "../../../src/http/ui/types.js";
import { clock, plural, tokens } from "../lib/format.js";
import { bool, num, str, strings } from "../lib/guards.js";
import { isErrorEvent, toolStarts } from "../lib/live-reducer.js";
import { sessionHref } from "../lib/route.js";
import { Badge, Disclosure, EmptyState, JsonBlock, StatusBadge } from "./primitives.js";

function kindOf(event: LiveEvent): { kind: string; label: string } {
  if (isErrorEvent(event)) return { kind: "err", label: "error" };
  switch (event.type) {
    case "run.start":
      return { kind: "start", label: "start" };
    case "run.end":
      return { kind: "end", label: "done" };
    case "tool.start":
    case "tool.end":
      return { kind: "tool", label: "tool" };
    case "text":
      return { kind: "text", label: "text" };
    default:
      return { kind: "meta", label: "info" };
  }
}

function body(event: LiveEvent, start: LiveEvent | undefined, showSession: boolean): ReactNode {
  const { data } = event;
  switch (event.type) {
    case "run.start": {
      const sources = strings(data["sources"]);
      return (
        <p>
          <b>Run started</b>
          {showSession ? (
            <>
              {" "}
              for{" "}
              <a className="mono" href={sessionHref(event.sessionKey)}>
                {event.sessionKey}
              </a>
            </>
          ) : null}
          {sources.length ? <span className="meta"> · {sources.join(", ")}</span> : null}
        </p>
      );
    }
    case "run.end": {
      const detail = str(data, "detail");
      return (
        <>
          <p>
            <b>Run finished</b> <StatusBadge status={str(data, "outcome") ?? "done"} />
            <span className="meta">
              {" "}
              · {plural(num(data, "turns") ?? 0, "turn")} · {tokens(num(data, "tokens"))} tokens
            </span>
          </p>
          {detail && detail !== "{}" ? (
            <Disclosure summary="Details">
              <JsonBlock value={detail} />
            </Disclosure>
          ) : null}
        </>
      );
    }
    case "run.agent":
      return (
        <p>
          Using agent <b>{str(data, "agent") ?? ""}</b>
        </p>
      );
    case "text":
      return <p className="feed-text">{str(data, "text") ?? ""}</p>;
    case "tool.start":
      return (
        <Disclosure
          summary={
            <>
              <span className="mono">{str(data, "name") ?? "tool"}</span> <Badge tone="info">running</Badge>
            </>
          }
        >
          <JsonBlock value={data["arguments"]} />
        </Disclosure>
      );
    case "tool.end": {
      const deferred = bool(data, "deferred") === true;
      const ok = bool(data, "ok") === true;
      return (
        <Disclosure
          summary={
            <>
              <span className="mono">{str(data, "name") ?? "tool"}</span>{" "}
              {deferred ? (
                <Badge tone="warn">needs approval</Badge>
              ) : (
                <Badge tone={ok ? "ok" : "bad"}>{ok ? "ok" : "failed"}</Badge>
              )}
            </>
          }
        >
          {start ? (
            <>
              <p className="meta">Arguments</p>
              <JsonBlock value={start.data["arguments"]} />
            </>
          ) : null}
          <p className="meta">Result</p>
          <JsonBlock value={data["result"]} />
        </Disclosure>
      );
    }
    default:
      return null;
  }
}

/**
 * One line of the live feed. Subagent work is indented by depth and names its
 * agent. Events never change, so a line renders once however fast the feed grows.
 */
const FeedItem = memo(function FeedItem({
  event,
  start,
  showSession = true,
}: {
  event: LiveEvent;
  start: LiveEvent | undefined;
  showSession?: boolean;
}) {
  const { kind, label } = kindOf(event);
  const who =
    event.depth > 0 ? `↳ ${event.agent ?? "subagent"}` : event.agent && event.agent !== "main" ? event.agent : "";
  const depth = Math.min(event.depth, 3);
  return (
    <li className={`feed-item feed-${kind} depth-${depth}`}>
      <time dateTime={event.at}>{clock(event.at)}</time>
      <span className="feed-dot" aria-hidden="true" />
      <span className="sr-only">{label}</span>
      <div className="feed-line">
        {who ? <p className="meta">{who}</p> : null}
        {body(event, start, showSession)}
      </div>
    </li>
  );
});

export function Feed({
  events,
  feed,
  showSession,
  empty,
}: {
  events: readonly LiveEvent[];
  feed: readonly LiveEvent[];
  showSession?: boolean;
  empty?: ReactNode;
}) {
  const startOf = useMemo(() => toolStarts(feed), [feed]);
  if (events.length === 0)
    return <EmptyState>{empty ?? "Live activity appears here while the agent works."}</EmptyState>;
  return (
    <ol className="feed" aria-live="off">
      {events.map((event) => (
        <FeedItem
          key={event.seq}
          event={event}
          start={startOf(event)}
          {...(showSession === undefined ? {} : { showSession })}
        />
      ))}
    </ol>
  );
}
