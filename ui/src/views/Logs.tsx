import type { DeliveryDecision, EventRow, OutboxRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { useConfirm, type ConfirmOptions } from "../components/ConfirmDialog.js";
import { DataTable } from "../components/DataTable.js";
import { LoadMore, QueryView } from "../components/ErrorState.js";
import { Button, Disclosure, EventStatus, JsonBlock, Panel, Skeleton, Status, Tabs } from "../components/primitives.js";
import { SearchBox } from "../components/SearchBox.js";
import { call } from "../lib/api.js";
import { eventSummary } from "../lib/describe-call.js";
import { keys, useAction, useEvents, useOutbox } from "../lib/queries.js";
import { sessionHref, type ViewProps } from "../lib/route.js";
import { useSearch } from "../lib/use-route.js";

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
      Retry event
    </Button>
  );
}

function Inbox({ status, setStatus, q }: { status: StatusFilter; setStatus(status: StatusFilter): void; q: string }) {
  const events = useEvents(status, q);
  return (
    <Panel
      label="Events"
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
            paged
            opens
            rowKey={(row) => row.id}
            empty={
              q
                ? `No ${status ? `event in “${STATUS_LABELS[status]}”` : "event"} says “${q}”.`
                : status
                  ? `No events are in “${STATUS_LABELS[status]}”.`
                  : "No events yet."
            }
            columns={[
              {
                header: "Event",
                className: "cell-payload",
                render: (row) => (
                  <Disclosure summary={eventSummary(row.payload)}>
                    <JsonBlock value={row.payload} />
                  </Disclosure>
                ),
              },
              { header: "Source", render: (row) => row.source },
              {
                header: "Conversation",
                className: "wrap",
                render: (row) =>
                  row.sessionKey ? <a href={sessionHref(row.sessionKey)}>{row.title ?? row.sessionKey}</a> : null,
              },
              {
                header: "Status",
                className: "cell-status",
                render: (row) => (
                  <>
                    <EventStatus status={row.status} />
                    {row.lastError && row.status !== "done" ? <p className="cell-error">{row.lastError}</p> : null}
                  </>
                ),
              },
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
        disabled={resolve.isPending}
        onClick={() =>
          void ask("missing", {
            title: "Send this message again?",
            body: "The connection broke while it was being sent. If it did arrive, the receiver gets it twice, so check first.",
            confirm: "Send again",
            tone: "danger",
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
    <Panel label="Messages" flush>
      <QueryView query={outbox} skeleton={<Skeleton lines={8} />}>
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
              paged
              rowKey={(row) => row.id}
              empty={q ? `No message says “${q}”.` : "No messages sent yet."}
              columns={[
                { header: "Message", className: "cell-message", render: (row) => <Message text={row.body} /> },
                { header: "Channel", render: (row) => row.channel },
                {
                  header: "Status",
                  className: "cell-status",
                  render: (row) => (
                    <>
                      <Status status={row.status} />
                      {row.error ? <p className="cell-error">{row.error}</p> : null}
                    </>
                  ),
                },
                {
                  header: "When",
                  className: "nowrap muted",
                  render: (row) => <Ago at={row.sentAt ?? row.createdAt} />,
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
  const { typed, settled: q, search } = useSearch(route);
  return (
    <div className="grid">
      <div className="view-tabs">
        <Tabs<"inbox" | "outbox">
          label="Log"
          value={box}
          onChange={(next) => navigate({ view: "logs", param: next === "outbox" ? "outbox" : null })}
          options={[
            { value: "inbox", label: "Events" },
            { value: "outbox", label: "Messages" },
          ]}
        />
        <SearchBox label={box === "outbox" ? "Search messages" : "Search events"} value={typed} onChange={search} />
      </div>
      {box === "outbox" ? (
        <Outbox q={q} />
      ) : (
        <Inbox q={q} status={status} setStatus={(next) => navigate({ view: "logs", param: next || null })} />
      )}
    </div>
  );
}
