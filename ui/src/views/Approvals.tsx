import { ApprovalCard } from "../components/ApprovalCard.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Disclosure, EmptyState, JsonBlock, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { ago } from "../lib/format.js";
import { useApprovals } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";

export function Approvals() {
  const approvals = useApprovals();
  return (
    <QueryView query={approvals} skeleton={<div className="grid cols-even"><Skeleton lines={6} /><Skeleton lines={6} /></div>}>
      {({ approvals: rows }) => {
        const pending = rows.filter((row) => row.status === "pending");
        const history = rows.filter((row) => row.status !== "pending").slice(0, 60);
        return (
          <div className="grid cols-approvals">
            <Panel title="Waiting" actions={pending.length ? <Badge tone="warn">{pending.length}</Badge> : null}>
              {pending.length ? (
                <div className="stack">{pending.map((row) => <ApprovalCard key={row.id} item={row} />)}</div>
              ) : (
                <EmptyState>Nothing needs your decision. Tool calls the policy marks “ask” wait here.</EmptyState>
              )}
            </Panel>
            <Panel title="History" flush>
              <DataTable
                rows={history}
                rowKey={(row) => row.id}
                empty="No decisions yet."
                columns={[
                  { header: "Tool", className: "mono", render: (row) => row.toolName },
                  { header: "Session", className: "wrap", render: (row) => <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a> },
                  { header: "Status", render: (row) => <StatusBadge status={row.status} /> },
                  { header: "Asked", className: "nowrap muted", render: (row) => ago(row.createdAt) },
                  {
                    header: "Details",
                    render: (row) => (
                      <Disclosure summary="Arguments and result">
                        <p className="meta">Arguments</p>
                        <JsonBlock value={row.arguments} />
                        {row.result ? <><p className="meta">Result</p><JsonBlock value={row.result} /></> : null}
                      </Disclosure>
                    ),
                  },
                ]}
              />
            </Panel>
          </div>
        );
      }}
    </QueryView>
  );
}
