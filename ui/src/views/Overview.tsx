import { QueryView } from "../components/ErrorState.js";
import { EmptyState, Panel, ScreenSkeleton } from "../components/primitives.js";
import { RunList } from "../components/RunCard.js";
import { WaitingList } from "../components/WaitingList.js";
import type { SnapshotRunRow } from "../../../src/http/ui/types.js";
import { attention } from "../lib/attention.js";
import { selectActive, useLiveState } from "../lib/live.js";
import { useDashboard } from "../lib/queries.js";
import { formatRoute, NEW_SESSION } from "../lib/route.js";
import { useStreamStatus } from "../lib/stream-status.js";

function Runs({ ended }: { ended: readonly SnapshotRunRow[] }) {
  const active = useLiveState(selectActive);
  const offline = useStreamStatus() === "offline";
  const none = active.size === 0 && ended.length === 0;
  return (
    <Panel
      title={offline && active.size ? "Runs, when last seen" : "Runs"}
      flush
      actions={
        none ? null : (
          <a className="small" href={formatRoute({ view: "sessions", param: null })}>
            All conversations
          </a>
        )
      }
    >
      {none ? (
        <EmptyState
          action={
            <a className="btn" href={formatRoute({ view: "sessions", param: NEW_SESSION })}>
              Start a conversation
            </a>
          }
        >
          No runs yet.
        </EmptyState>
      ) : (
        <RunList active={[...active.values()]} ended={ended} />
      )}
    </Panel>
  );
}

export function Overview() {
  const dashboard = useDashboard();
  return (
    <QueryView query={dashboard} skeleton={<ScreenSkeleton />}>
      {(d) => {
        const notices = attention(d);
        const waiting = d.approvals.length + notices.length > 0;
        return (
          <div className="grid">
            <Panel title="Waiting for you" flush>
              {waiting ? (
                <WaitingList approvals={d.approvals} total={d.metrics.deferredPending} notices={notices} />
              ) : (
                <EmptyState>Nothing waits for you.</EmptyState>
              )}
            </Panel>
            <Runs ended={d.runs} />
          </div>
        );
      }}
    </QueryView>
  );
}
