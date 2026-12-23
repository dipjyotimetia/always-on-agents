import { useState } from "react";
import type { DeliveryDecision, EventRow, OutboxRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { useConfirm, type ConfirmOptions } from "../components/ConfirmDialog.js";
import { DataTable } from "../components/DataTable.js";
import { LoadMore, QueryView } from "../components/ErrorState.js";
import { Badge, Button, Disclosure, JsonBlock, Panel, Skeleton, StatusBadge, Tabs } from "../components/primitives.js";
import { SearchBox } from "../components/SearchBox.js";
import { call } from "../lib/api.js";
import { eventSummary } from "../lib/describe-call.js";
import { eventStatus, tone } from "../lib/format.js";
import { keys, useAction, useEvents, useOutbox } from "../lib/queries.js";
import { sessionHref, type ViewProps } from "../lib/route.js";
import { useDebounced } from "../lib/use-debounced.js";

const STATUSES = ["", "pending", "running", "failed", "dead", "done"] as const;
type StatusFilter = (typeof STATUSES)[number];

const STATUS_LABELS: Record<StatusFilter, string> = {
  "": "All",
  pending: "Waiting",
  running: "Running",
  failed: "Trying again",
  dead: "Gave up",
  done: "Done",
};

function RetryButton({ event }: { event: EventRow }) {
  const retry = useAction({
    run: () => call(api.retryEvent, { params: { id: String(event.id) } }),
    success: `Event ${event.id} requeued`,
    invalidates: [["events"]],
  });
  return (
    <Button size="small" disabled={retry.isPending} onClick={() => retry.mutate(undefined)}>
      Retry
    </Button>
  );
}

function Inbox({ status, setStatus, q }: { status: StatusFilter; setStatus(status: StatusFilter): void; q: string }) {
  const events = useEvents(status, q);
  return (
    <Panel
      title="Inbox events"
      flush
      actions={
        <Tabs<StatusFilter>
          label="Status"
          value={status}
          onChange={setStatus}
          options={STATUSES.map((value) => ({ value, label: STATUS_LABELS[value] }))}
        />
      }
    >
      <QueryView query={events} skeleton={<Skeleton lines={8} />}>
        {(data) => (
          <DataTable
            rows={data.events}
            wide
            rowKey={(row) => row.id}
            empty={
              q
                ? `No ${status ? `event in “${STATUS_LABELS[status]}”` : "event"} says “${q}”.`
                : status
                  ? `No events are in “${STATUS_LABELS[status]}”.`
                  : "No events yet. Webhooks, messages, timers and approvals all arrive here."
            }
            columns={[
              { header: "#", num: true, render: (row) => row.id },
              {
                header: "Event",
                className: "cell-payload",
                render: (row) => (
                  <Disclosure summary={eventSummary(row.payload)}>
                    <JsonBlock value={row.payload} />
                  </Disclosure>
                ),
              },
              { header: "Source", render: (row) => <Badge>{row.source}</Badge> },
              {
                header: "Conversation",
                className: "wrap",
                render: (row) => (row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> : "—"),
              },
              {
                header: "Status",
                className: "cell-status",
                render: (row) => (
                  <>
                    <Badge tone={tone(row.status)}>{eventStatus(row.status)}</Badge>
                    {row.lastError && row.status !== "done" ? <p className="cell-error">{row.lastError}</p> : null}
                  </>
                ),
              },
              { header: "Tries", num: true, render: (row) => `${row.attempts}/${row.maxAttempts}` },
              { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
              {
                header: "Actions",
                bare: true,
                render: (row) => (row.status === "dead" ? <RetryButton event={row} /> : null),
              },
            ]}
          />
        )}
      </QueryView>
      <LoadMore query={events} />
    </Panel>
  );
}

const RESOLVED: Record<DeliveryDecision, string> = {
  retry: "Sending again",
  sent: "Marked as delivered",
  missing: "Sending again",
};

function DeliveryActions({ row }: { row: OutboxRow }) {
  const confirm = useConfirm();
  const resolve = useAction({
    run: (decision: DeliveryDecision) =>
      call(api.resolveDelivery, { params: { id: String(row.id) }, body: { decision } }),
    success: (_result, decision) => RESOLVED[decision],
    invalidates: [keys.outbox],
  });
  const ask = async (decision: DeliveryDecision, options: ConfirmOptions) => {
    if (await confirm(options)) resolve.mutate(decision);
  };
  if (row.status === "failed") {
    return (
      <Button size="small" disabled={resolve.isPending} onClick={() => resolve.mutate("retry")}>
        Send again
      </Button>
    );
  }
  if (row.status !== "uncertain") return null;
  return (
    <div className="actions actions-tight">
      <Button size="small" disabled={resolve.isPending} onClick={() => resolve.mutate("sent")}>
        It arrived
      </Button>
      <Button
        size="small"
        variant="warn"
        disabled={resolve.isPending}
        onClick={() =>
          void ask("missing", {
            title: "Send this message again?",
            body: "The connection broke while it was being sent. If it did arrive, the receiver gets it twice, so check first.",
            confirm: "Send again",
            tone: "warn",
          })
        }
      >
        It did not arrive
      </Button>
    </div>
  );
}

const LONG_MESSAGE = 180;

function Message({ text }: { text: string }) {
  if (text.length <= LONG_MESSAGE) return <p className="prose">{text}</p>;
  return (
    <Disclosure summary={`${text.slice(0, LONG_MESSAGE)}…`}>
      <p className="prose">{text}</p>
    </Disclosure>
  );
}

function Outbox({ q }: { q: string }) {
  const outbox = useOutbox(q);
  return (
    <Panel title="Outgoing messages" flush>
      <QueryView query={outbox} skeleton={<Skeleton lines={6} />}>
        {(data) => (
          <>
            {data.receiver ? null : (
              <p className="banner banner-warn">
                Nothing delivers these messages: no chat, email or delivery webhook is set up. They wait here, and go
                out once you add one and restart the agent.
              </p>
            )}
            <DataTable
              rows={data.outbox}
              wide
              rowKey={(row) => row.id}
              empty={
                q ? `No message says “${q}”.` : "Nothing sent yet. Notifications and approved messages are queued here."
              }
              columns={[
                { header: "#", num: true, render: (row) => row.id },
                { header: "Message", className: "cell-message", render: (row) => <Message text={row.body} /> },
                { header: "Channel", render: (row) => <Badge>{row.channel}</Badge> },
                {
                  header: "Status",
                  className: "cell-status",
                  render: (row) => (
                    <>
                      <StatusBadge status={row.status} />
                      {row.error ? <p className="cell-error">{row.error}</p> : null}
                    </>
                  ),
                },
                { header: "Tries", num: true, render: (row) => row.attempts },
                { header: "Queued", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
                {
                  header: "Delivered",
                  className: "nowrap muted",
                  render: (row) => (row.sentAt ? <Ago at={row.sentAt} /> : "—"),
                },
                { header: "Actions", bare: true, render: (row) => <DeliveryActions row={row} /> },
              ]}
            />
          </>
        )}
      </QueryView>
      <LoadMore query={outbox} />
    </Panel>
  );
}

/** #/logs shows the inbox, #/logs/dead one status of it, #/logs/outbox the outgoing messages. */
export function Logs({ route, navigate }: ViewProps) {
  const box = route.param === "outbox" ? "outbox" : "inbox";
  const status = STATUSES.find((value) => value === route.param) ?? "";
  // Kept when switching between the two, to look for the same thing in both.
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  return (
    <div className="grid">
      <div className="view-tabs">
        <Tabs<"inbox" | "outbox">
          label="Direction"
          value={box}
          onChange={(next) => navigate({ view: "logs", param: next === "outbox" ? "outbox" : null })}
          options={[
            { value: "inbox", label: "Inbox" },
            { value: "outbox", label: "Outbox" },
          ]}
        />
        <SearchBox
          label={box === "outbox" ? "Search all messages" : "Search all events"}
          value={search}
          onChange={setSearch}
        />
      </div>
      {box === "outbox" ? (
        <Outbox q={q} />
      ) : (
        <Inbox q={q} status={status} setStatus={(next) => navigate({ view: "logs", param: next || null })} />
      )}
    </div>
  );
}
