import { Ago } from "../components/Ago.js";
import { AlertsPanel } from "../components/AlertsPanel.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Disclosure, EmptyState, JsonBlock, Panel, ScreenSkeleton } from "../components/primitives.js";
import { WaitingList } from "../components/WaitingList.js";
import { decidedBy, describeCall } from "../lib/describe-call.js";
import { useApprovals, useMcpNames } from "../lib/queries.js";
import { formatRoute, sessionHref } from "../lib/route.js";

/** What became of a call: only an approved one that then failed needs a look. */
function Decision({ status }: { status: string }) {
  if (status === "failed") return <Badge tone="bad">approved, then failed</Badge>;
  return status === "executed" ? "approved" : status;
}

export function Approvals() {
  const approvals = useApprovals();
  const servers = useMcpNames();
  return (
    <QueryView query={approvals} skeleton={<ScreenSkeleton />}>
      {({ approvals: rows }) => {
        const pending = rows.filter((row) => row.status === "pending");
        const history = rows.filter((row) => row.status !== "pending");
        return (
          <div className="grid">
            <Panel title="Waiting for you" flush>
              {pending.length ? (
                <WaitingList approvals={pending} whole />
              ) : (
                <EmptyState>Nothing waits for you.</EmptyState>
              )}
            </Panel>
            {history.length ? (
              <Panel
                title="Decided"
                flush
                actions={
                  <a className="small" href={formatRoute({ view: "audit", param: null })}>
                    Audit log
                  </a>
                }
              >
                <DataTable
                  rows={history}
                  rowKey={(row) => row.id}
                  empty="No decisions yet."
                  opens
                  columns={[
                    {
                      header: "Action",
                      className: "cell-payload",
                      render: (row) => (
                        <Disclosure summary={describeCall(row.toolName, row.arguments, servers).title}>
                          <p className="meta mono wrap">{row.toolName}</p>
                          <JsonBlock value={row.arguments} />
                          {row.reason ? <p className="wrap">You said: {row.reason}</p> : null}
                          {row.result ? (
                            <>
                              <p className="meta">Result</p>
                              <JsonBlock value={row.result} />
                            </>
                          ) : null}
                        </Disclosure>
                      ),
                    },
                    {
                      header: "Conversation",
                      className: "wrap",
                      render: (row) => <a href={sessionHref(row.sessionKey)}>{row.title ?? row.sessionKey}</a>,
                    },
                    { header: "Decision", render: (row) => <Decision status={row.status} /> },
                    { header: "By", className: "wrap", render: (row) => decidedBy(row.resolvedBy) },
                    { header: "Asked", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
                  ]}
                />
              </Panel>
            ) : null}
            <AlertsPanel />
          </div>
        );
      }}
    </QueryView>
  );
}
