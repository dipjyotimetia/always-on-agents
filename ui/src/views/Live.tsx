import { useState } from "react";
import type { LiveEvent } from "../../../src/http/ui/types.js";
import { Feed } from "../components/FeedItem.js";
import { Button, Panel, Tabs } from "../components/primitives.js";
import { RunList } from "../components/RunCard.js";
import { IconPause, IconPlay } from "../components/icons.js";
import { useLive } from "../lib/live.js";
import { feedSessions, visibleFeed, type FeedFilter } from "../lib/live-reducer.js";

const FILTERS: readonly { value: FeedFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "tools", label: "Tools" },
  { value: "text", label: "Text" },
  { value: "errors", label: "Errors" },
];

export function Live() {
  const { state, clear } = useLive();
  const [filter, setFilter] = useState<FeedFilter>("all");
  const [session, setSession] = useState("");
  // Paused: keep showing the feed as it was, so reading is not interrupted.
  const [frozen, setFrozen] = useState<readonly LiveEvent[] | null>(null);
  const feed = frozen ?? state.feed;
  const events = visibleFeed(feed, { filter, ...(session ? { session } : {}), limit: 300 });
  const newestFrozen = frozen?.[0]?.seq ?? 0;
  const newer = frozen ? state.feed.filter((event) => event.seq > newestFrozen && event.type !== "turn").length : 0;
  const sessions = feedSessions(state.feed);
  return (
    <div className="grid cols-main">
      <Panel
        title="Activity stream"
        flush
        actions={
          <>
            <Tabs<FeedFilter> label="Event kind" options={FILTERS} value={filter} onChange={setFilter} />
            <select aria-label="Filter by session" value={session} onChange={(event) => setSession(event.target.value)}>
              <option value="">All sessions</option>
              {sessions.map((key) => <option key={key} value={key}>{key}</option>)}
            </select>
            <Button
              size="small"
              variant="ghost"
              icon={frozen ? <IconPlay /> : <IconPause />}
              aria-pressed={frozen !== null}
              onClick={() => setFrozen(frozen ? null : state.feed)}
            >
              {frozen ? `Resume${newer > 0 ? ` (${newer} new)` : ""}` : "Pause scroll"}
            </Button>
            <Button size="small" variant="ghost" onClick={() => { setFrozen(null); clear(); }}>Clear</Button>
          </>
        }
      >
        <Feed events={events} feed={feed} empty={filter === "all" && !session ? undefined : "Nothing matches this filter yet."} />
      </Panel>
      <Panel title="Running now">
        <RunList runs={[...state.active.values()]} />
      </Panel>
    </div>
  );
}
