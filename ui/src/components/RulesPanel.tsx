import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type { Decision, StandingRuleRow } from "../../../src/http/ui/types.js";
import { Ago } from "./Ago.js";
import { call } from "../lib/api.js";
import { actorName } from "../lib/audit.js";
import { ago } from "../lib/format.js";
import { keys, useAction, useRules } from "../lib/queries.js";
import { useConfirm } from "./ConfirmDialog.js";
import { DataTable } from "./DataTable.js";
import { QueryView } from "./ErrorState.js";
import { Field, Select } from "./form.js";
import { FormProblem } from "./FormProblem.js";
import { Badge, Button, Disclosure, Panel, Skeleton } from "./primitives.js";

const DECISIONS = ["ask", "deny", "allow"] as const;
const LABELS: Record<Decision, string> = { ask: "Ask me first", deny: "Never allow", allow: "Always allow" };
const TONES = { ask: "warn", deny: "bad", allow: "ok" } as const;

/** What a rule can be narrowed to depends on the tool. */
const MATCHES = ["any", "command", "path", "host"] as const;
type Match = (typeof MATCHES)[number];
const MATCH_LABELS: Record<Match, string> = {
  any: "Any call of this tool",
  command: "Command",
  path: "File path",
  host: "Web address",
};

function appliesTo(rule: StandingRuleRow): string {
  return (
    [
      rule.command === null ? "" : rule.decision === "allow" ? rule.command : `commands with “${rule.command}”`,
      rule.cwd === null ? "" : `in ${rule.cwd}`,
      rule.path ?? "",
      rule.host ?? "",
    ]
      .filter(Boolean)
      .join(" ") || "any call"
  );
}

function RuleForm({ tools, sandboxed }: { tools: readonly string[]; sandboxed: boolean }) {
  const [decision, setDecision] = useState<Decision>("ask");
  const [tool, setTool] = useState("run_command");
  const [match, setMatch] = useState<Match>("command");
  const [value, setValue] = useState("");
  const [days, setDays] = useState("90");
  const [note, setNote] = useState("");
  const add = useAction({
    run: () =>
      call(api.addRule, {
        body: {
          tool,
          decision,
          note,
          ...(match === "any" ? {} : { [match]: value }),
          ...(decision === "allow" ? { days: Number(days) } : {}),
        },
      }),
    success: "Rule added",
    invalidates: [keys.rules, keys.approvals],
    onSuccess: () => {
      setValue("");
      setNote("");
    },
  });
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!add.isPending) add.mutate(undefined);
      }}
    >
      <div className="form-row">
        <Field label="Decision">
          <Select value={decision} options={DECISIONS} labels={LABELS} onChange={(next) => setDecision(next)} />
        </Field>
        <Field label="Tool" hint={decision === "allow" ? undefined : "A pattern such as mcp__github__* works too."}>
          <input
            required
            list="rule-tools"
            className="mono"
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            value={tool}
            onChange={(event) => setTool(event.target.value)}
          />
        </Field>
        <datalist id="rule-tools">
          {tools.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </div>
      <div className="form-row">
        <Field label="Applies to">
          <Select value={match} options={MATCHES} labels={MATCH_LABELS} onChange={(next) => setMatch(next)} />
        </Field>
        {match === "any" ? null : (
          <Field
            label={
              match === "command"
                ? decision === "allow"
                  ? "Exact command"
                  : "Command contains"
                : match === "path"
                  ? "Path pattern"
                  : "Host pattern"
            }
            hint={
              match === "command" && decision === "allow"
                ? "Only this command, in the workspace folder."
                : match === "path"
                  ? "Such as **/invoices/**"
                  : match === "host"
                    ? "Such as *.example.com"
                    : undefined
            }
          >
            <input
              required
              className="mono"
              maxLength={2000}
              autoComplete="off"
              spellCheck={false}
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </Field>
        )}
      </div>
      {decision === "allow" && tool === "run_command" && !sandboxed ? (
        <p className="banner banner-warn">
          No command sandbox is available here, so every command still asks you, with or without this rule.
        </p>
      ) : null}
      <div className="form-row">
        {decision === "allow" ? (
          <Field label="Days until it ends">
            <input
              required
              type="number"
              min={1}
              max={365}
              value={days}
              onChange={(event) => setDays(event.target.value)}
            />
          </Field>
        ) : null}
        <Field label="Note" hint="Optional. Shown with the rule.">
          <input maxLength={300} value={note} onChange={(event) => setNote(event.target.value)} />
        </Field>
      </div>
      <FormProblem action={add} />
      <div className="actions">
        <Button type="submit" variant="primary" disabled={add.isPending}>
          Add rule
        </Button>
      </div>
    </form>
  );
}

function RemoveRule({ rule }: { rule: StandingRuleRow }) {
  const confirm = useConfirm();
  const remove = useAction({
    run: () => call(api.removeRule, { params: { id: String(rule.id) } }),
    success: "Rule removed",
    invalidates: [keys.rules, keys.approvals],
  });
  const ask = async () => {
    // Removing an allow rule only means being asked again; removing the others lets more through.
    if (
      rule.decision === "allow" ||
      (await confirm({
        title: "Remove this rule?",
        body: `${LABELS[rule.decision]}: ${rule.tool}, ${appliesTo(rule)}. The policy decides again.`,
        confirm: "Remove",
        tone: "danger",
      }))
    )
      remove.mutate(undefined);
  };
  return (
    <div className="actions actions-tight">
      <Button size="small" variant="ghost" disabled={remove.isPending} onClick={() => void ask()}>
        Remove
      </Button>
    </div>
  );
}

/** The operator's own rules on top of the policy: the list, and a form to add one. */
export function RulesPanel() {
  const rules = useRules();
  return (
    <QueryView query={rules} skeleton={<Skeleton lines={4} />}>
      {(view) => (
        <Panel
          title="Your rules"
          flush
          actions={<span className="hint">Never beats ask first, which beats always allow</span>}
        >
          <DataTable
            wide
            rows={view.rules}
            rowKey={(rule) => rule.id}
            empty="No rules of your own. Add one below, or choose Always allow on an approval."
            columns={[
              {
                header: "Decision",
                render: (rule) => <Badge tone={TONES[rule.decision]}>{LABELS[rule.decision]}</Badge>,
              },
              { header: "Tool", className: "mono wrap", render: (rule) => rule.tool },
              { header: "Applies to", className: "mono small wrap", render: appliesTo },
              {
                header: "Ends",
                className: "nowrap",
                render: (rule) =>
                  rule.expiresAt === null ? (
                    "never"
                  ) : Date.parse(rule.expiresAt) <= Date.now() ? (
                    "ended"
                  ) : (
                    <Ago at={rule.expiresAt} />
                  ),
              },
              {
                header: "Used",
                className: "nowrap",
                render: (rule) => (rule.uses === 0 ? "—" : `${rule.uses}×, ${ago(rule.lastUsedAt)}`),
              },
              {
                header: "Added",
                className: "small wrap",
                render: (rule) =>
                  `${ago(rule.createdAt)} by ${actorName(rule.createdBy)}${rule.note ? `: ${rule.note}` : ""}`,
              },
              { header: "Actions", bare: true, render: (rule) => <RemoveRule rule={rule} /> },
            ]}
          />
          <div className="panel-body">
            <Disclosure summary="Add a rule">
              <RuleForm tools={view.tools} sandboxed={view.commandsSandboxed} />
              <p className="hint-block">
                Rules apply at once. “Always allow” only answers what the policy would ask by default; it does nothing
                once a conversation has read untrusted content. “Ask me first” and “Never allow” hold everywhere.
                Matching a command by its text is a guard rail, not a lock: the same thing can often be written another
                way.
              </p>
            </Disclosure>
          </div>
        </Panel>
      )}
    </QueryView>
  );
}
