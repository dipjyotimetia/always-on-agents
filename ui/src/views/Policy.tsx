import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Panel, ScreenSkeleton } from "../components/primitives.js";
import { RulesPanel } from "../components/RulesPanel.js";
import { DECISIONS } from "../lib/format.js";
import { usePolicy } from "../lib/queries.js";

export function Policy() {
  const policy = usePolicy();
  return (
    <QueryView query={policy} skeleton={<ScreenSkeleton />}>
      {(view) => {
        if (view.policy === null)
          return (
            <div className="grid">
              <Panel title="policy.json has a mistake">
                <div className="stack">
                  <p>The agent keeps to the rules from before until {view.path} can be read again.</p>
                  <pre className="code">{view.error}</pre>
                </div>
              </Panel>
              <RulesPanel />
            </div>
          );
        const { rules, defaults, escalateWhenTainted } = view.policy;
        const defaultRows = Object.entries(defaults).map(([tool, decision]) => ({ tool, decision }));
        return (
          <div className="grid">
            <RulesPanel />
            {rules.length ? (
              <Panel
                title="Rules in the policy"
                flush
                help={`The first match wins. ${
                  view.custom
                    ? `They come from ${view.path}, together with the built-in ones.`
                    : `They are built in. To add your own to the policy, write ${view.path}.`
                }`}
              >
                <DataTable
                  wide
                  rows={rules}
                  // Their order is what they mean, and the file may hold the same rule twice.
                  rowKey={(rule) => rules.indexOf(rule)}
                  columns={[
                    { header: "Tool", className: "mono", render: (rule) => rule.tool },
                    { header: "Command", className: "mono wrap", render: (rule) => rule.command ?? "" },
                    { header: "Path", className: "mono wrap cell-path", render: (rule) => rule.path ?? "" },
                    { header: "Host", className: "mono wrap", render: (rule) => rule.host ?? "" },
                    { header: "Decision", className: "nowrap", render: (rule) => DECISIONS[rule.decision] },
                    { header: "Reason", className: "wrap cell-reason", render: (rule) => rule.reason ?? "" },
                  ]}
                />
              </Panel>
            ) : null}
            <Panel title="When no rule matches" flush>
              <DataTable
                rows={defaultRows}
                rowKey={(row) => row.tool}
                columns={[
                  { header: "Tool", className: "mono", render: (row) => row.tool },
                  { header: "Decision", render: (row) => DECISIONS[row.decision] },
                ]}
              />
            </Panel>
            {escalateWhenTainted.length ? (
              <Panel
                title="Asks first after reading untrusted content"
                help="Once a conversation has read a webhook, an email or a web page, these tools ask even when a rule allows them."
              >
                <p className="mono wrap">{escalateWhenTainted.join(", ")}</p>
              </Panel>
            ) : null}
          </div>
        );
      }}
    </QueryView>
  );
}
