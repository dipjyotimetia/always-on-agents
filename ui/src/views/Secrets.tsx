import { Ago } from "../components/Ago.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Panel, ScreenSkeleton, Status } from "../components/primitives.js";
import { bool, isRecord, str, strings } from "../lib/guards.js";
import { DECISIONS } from "../lib/format.js";
import { useSecrets } from "../lib/queries.js";
import { serverNow } from "../lib/server-time.js";
import { sessionHref } from "../lib/route.js";

/** What a catalog entry lets the agent do with the secret. */
function AllowedUse({ entry }: { entry: Record<string, unknown> }) {
  const http = entry["http"];
  const command = entry["command"];
  const browser = entry["browser"];
  const uses = [
    isRecord(http) ? `${strings(http["methods"]).join(", ") || "GET"} ${strings(http["urls"]).join(" ")}` : "",
    isRecord(command)
      ? `${str(command, "env") ?? "env"} for ${str(command, "pattern") ?? "?"}${bool(command, "network") ? " (network)" : ""}`
      : "",
    isRecord(browser) ? `sign in at ${strings(browser["origins"]).join(" ")}` : "",
  ].filter(Boolean);
  return uses.map((use) => (
    <p key={use} className="wrap">
      {use}
    </p>
  ));
}

/** An entry past its date is refused, whatever its row still says. */
const vaultStatus = ({ status, expiresAt }: { status: string; expiresAt: string | null }) =>
  status === "active" && expiresAt !== null && Date.parse(expiresAt) <= serverNow() ? "expired" : status;

export function Secrets() {
  const secrets = useSecrets();
  return (
    <QueryView query={secrets} skeleton={<ScreenSkeleton />}>
      {(view) => (
        <div className="grid">
          {view.error ? (
            <Panel title="Some secrets are not in use">
              <pre className="code">{view.error}</pre>
            </Panel>
          ) : null}
          <Panel
            title="Secrets the agent may use"
            flush
            help={`They are listed in ${view.path}. Their values are never shown, here or to the agent.`}
          >
            {!view.onePassword && view.catalog.some((entry) => str(entry, "ref")?.startsWith("op://")) ? (
              <p className="banner banner-warn">
                1Password is not set up, so a secret with an op:// reference cannot be used.
              </p>
            ) : null}
            <DataTable
              rows={view.catalog}
              rowKey={(entry) => str(entry, "name") ?? JSON.stringify(entry)}
              empty={`No secrets yet. Add them in ${view.path}.`}
              columns={[
                { header: "Name", className: "mono", render: (entry) => str(entry, "name") ?? "" },
                { header: "Reference", className: "mono wrap", render: (entry) => str(entry, "ref") ?? "" },
                { header: "Allowed use", render: (entry) => <AllowedUse entry={entry} /> },
                {
                  header: "Approval",
                  render: (entry) => {
                    const approval = str(entry, "approval") ?? "";
                    return approval === "ask" ? DECISIONS.ask : <Badge tone="warn">used without asking</Badge>;
                  },
                },
                { header: "Description", className: "wrap", render: (entry) => str(entry, "description") ?? "" },
              ]}
            />
          </Panel>
          {view.vault.length ? (
            <Panel
              title="Kept in the vault"
              flush
              help="Sealed on the agent's machine with nightporter vault put. A reference to one is written vault:name."
            >
              <DataTable
                rows={view.vault}
                rowKey={(entry) => entry.name}
                empty="Nothing in the vault."
                columns={[
                  { header: "Name", className: "mono", render: (entry) => entry.name },
                  { header: "What it is", className: "wrap", render: (entry) => entry.label },
                  {
                    header: "Expires",
                    className: "nowrap",
                    render: (entry) => {
                      const status = vaultStatus(entry);
                      if (status !== "active") return <Badge tone="warn">{status}</Badge>;
                      return entry.expiresAt ? <Ago at={entry.expiresAt} /> : "never";
                    },
                  },
                ]}
              />
            </Panel>
          ) : null}
          {view.audit.length ? (
            <Panel title="Use of secrets" flush>
              <DataTable
                wide
                rows={view.audit}
                rowKey={(row) => row.id}
                columns={[
                  { header: "Secret", className: "mono", render: (row) => row.secret },
                  { header: "Outcome", render: (row) => <Status status={row.outcome} /> },
                  { header: "Target", className: "mono wrap", render: (row) => row.target },
                  {
                    header: "Conversation",
                    className: "wrap",
                    render: (row) => <a href={sessionHref(row.sessionKey)}>{row.title ?? row.sessionKey}</a>,
                  },
                  { header: "Detail", className: "small wrap", render: (row) => row.detail ?? "" },
                  { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.at} /> },
                ]}
              />
            </Panel>
          ) : null}
        </div>
      )}
    </QueryView>
  );
}
