import { useRef, useState, type RefObject } from "react";
import { MAX_DENIAL_REASON, type ApprovalRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import type { CallSummary } from "../lib/describe-call.js";
import { DENIAL_FORM, forgetForm } from "../lib/drafts.js";
import { keys, useAction } from "../lib/queries.js";
import { useRecordDraft } from "../lib/record-draft.js";
import { browserHref, sessionHref } from "../lib/route.js";
import { Field, focusOnce } from "./form.js";
import { HelpTip } from "./HelpTip.js";
import { Button, Disclosure, JsonBlock } from "./primitives.js";

/** The parts of a waiting call that are shown before it is decided. */
export type ApprovalItem = Pick<
  ApprovalRow,
  "id" | "sessionKey" | "title" | "toolName" | "arguments" | "expiresAt" | "tainted" | "note" | "remember"
>;

/** The buttons under a waiting call. Deny stays one press; saying why is a second way to do it. */
function Decide({
  item,
  handover,
  card,
}: {
  item: ApprovalItem;
  handover: boolean;
  card: RefObject<HTMLDivElement | null>;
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
    // This row goes away: a keyboard carries on at the next one, where Enter opens it and decides nothing.
    next: () => {
      const row = card.current?.closest("li");
      const other = row?.nextElementSibling ?? row?.previousElementSibling;
      (other?.querySelector<HTMLElement>(".row-cover") ?? document.getElementById("main"))?.focus({
        preventScroll: true,
      });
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
          <Field label="Tell the agent why, or what to do instead">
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
              Cancel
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
        <div className="note-help">
          <p className="meta wrap">“Always allow” adds a 90-day rule: {item.remember}.</p>
          <HelpTip about="Always allow">
            The rule never applies after a conversation has read untrusted content. You can remove it under Policy.
          </HelpTip>
        </div>
      ) : null}
    </>
  );
}

/**
 * A call that waits: the part to read before deciding, what may have shaped it, and the exact stored arguments one
 * click away. The row above it says what it does. Approve and Deny are large on a phone and both disabled while either
 * request runs.
 */
export function ApprovalDetails({ item, summary }: { item: ApprovalItem; summary: CallSummary }) {
  const handover = /^(sdk:)?browser_handover$/.test(item.toolName);
  const card = useRef<HTMLDivElement>(null);
  return (
    <div ref={card} className="approval">
      <dl className="facts">
        {summary.facts.map((fact) => (
          <div key={`${fact.term}:${fact.value}`}>
            <dt>{fact.term}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
        <div>
          <dt>Conversation</dt>
          <dd>
            <a href={sessionHref(item.sessionKey)}>{item.title ?? item.sessionKey}</a>
          </dd>
        </div>
      </dl>
      {summary.body?.text ? (
        <pre className={summary.body.code ? "code code-short" : "code code-short code-prose"}>{summary.body.text}</pre>
      ) : null}
      {summary.parts?.map((part) => (
        <div key={part.label} className="stack">
          <p className="meta wrap">{part.label}</p>
          <pre className="code code-short">{part.text}</pre>
        </div>
      ))}
      {item.note ? <p className="banner banner-warn">{item.note}</p> : null}
      {item.tainted && !handover ? (
        <p className="banner banner-warn">
          This conversation has read untrusted content, which may have shaped this request.
        </p>
      ) : null}
      <Disclosure summary="Exact arguments">
        <p className="meta mono wrap">{item.toolName}</p>
        <JsonBlock value={item.arguments} />
      </Disclosure>
      <Decide item={item} handover={handover} card={card} />
    </div>
  );
}
