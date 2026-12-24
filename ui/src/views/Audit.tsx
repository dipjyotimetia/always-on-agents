import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import {
  TOOL_CALL_FILTERS,
  type AuditCheckResponse,
  type AuditVerifyResponse,
  type ToolCallShow,
} from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { Copy } from "../components/Copy.js";
import { DataTable } from "../components/DataTable.js";
import { LoadMore, QueryView } from "../components/ErrorState.js";
import { Field } from "../components/form.js";
import { Badge, Button, Disclosure, Panel, Skeleton, Tabs } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { actorName, auditWords, FLAG_WORDS, OUTCOMES, SHOW_LABELS } from "../lib/audit.js";
import { dur, plural } from "../lib/format.js";
import { useAction, useAudit, useToolCalls } from "../lib/queries.js";
import { sessionHref, type ViewProps } from "../lib/route.js";

function Verdict({ name, check }: { name: string; check: AuditCheckResponse }) {
  return (
    <div className={check.ok ? "banner stack" : "banner banner-bad"} role="status">
      <p>
        {name}:{" "}
        {check.ok
          ? `${plural(check.entries, "entry", "entries")}, all intact.`
          : `something is wrong, ${check.problem ?? "unknown problem"}.`}
      </p>
      {check.ok && check.head ? (
        <>
          <p className="small">Latest seal, to keep somewhere else:</p>
          <Copy label={`the latest seal of ${name.toLowerCase()}`} value={check.head} />
        </>
      ) : null}
    </div>
  );
}

function Check() {
  const [head, setHead] = useState("");
  const [result, setResult] = useState<AuditVerifyResponse | null>(null);
  const check = useAction({
    run: () => call(api.verifyAudit, { query: head.trim() ? { head: head.trim() } : {} }),
    success: (found) => (found.ok && found.toolCalls.ok ? "The log is intact" : "The log does not check out"),
    refused: (found) => !(found.ok && found.toolCalls.ok),
    invalidates: [],
    onSuccess: setResult,
  });
  return (
    <Panel title="Is it intact?">
      <div className="stack-large">
        <p className="hint-block">
          Each entry is sealed with the one before it, so a changed or removed entry shows here. Someone who can write
          to the database could rebuild the whole log; to catch that, keep the latest seal somewhere else and check
          against it later.
        </p>
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!check.isPending) check.mutate(undefined);
          }}
        >
          <Disclosure summary="Check against a seal I kept">
            <Field label="Seal">
              <input
                className="mono"
                autoComplete="off"
                spellCheck={false}
                maxLength={200}
                pattern="\s*[0-9a-f]{64}\s*"
                title="A seal has 64 characters: digits and the letters a to f."
                value={head}
                onChange={(event) => setHead(event.target.value)}
              />
            </Field>
          </Disclosure>
          <div className="actions">
            <Button type="submit" disabled={check.isPending}>
              Check the log
            </Button>
          </div>
        </form>
        {result ? (
          <>
            <Verdict name="Decisions and changes" check={result} />
            <Verdict name="Tool calls" check={result.toolCalls} />
          </>
        ) : null}
      </div>
    </Panel>
  );
}

function ToolCalls({ show, setShow }: { show: ToolCallShow; setShow(show: ToolCallShow): void }) {
  const calls = useToolCalls(show);
  return (
    <Panel
      title="Tool calls"
      flush
      actions={
        <Tabs<ToolCallShow>
          label="Show"
          value={show}
          onChange={setShow}
          options={TOOL_CALL_FILTERS.map((value) => ({ value, label: SHOW_LABELS[value] }))}
        />
      }
    >
      <QueryView query={calls} skeleton={<Skeleton lines={8} />}>
        {(data) => (
          <DataTable
            wide
            rows={data.calls}
            rowKey={(row) => row.id}
            empty={
              show === "flagged"
                ? "Nothing suspicious."
                : show === "denied"
                  ? "Nothing was refused."
                  : "No tool calls yet. Everything the agent runs or tries appears here."
            }
            columns={[
              {
                header: "When",
                className: "nowrap muted",
                render: (row) => <Ago at={row.at} title={`${row.at}, took ${dur(row.durationMs / 1000)}`} />,
              },
              {
                header: "Tool",
                className: "wrap",
                render: (row) => (
                  <>
                    <p className="mono small tool-name">{row.tool}</p>
                    {row.agent === "main" ? null : <p className="muted small">by {row.agent}</p>}
                  </>
                ),
              },
              { header: "On", className: "mono small wrap", render: (row) => row.target },
              {
                header: "Result",
                render: (row) => (
                  <>
                    <Badge tone={OUTCOMES[row.outcome].tone}>{OUTCOMES[row.outcome].label}</Badge>
                    {row.reason ? <p className="small muted wrap">{row.reason}</p> : null}
                  </>
                ),
              },
              {
                header: "Stands out",
                className: "wrap",
                render: (row) =>
                  row.flags.length ? (
                    <div className="flags">
                      {row.flags.map((flag) => (
                        <Badge key={flag} tone="bad">
                          {FLAG_WORDS[flag]}
                        </Badge>
                      ))}
                    </div>
                  ) : null,
              },
              {
                header: "Conversation",
                className: "small wrap",
                render: (row) => (
                  <>
                    <a href={sessionHref(row.sessionKey)}>{row.sessionKey}</a>
                    {row.tainted ? <p className="muted">had read untrusted content</p> : null}
                  </>
                ),
              },
            ]}
          />
        )}
      </QueryView>
      <LoadMore query={calls} />
    </Panel>
  );
}

/** #/audit shows decisions, #/audit/calls the tool calls, #/audit/flagged and #/audit/denied some of them. */
export function Audit({ route, navigate }: ViewProps) {
  const calls = route.param === "calls" ? "all" : TOOL_CALL_FILTERS.find((value) => value === route.param);
  return (
    <div className="grid">
      <div className="view-tabs">
        <Tabs<"decisions" | "calls">
          label="Log"
          value={calls ? "calls" : "decisions"}
          onChange={(next) => navigate({ view: "audit", param: next === "calls" ? "calls" : null })}
          options={[
            { value: "decisions", label: "Decisions" },
            { value: "calls", label: "Tool calls" },
          ]}
        />
      </div>
      {calls ? (
        <ToolCalls
          show={calls}
          setShow={(next) => navigate({ view: "audit", param: next === "all" ? "calls" : next })}
        />
      ) : (
        <Decisions />
      )}
      <Check />
    </div>
  );
}

function Decisions() {
  const audit = useAudit();
  return (
    <QueryView query={audit} skeleton={<Skeleton lines={8} />}>
      {({ entries }) => (
        <Panel title="Decisions and changes" flush>
          <DataTable
            wide
            rows={entries}
            rowKey={(row) => row.id}
            empty="Nothing recorded yet. Approvals, rules, routines, sign-ins and every other change you make appear here."
            columns={[
              { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.at} title={row.at} /> },
              {
                header: "Who",
                className: "wrap",
                render: (row) =>
                  row.actor === "agent" ? <Badge tone="info">agent, by your rule</Badge> : actorName(row.actor),
              },
              { header: "What", render: (row) => auditWords(row.action) },
              { header: "On", className: "mono small wrap", render: (row) => row.target },
              { header: "Detail", className: "small wrap", render: (row) => row.detail },
            ]}
          />
          <LoadMore query={audit} />
        </Panel>
      )}
    </QueryView>
  );
}
