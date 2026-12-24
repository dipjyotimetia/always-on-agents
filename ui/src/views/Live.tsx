import { useDeferredValue, useMemo, useState } from "react";
import type { LiveEvent } from "../../../src/http/ui/types.js";
import { Feed } from "../components/FeedItem.js";
import { Button, Panel, Tabs } from "../components/primitives.js";
import { TaskList } from "../components/TaskList.js";
import { RunList } from "../components/RunCard.js";
import { IconPause, IconPlay } from "../components/icons.js";
import { selectActive, selectFeed, useClearFeed, useLiveState } from "../lib/live.js";
import { useStreamStatus } from "../lib/stream-status.js";
import { feedSessions, visibleFeed, type FeedFilter } from "../lib/live-reducer.js";

const FILTERS: readonly { value: FeedFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "tools", label: "Tools" },
  { value: "text", label: "Text" },
  { value: "errors", label: "Errors" },
];

function RunningNow() {
  const active = useLiveState(selectActive);
  const offline = useStreamStatus() === "offline";
  return (
    <Panel title={offline ? "Running when last seen" : "Running now"}>
      <RunList runs={[...active.values()]} />
    </Panel>
  );
}

export function Live() {
  // Deferred: a click or a key press comes before the next batch of events.
  const live = useDeferredValue(useLiveState(selectFeed));
  const clear = useClearFeed();
  const [filter, setFilter] = useState<FeedFilter>("all");
  const [session, setSession] = useState("");
  // Paused: keep showing the feed as it was, so reading is not interrupted.
  const [frozen, setFrozen] = useState<readonly LiveEvent[] | null>(null);
  const feed = frozen ?? live;
  const events = useMemo(
    () => visibleFeed(feed, { filter, ...(session ? { session } : {}), limit: 300 }),
    [feed, filter, session],
  );
  const newestFrozen = frozen?.[0]?.seq ?? 0;
  const newer = frozen ? live.filter((event) => event.seq > newestFrozen && event.type !== "turn").length : 0;
  // The chosen one stays on the list when its events are gone: without it the select would say "All conversations".
  const sessions = [...new Set([...feedSessions(live), ...(session ? [session] : [])])];
  return (
    <div className="grid cols-main">
      <Panel
        title="Activity stream"
        flush
        actions={
          <>
            <Tabs<FeedFilter> label="Event kind" options={FILTERS} value={filter} onChange={setFilter} />
            <select
              aria-label="Filter by conversation"
              value={session}
              onChange={(event) => setSession(event.target.value)}
            >
              <option value="">All conversations</option>
              {sessions.map((key) => (
                <option key={key} value={key}>
                  {key}
                </option>
              ))}
            </select>
            <Button
              size="small"
              variant="ghost"
              icon={frozen ? <IconPlay /> : <IconPause />}
              onClick={() => setFrozen(frozen ? null : live)}
            >
              {frozen ? `Resume${newer > 0 ? ` (${newer} new)` : ""}` : "Pause scroll"}
            </Button>
            <Button
              size="small"
              variant="ghost"
              onClick={() => {
                setFrozen(null);
                clear();
              }}
            >
              Clear
            </Button>
          </>
        }
      >
        <Feed
          events={events}
          feed={feed}
          empty={filter === "all" && !session ? undefined : "Nothing matches this filter yet."}
        />
      </Panel>
      <div className="stack">
        <RunningNow />
        <TaskList />
      </div>
    </div>
  );
}
