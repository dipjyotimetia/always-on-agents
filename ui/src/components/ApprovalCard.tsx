import { useRef, useState, type RefObject } from "react";
import { MAX_DENIAL_REASON, type ApprovalRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "./Ago.js";
import { call } from "../lib/api.js";
import { decidedBy, describeCall } from "../lib/describe-call.js";
import { DENIAL_FORM, forgetForm } from "../lib/drafts.js";
import { keys, useAction, useMcpNames } from "../lib/queries.js";
import { useRecordDraft } from "../lib/record-draft.js";
import { browserHref, formatRoute, sessionHref } from "../lib/route.js";
import { Field, focusOnce } from "./form.js";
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
  Partial<Pick<ApprovalRow, "result" | "reason" | "resolvedAt" | "resolvedBy">>;

/** The buttons under a waiting call. Deny stays one press; saying why is a second way to do it. */
function Decide({
  item,
  handover,
  card,
}: {
  item: ApprovalItem;
  handover: boolean;
  card: RefObject<HTMLElement | null>;
}) {
  /** Null until the operator chooses to say why. */
  const form = useRecordDraft<{ reason: string | null }>(`${DENIAL_FORM}${item.id}`, { reason: null });
  const { reason } = form.draft;
  const setReason = (next: string | null) => form.setDraft({ reason: next });
  // Typed before the operator looked something up: the page opens on it, but the keyboard is not taken there.
  const [pressed, setPressed] = useState(false);
  const decide = useAction({
    run: (answer: "approved" | "denied" | "always") =>
      call(api.decideApproval, {
        params: { id: item.id },
        body:
          answer === "always"
            ? { decision: "approved", remember: true }
            : answer === "denied" && reason?.trim()
              ? { decision: "denied", reason: reason.trim() }
              : { decision: answer },
      }),
    success: (_result, answer) =>
      answer === "denied"
        ? `Denied ${item.toolName}`
        : answer === "always"
          ? `Approved ${item.toolName}, and added a rule`
          : `Approved ${item.toolName}`,
    invalidates: [keys.approvals, keys.sessions, keys.session(item.sessionKey), keys.rules],
    onSuccess: () => forgetForm(`${DENIAL_FORM}${item.id}`),
    // This card goes away: a keyboard carries on at the next one, on its title so that Enter decides nothing by accident.
    next: () => {
      const other = card.current?.nextElementSibling ?? card.current?.previousElementSibling;
      (other?.querySelector("h3") ?? document.getElementById("main"))?.focus({ preventScroll: true });
    },
  });
  const busy = decide.isPending || decide.isSuccess;
  return (
    <>
      {reason !== null ? (
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            decide.mutate("denied");
          }}
        >
          <Field label="Why not, or what to do instead" hint="The agent reads this and carries on from it.">
            <textarea
              rows={3}
              maxLength={MAX_DENIAL_REASON}
              value={reason}
              ref={pressed ? focusOnce : undefined}
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
          <div className="actions">
            <Button type="submit" variant="danger" size="large" disabled={busy || !reason.trim()}>
              {handover ? "Skip it and tell the agent" : "Deny and tell the agent"}
            </Button>
            <Button size="large" variant="ghost" disabled={busy} onClick={() => setReason(null)}>
              Back
            </Button>
          </div>
        </form>
      ) : (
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
          <Button
            size="large"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setPressed(true);
              setReason("");
            }}
          >
            {handover ? "Skip and say why" : "Deny and say why"}
          </Button>
        </div>
      )}
      {item.remember ? (
        <p className="hint-block wrap">
          “Always allow” adds a 90-day rule: {item.remember}. It never applies after a conversation has read untrusted
          content. Remove it on the <a href={formatRoute({ view: "policy", param: null })}>Policy</a> page.
        </p>
      ) : null}
    </>
  );
}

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
      {!pending && item.reason ? <p className="wrap">You said: {item.reason}</p> : null}
      {pending ? <Decide item={item} handover={handover} card={card} /> : null}
    </article>
  );
}
