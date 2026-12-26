import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type { Decision, StandingRuleRow } from "../../../src/http/ui/types.js";
import { Ago } from "./Ago.js";
import { call } from "../lib/api.js";
import { readForm } from "../lib/drafts.js";
import { ago, DECISIONS } from "../lib/format.js";
import { serverNow } from "../lib/server-time.js";
import { keys, useAction, useRules } from "../lib/queries.js";
import { useRecordDraft } from "../lib/record-draft.js";
import { useConfirm } from "./ConfirmDialog.js";
import { DataTable } from "./DataTable.js";
import { QueryView } from "./ErrorState.js";
import { Field, Select, Unsaved } from "./form.js";
import { FormProblem } from "./FormProblem.js";
import { Button, Disclosure, Panel, Skeleton } from "./primitives.js";

const ORDER = ["ask", "deny", "allow"] as const satisfies readonly Decision[];

/** What a rule can be narrowed to depends on the tool. */
const MATCHES = ["any", "command", "path", "host"] as const;
type Match = (typeof MATCHES)[number];
const MATCH_LABELS: Record<Match, string> = {
  any: "Any call of this tool",
  command: "Command",
  path: "File path",
  host: "Web address",
};

type RuleDraft = { decision: Decision; tool: string; match: Match; value: string; days: string; note: string };
const BLANK: RuleDraft = { decision: "ask", tool: "run_command", match: "command", value: "", days: "90", note: "" };
/** What a rule that is not added yet is kept under. */
const RULE_FORM = "new rule";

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
  // The next rule often is about the same tool, so the form starts with the choices of the last one.
  const [start, setStart] = useState(BLANK);
  const form = useRecordDraft<RuleDraft>(RULE_FORM, start);
  const { decision, tool, match, value, days, note } = form.draft;
  const change = (patch: Partial<RuleDraft>) => form.setDraft((current) => ({ ...current, ...patch }));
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
      const next = { ...form.draft, value: "", note: "" };
      setStart(next);
      form.settle(next);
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
          <Select value={decision} options={ORDER} labels={DECISIONS} onChange={(next) => change({ decision: next })} />
        </Field>
        <Field label="Tool" help={decision === "allow" ? undefined : "A pattern such as mcp__github__* works too."}>
          <input
            required
            list="rule-tools"
            className="mono"
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            value={tool}
            onChange={(event) => change({ tool: event.target.value })}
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
          <Select value={match} options={MATCHES} labels={MATCH_LABELS} onChange={(next) => change({ match: next })} />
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
            help={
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
              onChange={(event) => change({ value: event.target.value })}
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
              onChange={(event) => change({ days: event.target.value })}
            />
          </Field>
        ) : null}
        <Field label="Note (optional)">
          <input maxLength={300} value={note} onChange={(event) => change({ note: event.target.value })} />
        </Field>
      </div>
      <FormProblem action={add} />
      <div className="actions">
        <Button type="submit" variant="primary" disabled={add.isPending}>
          Add rule
        </Button>
        <Unsaved form={form} save={add} />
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
        body: `${DECISIONS[rule.decision]}: ${rule.tool}, ${appliesTo(rule)}. The policy decides again.`,
        confirm: "Remove rule",
        tone: "danger",
      }))
    )
      remove.mutate(undefined);
  };
  return (
    <div className="actions actions-tight">
      <Button size="small" variant="ghost" disabled={remove.isPending} onClick={() => void ask()}>
        Remove rule
      </Button>
    </div>
  );
}

/** The operator's own rules on top of the policy: the list, and a form to add one. */
export function RulesPanel() {
  const rules = useRules();
  // Open on a rule that was typed before the operator looked something up.
  const [typed] = useState(() => readForm(RULE_FORM) !== undefined);
  return (
    <QueryView query={rules} skeleton={<Skeleton lines={4} />}>
      {(view) => (
        <Panel
          title="Your rules"
          flush
          help="“Never allow” beats “Ask me first”, which beats “Always allow”. “Always allow” only answers what the policy would ask by default, and does nothing once a conversation has read untrusted content. The others hold everywhere. Matching a command by its text is a guard rail, not a lock: the same thing can often be written another way."
        >
          <DataTable
            wide
            rows={view.rules}
            rowKey={(rule) => rule.id}
            empty="No rules yet."
            columns={[
              {
                header: "Decision",
                render: (rule) => DECISIONS[rule.decision],
              },
              { header: "Tool", className: "mono wrap", render: (rule) => rule.tool },
              { header: "Applies to", className: "mono small wrap", render: appliesTo },
              {
                header: "Ends",
                className: "nowrap",
                render: (rule) =>
                  rule.expiresAt === null ? (
                    "never"
                  ) : Date.parse(rule.expiresAt) <= serverNow() ? (
                    "ended"
                  ) : (
                    <Ago at={rule.expiresAt} />
                  ),
              },
              {
                header: "Last used",
                className: "nowrap",
                render: (rule) => (rule.uses === 0 ? "never" : ago(rule.lastUsedAt)),
              },
              { header: "Note", className: "wrap", render: (rule) => rule.note },
              { header: "Actions", bare: true, render: (rule) => <RemoveRule rule={rule} /> },
            ]}
          />
          <div className="panel-body">
            <Disclosure summary="Add a rule" open={typed}>
              <RuleForm tools={view.tools} sandboxed={view.commandsSandboxed} />
            </Disclosure>
          </div>
        </Panel>
      )}
    </QueryView>
  );
}
