import { useRef } from "react";
import type { ApprovalRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "./Ago.js";
import { call } from "../lib/api.js";
import { decidedBy, describeCall } from "../lib/describe-call.js";
import { keys, useAction, useMcpNames } from "../lib/queries.js";
import { browserHref, formatRoute, sessionHref } from "../lib/route.js";
import { Button, Disclosure, JsonBlock, StatusBadge } from "./primitives.js";

/** The approval fields a card needs; the dashboard's rows are mapped to it. */
export type ApprovalItem = Pick<
  ApprovalRow,
  | "id"
  | "sessionKey"
  | "toolName"
  | "arguments"
  | "status"
  | "createdAt"
  | "expiresAt"
  | "tainted"
  | "note"
  | "remember"
> &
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
  const card = useRef<HTMLElement>(null);
  const decide = useAction({
    run: (answer: "approved" | "denied" | "always") =>
      call(api.decideApproval, {
        params: { id: item.id },
        body: answer === "always" ? { decision: "approved", remember: true } : { decision: answer },
      }),
    success: (_result, answer) =>
      answer === "denied"
        ? `Denied ${item.toolName}`
        : answer === "always"
          ? `Approved ${item.toolName}, and added a rule`
          : `Approved ${item.toolName}`,
    invalidates: [keys.approvals, keys.sessions, keys.session(item.sessionKey), keys.rules],
    // This card goes away: a keyboard carries on at the next one, on its title so that Enter decides nothing by accident.
    next: () => {
      const other = card.current?.nextElementSibling ?? card.current?.previousElementSibling;
      (other?.querySelector("h3") ?? document.getElementById("main"))?.focus({ preventScroll: true });
    },
  });
  const busy = decide.isPending || decide.isSuccess;
  return (
    <article ref={card} className={pending ? "approval approval-pending" : "approval"}>
      <div className="approval-head">
        <h3 className="wrap" tabIndex={-1}>
          {summary.title}
        </h3>
        {pending ? null : <StatusBadge status={item.status} />}
      </div>
      <p className="approval-meta">
        <span className="mono">{item.toolName}</span>
        <a href={sessionHref(item.sessionKey)} className="wrap">
          {item.sessionKey}
        </a>
        <span>
          asked <Ago at={item.createdAt} />
        </span>
        {pending ? (
          <span>
            expires <Ago at={item.expiresAt} />
          </span>
        ) : null}
        {!pending && item.resolvedAt ? (
          <span>
            decided <Ago at={item.resolvedAt} />
            {item.resolvedBy ? ` by ${decidedBy(item.resolvedBy)}` : ""}
          </span>
        ) : null}
      </p>
      {summary.facts.length ? (
        <dl className="facts">
          {summary.facts.map((fact) => (
            <div key={`${fact.term}:${fact.value}`}>
              <dt>{fact.term}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {summary.body?.text ? (
        <pre className={summary.body.code ? "code code-short" : "code code-short code-prose"}>{summary.body.text}</pre>
      ) : null}
      {summary.parts?.map((part) => (
        <div key={part.label} className="stack">
          <p className="meta wrap">{part.label}</p>
          <pre className="code code-short">{part.text}</pre>
        </div>
      ))}
      {pending && item.note ? <p className="banner banner-warn">{item.note}</p> : null}
      {pending && item.tainted && !handover ? (
        <p className="banner banner-warn">
          This conversation has read untrusted content, which may have shaped this request.
        </p>
      ) : null}
      <Disclosure summary="Exact arguments">
        <JsonBlock value={item.arguments} />
      </Disclosure>
      {item.result ? (
        <Disclosure summary="Result">
          <JsonBlock value={item.result} />
        </Disclosure>
      ) : null}
      {pending ? (
        <div className="actions">
          {handover ? (
            <a className="btn btn-primary btn-large" href={browserHref(item.sessionKey)}>
              Open the browser
            </a>
          ) : null}
          <Button
            variant={handover ? "default" : "primary"}
            size="large"
            disabled={busy}
            onClick={() => decide.mutate("approved")}
          >
            {handover ? "I did it" : "Approve"}
          </Button>
          {item.remember ? (
            <Button size="large" disabled={busy} onClick={() => decide.mutate("always")}>
              Always allow
            </Button>
          ) : null}
          <Button variant="danger" size="large" disabled={busy} onClick={() => decide.mutate("denied")}>
            {handover ? "Skip it" : "Deny"}
          </Button>
        </div>
      ) : null}
      {pending && item.remember ? (
        <p className="hint-block wrap">
          “Always allow” adds a 90-day rule: {item.remember}. It never applies after a conversation has read untrusted
          content. Remove it on the <a href={formatRoute({ view: "policy", param: null })}>Policy</a> page.
        </p>
      ) : null}
    </article>
  );
}
