import type { ApprovalRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import { decidedBy, describeCall } from "../lib/describe-call.js";
import { ago } from "../lib/format.js";
import { keys, useAction, useMcpNames } from "../lib/queries.js";
import { browserHref, sessionHref } from "../lib/route.js";
import { Button, Disclosure, JsonBlock, StatusBadge } from "./primitives.js";

/** The approval fields a card needs; the dashboard's rows are mapped to it. */
export type ApprovalItem = Pick<ApprovalRow, "id" | "sessionKey" | "toolName" | "arguments" | "status" | "createdAt" | "expiresAt"> &
  Partial<Pick<ApprovalRow, "result" | "resolvedAt" | "resolvedBy">>;

/**
 * A pending or decided tool call: what it does in words, the part to read
 * before deciding, and the exact stored arguments one click away. Approve and
 * Deny are large on a phone and both disabled while either request runs.
 */
export function ApprovalCard({ item }: { item: ApprovalItem }) {
  const pending = item.status === "pending";
  const handover = /^(sdk:)?browser_handover$/.test(item.toolName);
  const summary = describeCall(item.toolName, item.arguments, useMcpNames());
  const decide = useAction({
    run: (decision: "approved" | "denied") =>
      call(api.decideApproval, { params: { id: item.id }, body: { decision } }),
    success: (_result, decision) => (decision === "approved" ? `Approved ${item.toolName}` : `Denied ${item.toolName}`),
    invalidates: [keys.approvals, keys.sessions, keys.session(item.sessionKey)],
  });
  const busy = decide.isPending || decide.isSuccess;
  return (
    <article className={pending ? "approval approval-pending" : "approval"}>
      <div className="approval-head">
        <h3 className="wrap">{summary.title}</h3>
        {pending ? null : <StatusBadge status={item.status} />}
      </div>
      <p className="approval-meta">
        <span className="mono">{item.toolName}</span>
        <a href={sessionHref(item.sessionKey)} className="wrap">{item.sessionKey}</a>
        <span>asked {ago(item.createdAt)}</span>
        {pending ? <span>expires {ago(item.expiresAt)}</span> : null}
        {!pending && item.resolvedAt ? <span>decided {ago(item.resolvedAt)}{item.resolvedBy ? ` by ${decidedBy(item.resolvedBy)}` : ""}</span> : null}
      </p>
      {summary.facts.length ? (
        <dl className="facts">
          {summary.facts.map((fact) => <div key={fact.term}><dt>{fact.term}</dt><dd>{fact.value}</dd></div>)}
        </dl>
      ) : null}
      {summary.body?.text ? <pre className={summary.body.code ? "code code-short" : "code code-short code-prose"}>{summary.body.text}</pre> : null}
      <Disclosure summary="Exact arguments"><JsonBlock value={item.arguments} /></Disclosure>
      {item.result ? <Disclosure summary="Result"><JsonBlock value={item.result} /></Disclosure> : null}
      {pending ? (
        <div className="actions">
          {handover ? <a className="btn btn-primary btn-large" href={browserHref(item.sessionKey)}>Open the browser</a> : null}
          <Button variant={handover ? "default" : "primary"} size="large" disabled={busy} onClick={() => decide.mutate("approved")}>{handover ? "I did it" : "Approve"}</Button>
          <Button variant="danger" size="large" disabled={busy} onClick={() => decide.mutate("denied")}>{handover ? "Skip it" : "Deny"}</Button>
        </div>
      ) : null}
    </article>
  );
}
