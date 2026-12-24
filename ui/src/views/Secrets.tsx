import type { SecretAuditOutcome } from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, KeyValue, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { bool, isRecord, str, strings } from "../lib/guards.js";
import { plural } from "../lib/format.js";
import { useSecrets } from "../lib/queries.js";
import { serverNow } from "../lib/server-time.js";
import { sessionHref } from "../lib/route.js";

/** What a catalog entry lets the agent do with the secret. */
function AllowedUse({ entry }: { entry: Record<string, unknown> }) {
  const http = entry["http"];
  const command = entry["command"];
  const browser = entry["browser"];
  return (
    <span className="chips">
      {isRecord(http) ? (
        <Badge tone="info">{`${strings(http["methods"]).join(",") || "GET"} ${strings(http["urls"]).join(" ")}`}</Badge>
      ) : null}
      {isRecord(command) ? (
        <Badge tone="info">{`${str(command, "env") ?? "env"} for ${str(command, "pattern") ?? "?"}${bool(command, "network") ? " (network)" : ""}`}</Badge>
      ) : null}
      {isRecord(browser) ? <Badge tone="info">{`sign in at ${strings(browser["origins"]).join(" ")}`}</Badge> : null}
      {!isRecord(http) && !isRecord(command) && !isRecord(browser) ? <span className="muted">—</span> : null}
    </span>
  );
}

function outcomeTone(outcome: SecretAuditOutcome) {
  return outcome === "used" ? "ok" : outcome === "requested" ? "warn" : "bad";
}

/** An entry past its date is refused, whatever its row still says. */
const vaultStatus = ({ status, expiresAt }: { status: string; expiresAt: string | null }) =>
  status === "active" && expiresAt !== null && Date.parse(expiresAt) <= serverNow() ? "expired" : status;

export function Secrets() {
  const secrets = useSecrets();
  return (
    <QueryView query={secrets} skeleton={<Skeleton lines={8} />}>
      {(view) => (
        <div className="grid">
          <Panel title="Source">
            <div className="stack">
              <KeyValue
                items={[
                  { term: "Catalog", value: view.path, mono: true },
                  {
                    term: "1Password",
                    value: view.onePassword ? "service account configured" : "not configured (op:// secrets will fail)",
                  },
                  {
                    term: "Local vault",
                    value: `${plural(view.vault.length, "sealed entry", "sealed entries")}. Catalog refs use vault:name`,
                  },
                ]}
              />
              {view.error ? (
                <>
                  <p className="banner banner-bad">Some of the catalog is not in use.</p>
                  <pre className="code">{view.error}</pre>
                </>
              ) : null}
            </div>
          </Panel>
          <Panel
            title="Catalog"
            flush
            actions={<span className="hint">Values are never shown here or to the agent</span>}
          >
            <DataTable
              rows={view.catalog}
              rowKey={(entry) => str(entry, "name") ?? JSON.stringify(entry)}
              empty="No secrets. Add DATA_DIR/secrets.json."
              columns={[
                { header: "Name", className: "mono", render: (entry) => str(entry, "name") ?? "" },
                { header: "Reference", className: "mono wrap", render: (entry) => str(entry, "ref") ?? "" },
                { header: "Allowed use", render: (entry) => <AllowedUse entry={entry} /> },
                {
                  header: "Approval",
                  render: (entry) => {
                    const approval = str(entry, "approval") ?? "";
                    return <StatusBadge status={approval} tone={approval === "ask" ? "ok" : "warn"} />;
                  },
                },
                { header: "Description", className: "wrap", render: (entry) => str(entry, "description") ?? "" },
              ]}
            />
          </Panel>
          <Panel
            title="Local vault"
            flush
            actions={<span className="hint">Sealed with nightporter vault put. Values are never shown</span>}
          >
            <DataTable
              rows={view.vault}
              rowKey={(entry) => entry.name}
              empty="No sealed entries."
              columns={[
                { header: "Name", className: "mono", render: (entry) => entry.name },
                { header: "Kind", render: (entry) => <Badge>{entry.kind}</Badge> },
                { header: "Label", className: "wrap", render: (entry) => entry.label },
                { header: "Version", num: true, render: (entry) => entry.version },
                {
                  header: "Expires",
                  className: "nowrap",
                  render: (entry) => (entry.expiresAt ? <Ago at={entry.expiresAt} /> : "never"),
                },
                {
                  header: "Status",
                  render: (entry) => (
                    <StatusBadge status={vaultStatus(entry)} tone={vaultStatus(entry) === "active" ? "ok" : "warn"} />
                  ),
                },
              ]}
            />
          </Panel>
          <Panel title="Access log" flush>
            <DataTable
              wide
              rows={view.audit}
              rowKey={(row) => row.id}
              empty="No secret has been requested yet."
              columns={[
                { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.at} /> },
                { header: "Secret", className: "mono", render: (row) => row.secret },
                {
                  header: "Outcome",
                  render: (row) => <StatusBadge status={row.outcome} tone={outcomeTone(row.outcome)} />,
                },
                { header: "Target", className: "mono wrap", render: (row) => row.target },
                {
                  header: "Conversation",
                  className: "wrap",
                  render: (row) => <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a>,
                },
                { header: "Detail", className: "small wrap", render: (row) => row.detail ?? "" },
              ]}
            />
          </Panel>
        </div>
      )}
    </QueryView>
  );
}
