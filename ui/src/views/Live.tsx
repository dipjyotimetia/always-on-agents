import { useDeferredValue, useMemo, useState } from "react";
import type { LiveEvent } from "../../../src/http/ui/types.js";
import { Feed } from "../components/FeedItem.js";
import { Button, EmptyState, Panel, ScreenSkeleton, Tabs } from "../components/primitives.js";
import { TaskList } from "../components/TaskList.js";
import { RunList } from "../components/RunCard.js";
import { IconPause, IconPlay } from "../components/icons.js";
import { selectActive, selectFeed, useClearFeed, useLiveState } from "../lib/live.js";
import { useSessionName, useTasks } from "../lib/queries.js";
import { useStreamStatus } from "../lib/stream-status.js";
import { feedSessions, visibleFeed, type FeedFilter } from "../lib/live-reducer.js";
import type { ViewProps } from "../lib/route.js";
import { useChoice, useFilter } from "../lib/use-route.js";

const FILTERS = ["all", "tools", "text", "errors"] as const satisfies readonly FeedFilter[];
const FILTER_LABELS: Record<FeedFilter, string> = { all: "All", tools: "Tools", text: "Text", errors: "Errors" };

function RunningNow() {
  const active = useLiveState(selectActive);
  const offline = useStreamStatus() === "offline";
  return (
    <Panel title={offline ? "Running when last seen" : "Running now"} flush>
      {active.size ? <RunList active={[...active.values()]} /> : <EmptyState>Nothing is running.</EmptyState>}
    </Panel>
  );
}

export function Live({ route }: ViewProps) {
  // Deferred: a click or a key press comes before the next batch of events.
  const live = useDeferredValue(useLiveState(selectFeed));
  const connecting = useStreamStatus() === "connecting";
  const clear = useClearFeed();
  const [filter, setFilter] = useChoice(route, "show", FILTERS);
  const [session, setSession] = useFilter(route, "conversation");
  // Paused: keep showing the feed as it was, so reading is not interrupted.
  const [frozen, setFrozen] = useState<readonly LiveEvent[] | null>(null);
  const feed = frozen ?? live;
  const events = useMemo(
    () => visibleFeed(feed, { filter, ...(session ? { session } : {}), limit: 300 }),
    [feed, filter, session],
  );
  // The chosen one stays on the list when its events are gone: without it the select would say "All conversations".
  const tasks = useTasks();
  const name = useSessionName();
  const sessions = [...new Set([...feedSessions(live), ...(session ? [session] : [])])];
  // All of it at once: the tasks would push the activity down when they came later.
  if (tasks.isPending || (connecting && live.length === 0)) return <ScreenSkeleton />;
  return (
    <div className="grid">
      <RunningNow />
      <TaskList />
      <Panel
        title="Activity"
        flush
        actions={
          <>
            <Tabs<FeedFilter>
              label="Kind of event"
              options={FILTERS.map((value) => ({ value, label: FILTER_LABELS[value] }))}
              value={filter}
              onChange={setFilter}
            />
            <select
              aria-label="Filter by conversation"
              value={session}
              onChange={(event) => setSession(event.target.value)}
            >
              <option value="">All conversations</option>
              {sessions.map((key) => (
                <option key={key} value={key}>
                  {name(key)}
                </option>
              ))}
            </select>
            <Button
              size="small"
              variant="ghost"
              icon={frozen ? <IconPlay /> : <IconPause />}
              onClick={() => setFrozen(frozen ? null : live)}
            >
              {frozen ? "Resume updates" : "Pause updates"}
            </Button>
            <Button
              size="small"
              variant="ghost"
              onClick={() => {
                setFrozen(null);
                clear();
              }}
            >
              Clear activity
            </Button>
          </>
        }
      >
        <Feed
          events={events}
          feed={feed}
          empty={filter === "all" && !session ? "No activity yet." : "Nothing matches this filter yet."}
        />
      </Panel>
    </div>
  );
}
