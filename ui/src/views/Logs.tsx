import { useState } from "react";
import type { EventRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { DataTable } from "../components/DataTable.js";
import { LoadMore, QueryView } from "../components/ErrorState.js";
import { Badge, Button, Disclosure, JsonBlock, Panel, Skeleton, StatusBadge, Tabs } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { ago } from "../lib/format.js";
import { useAction, useEvents, useOutbox } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";

const STATUSES = ["", "pending", "running", "failed", "dead", "done"] as const;
type StatusFilter = (typeof STATUSES)[number];

function RetryButton({ event }: { event: EventRow }) {
  const retry = useAction({
    run: () => call(api.retryEvent, { params: { id: String(event.id) } }),
    success: `Event ${event.id} requeued`,
    invalidates: [["events"]],
  });
  return <Button size="small" disabled={retry.isPending} onClick={() => retry.mutate(undefined)}>Retry</Button>;
}

export function Logs() {
  const [status, setStatus] = useState<StatusFilter>("");
  const events = useEvents(status);
  const outbox = useOutbox();
  return (
    <div className="grid">
      <Panel
        title="Inbox events"
        flush
        actions={<Tabs<StatusFilter> label="Status" value={status} onChange={setStatus} options={STATUSES.map((value) => ({ value, label: value || "all" }))} />}
      >
        <QueryView query={events} skeleton={<Skeleton lines={8} />}>
          {(data) => (
            <DataTable
              rows={data.events}
              rowKey={(row) => row.id}
              empty={status ? `No ${status} events.` : "No events yet. Webhooks, messages, timers and approvals all arrive here."}
              columns={[
                { header: "#", num: true, render: (row) => row.id },
                { header: "Source", render: (row) => <Badge tone="info">{row.source}</Badge> },
                { header: "Session", className: "wrap", render: (row) => (row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> : "—") },
                { header: "Status", render: (row) => <StatusBadge status={row.status} /> },
                { header: "Tries", num: true, render: (row) => `${row.attempts}/${row.maxAttempts}` },
                {
                  header: "Payload",
                  className: "cell-payload",
                  render: (row) => (
                    <Disclosure summary={<span className="mono small">{row.payload.slice(0, 60)}</span>}>
                      <JsonBlock value={row.payload} />
                      {row.lastError ? <><p className="meta">Last error</p><pre className="code">{row.lastError}</pre></> : null}
                    </Disclosure>
                  ),
                },
                { header: "When", className: "nowrap muted", render: (row) => ago(row.createdAt) },
                { header: "Actions", bare: true, render: (row) => (row.status === "dead" ? <RetryButton event={row} /> : null) },
              ]}
            />
          )}
        </QueryView>
        <LoadMore query={events} />
      </Panel>
      <Panel title="Outbox" flush>
        <QueryView query={outbox} skeleton={<Skeleton lines={6} />}>
          {(data) => (
            <DataTable
              rows={data.outbox}
              rowKey={(row) => row.id}
              empty="Nothing sent yet. Notifications and approved messages are queued here."
              columns={[
                { header: "#", num: true, render: (row) => row.id },
                { header: "Channel", render: (row) => <Badge tone="info">{row.channel}</Badge> },
                { header: "Status", render: (row) => <StatusBadge status={row.status} /> },
                { header: "Message", className: "wrap cell-message", render: (row) => row.body },
                { header: "When", className: "nowrap muted", render: (row) => ago(row.createdAt) },
              ]}
            />
          )}
        </QueryView>
        <LoadMore query={outbox} />
      </Panel>
    </div>
  );
}
