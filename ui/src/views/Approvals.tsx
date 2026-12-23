import { Ago } from "../components/Ago.js";
import { AlertsPanel } from "../components/AlertsPanel.js";
import { ApprovalCard } from "../components/ApprovalCard.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Count, Disclosure, EmptyState, JsonBlock, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { decidedBy, describeCall } from "../lib/describe-call.js";
import { useApprovals, useMcpNames } from "../lib/queries.js";
import { formatRoute, sessionHref } from "../lib/route.js";

export function Approvals() {
  const approvals = useApprovals();
  const servers = useMcpNames();
  return (
    <QueryView
      query={approvals}
      skeleton={
        <div className="grid cols-even">
          <Skeleton lines={6} />
          <Skeleton lines={6} />
        </div>
      }
    >
      {({ approvals: rows }) => {
        const pending = rows.filter((row) => row.status === "pending");
        const history = rows.filter((row) => row.status !== "pending");
        return (
          <div className="grid">
            <Panel plain title="Waiting for you" actions={pending.length ? <Count>{pending.length}</Count> : null}>
              {pending.length ? (
                <div className="cards cards-wide">
                  {pending.map((row) => (
                    <ApprovalCard key={row.id} item={row} />
                  ))}
                </div>
              ) : (
                <EmptyState>Nothing needs your decision. Tool calls the policy marks “ask” wait here.</EmptyState>
              )}
            </Panel>
            <AlertsPanel />
            <Panel
              title="History"
              flush
              actions={
                <a className="small" href={formatRoute({ view: "audit", param: null })}>
                  Older decisions are in the audit log
                </a>
              }
            >
              <DataTable
                rows={history}
                rowKey={(row) => row.id}
                empty="No decisions yet."
                columns={[
                  {
                    header: "Action",
                    className: "cell-payload",
                    render: (row) => (
                      <Disclosure summary={describeCall(row.toolName, row.arguments, servers).title}>
                        <p className="meta">
                          Arguments for <span className="mono">{row.toolName}</span>
                        </p>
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
                    render: (row) => <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a>,
                  },
                  { header: "Status", render: (row) => <StatusBadge status={row.status} /> },
                  { header: "Decided by", className: "wrap", render: (row) => decidedBy(row.resolvedBy) || "—" },
                  { header: "Asked", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
                ]}
              />
            </Panel>
          </div>
        );
      }}
    </QueryView>
  );
}
