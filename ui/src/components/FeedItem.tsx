import { memo, useMemo, type ReactNode } from "react";
import type { LiveEvent } from "../../../src/http/ui/types.js";
import { clock } from "../lib/format.js";
import { bool, str, strings } from "../lib/guards.js";
import { toolStarts } from "../lib/live-reducer.js";
import { useSessionName } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";
import { Badge, Disclosure, EmptyState, JsonBlock, Outcome } from "./primitives.js";

function body(event: LiveEvent, start: LiveEvent | undefined, conversation: string): ReactNode {
  const { data } = event;
  switch (event.type) {
    case "run.start": {
      const sources = strings(data["sources"]);
      return (
        <p>
          <b>Run started</b> in{" "}
          <a className="wrap" href={sessionHref(event.sessionKey)}>
            {conversation}
          </a>
          {sources.length ? <span className="meta"> by {sources.join(", ")}</span> : null}
        </p>
      );
    }
    case "run.end": {
      const detail = str(data, "detail");
      return (
        <>
          <p>
            <b>Run ended</b>{" "}
            <span className="meta">
              <Outcome outcome={str(data, "outcome") ?? "done"} />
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
              <span className="mono">{str(data, "name") ?? "tool"}</span> <span className="meta">running</span>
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
              {deferred ? <Badge tone="warn">needs approval</Badge> : ok ? null : <Badge tone="bad">failed</Badge>}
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
 * One line of the live feed. Subagent work is indented and names its agent. Events never change, so a line renders once however fast the feed grows.
 */
const FeedItem = memo(function Item({
  event,
  start,
  conversation,
}: {
  event: LiveEvent;
  start: LiveEvent | undefined;
  conversation: string;
}) {
  const who =
    event.depth > 0 ? `↳ ${event.agent ?? "subagent"}` : event.agent && event.agent !== "main" ? event.agent : "";
  return (
    <li className={event.depth > 0 ? "feed-item feed-sub" : "feed-item"}>
      <time dateTime={event.at}>{clock(event.at)}</time>
      <div className="feed-line">
        {who ? <p className="meta">{who}</p> : null}
        {body(event, start, conversation)}
      </div>
    </li>
  );
});

export function Feed({
  events,
  feed,
  empty,
}: {
  events: readonly LiveEvent[];
  feed: readonly LiveEvent[];
  empty: ReactNode;
}) {
  const name = useSessionName();
  const startOf = useMemo(() => toolStarts(feed), [feed]);
  if (events.length === 0) return <EmptyState>{empty}</EmptyState>;
  return (
    <ol className="feed" aria-live="off">
      {events.map((event) => (
        <FeedItem key={event.seq} event={event} start={startOf(event)} conversation={name(event.sessionKey)} />
      ))}
    </ol>
  );
}
