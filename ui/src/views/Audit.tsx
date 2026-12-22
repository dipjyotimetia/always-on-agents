import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type { AuditCheckResponse } from "../../../src/http/ui/types.js";
import { DataTable } from "../components/DataTable.js";
import { LoadMore, QueryView } from "../components/ErrorState.js";
import { Field } from "../components/form.js";
import { Badge, Button, Disclosure, Panel, Skeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { actorName, auditWords } from "../lib/audit.js";
import { ago, plural } from "../lib/format.js";
import { useAction, useAudit } from "../lib/queries.js";

function Check() {
  const [head, setHead] = useState("");
  const [result, setResult] = useState<AuditCheckResponse | null>(null);
  const check = useAction({
    run: () => call(api.verifyAudit, { query: head.trim() ? { head: head.trim() } : {} }),
    success: (found) => (found.ok ? "The log is intact" : "The log does not check out"),
    invalidates: [],
    onSuccess: setResult,
  });
  return (
    <Panel title="Is it intact?">
      <div className="stack-large">
        <p className="hint-block">
          Each entry is sealed with the one before it, so a changed or removed entry shows here. Someone who can write to the
          database could rebuild the whole log; to catch that, keep the latest seal somewhere else and check against it later.
        </p>
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!check.isPending) check.mutate(undefined);
          }}
        >
          <Disclosure summary="Check against a seal I kept">
            <Field label="Seal"><input className="mono" autoComplete="off" spellCheck={false} maxLength={64} value={head} onChange={(event) => setHead(event.target.value)} /></Field>
          </Disclosure>
          <div className="actions"><Button type="submit" disabled={check.isPending}>Check the log</Button></div>
        </form>
        {result ? (
          <div className={result.ok ? "banner" : "banner banner-bad"} role="status">
            {result.ok ? `${plural(result.entries, "entry", "entries")}, all intact.` : `Something is wrong: ${result.problem ?? "unknown problem"}.`}
            {result.ok ? <p className="mono small wrap">Latest seal: {result.head}</p> : null}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

export function Audit() {
  const audit = useAudit();
  return (
    <div className="grid">
      <Check />
      <QueryView query={audit} skeleton={<Skeleton lines={8} />}>
        {({ entries }) => (
          <Panel title="Decisions and changes" flush>
            <DataTable
              wide
              rows={entries}
              rowKey={(row) => row.id}
              empty="Nothing recorded yet. Approvals, rules, routines, sign-ins and every other change you make appear here."
              columns={[
                { header: "When", className: "nowrap muted", render: (row) => <time dateTime={row.at} title={row.at}>{ago(row.at)}</time> },
                { header: "Who", className: "wrap", render: (row) => (row.actor === "agent" ? <Badge tone="info">agent, by your rule</Badge> : actorName(row.actor)) },
                { header: "What", render: (row) => auditWords(row.action) },
                { header: "On", className: "mono small wrap", render: (row) => row.target },
                { header: "Detail", className: "small wrap", render: (row) => row.detail },
              ]}
            />
            <LoadMore query={audit} />
          </Panel>
        )}
      </QueryView>
    </div>
  );
}
