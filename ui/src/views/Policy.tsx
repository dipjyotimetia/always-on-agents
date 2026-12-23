import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, EmptyState, KeyValue, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { RulesPanel } from "../components/RulesPanel.js";
import { usePolicy } from "../lib/queries.js";

export function Policy() {
  const policy = usePolicy();
  return (
    <QueryView query={policy} skeleton={<Skeleton lines={8} />}>
      {(view) => {
        const source = (
          <Panel title="Source">
            <KeyValue
              items={[
                { term: "File", value: view.path, mono: true },
                {
                  term: "Using",
                  value: view.custom
                    ? "your policy.json, merged over the defaults"
                    : "built-in defaults (no policy.json yet)",
                },
              ]}
            />
          </Panel>
        );
        if (view.policy === null) {
          return (
            <div className="grid">
              {source}
              <RulesPanel />
              <Panel title="Could not load policy.json">
                <p className="banner banner-bad">
                  The runtime keeps using the last good copy until the file parses again.
                </p>
                <pre className="code">{view.error}</pre>
              </Panel>
            </div>
          );
        }
        const { rules, defaults, escalateWhenTainted } = view.policy;
        const defaultRows = Object.entries(defaults).map(([tool, decision]) => ({ tool, decision }));
        return (
          <div className="grid">
            {source}
            <RulesPanel />
            <Panel title="Rules in the policy" flush actions={<span className="hint">First match wins</span>}>
              <DataTable
                wide
                rows={rules}
                rowKey={(rule) =>
                  `${rule.tool}|${rule.command ?? ""}|${rule.path ?? ""}|${rule.host ?? ""}|${rule.decision}`
                }
                empty="No rules. Every tool uses its default below."
                columns={[
                  { header: "Tool", className: "mono", render: (rule) => rule.tool },
                  { header: "Command", className: "mono wrap", render: (rule) => rule.command ?? "" },
                  { header: "Path", className: "mono wrap cell-path", render: (rule) => rule.path ?? "" },
                  { header: "Host", className: "mono wrap", render: (rule) => rule.host ?? "" },
                  { header: "Decision", render: (rule) => <StatusBadge status={rule.decision} /> },
                  { header: "Reason", className: "wrap cell-reason", render: (rule) => rule.reason ?? "" },
                ]}
              />
            </Panel>
            <div className="grid cols-even">
              <Panel title="Defaults per tool" flush>
                <DataTable
                  rows={defaultRows}
                  rowKey={(row) => row.tool}
                  empty="No defaults."
                  columns={[
                    { header: "Tool", className: "mono", render: (row) => row.tool },
                    { header: "Decision", render: (row) => <StatusBadge status={row.decision} /> },
                  ]}
                />
              </Panel>
              <Panel title="Ask first after reading untrusted content">
                {escalateWhenTainted.length ? (
                  <p className="chips">
                    {escalateWhenTainted.map((tool) => (
                      <Badge key={tool} tone="warn">
                        {tool}
                      </Badge>
                    ))}
                  </p>
                ) : (
                  <EmptyState>No tools ask because of what a conversation has read.</EmptyState>
                )}
                <p className="hint-block">
                  Once a conversation has read a webhook, email or web page, these tools ask for approval even when a
                  rule allows them.
                </p>
              </Panel>
            </div>
          </div>
        );
      }}
    </QueryView>
  );
}
