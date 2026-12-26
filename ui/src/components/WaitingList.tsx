import { useId, useState } from "react";
import { Ago } from "./Ago.js";
import { ApprovalDetails, type ApprovalItem } from "./ApprovalCard.js";
import { Badge, Button, EmptyState } from "./primitives.js";
import type { Notice } from "../lib/attention.js";
import { describeCall } from "../lib/describe-call.js";
import { useMcpNames } from "../lib/queries.js";
import { formatRoute } from "../lib/route.js";

/** Rows before "Show all", so that a bad day does not push the rest of the page out of sight. */
const FIRST_APPROVALS = 3;
const FIRST_NOTICES = 4;

const NONE: readonly Notice[] = [];

/** One waiting call: a line to pick it by, and everything there is to judge once it is open. */
function ApprovalRow({ item, open, onToggle }: { item: ApprovalItem; open: boolean; onToggle(): void }) {
  const summary = describeCall(item.toolName, item.arguments, useMcpNames());
  const body = useId();
  const first = (summary.body?.text ?? summary.facts[0]?.value ?? "").trim().split("\n", 1)[0];
  return (
    <li data-open={open}>
      <div className="row">
        <h3 className="row-title">
          <button type="button" className="row-cover" aria-expanded={open} aria-controls={body} onClick={onToggle}>
            {summary.title}
          </button>
        </h3>
        {open || !first ? null : <p className={summary.body?.code ? "row-note mono" : "row-note"}>{first}</p>}
        <p className="row-side">
          {item.tainted && !open ? <Badge tone="warn">read untrusted content</Badge> : null}
          <span className="nowrap">
            expires <Ago at={item.expiresAt} />
          </span>
        </p>
        <span className="chevron" aria-hidden="true" />
      </div>
      <div id={body} className="row-body" hidden={!open}>
        {open ? <ApprovalDetails item={item} summary={summary} /> : null}
      </div>
    </li>
  );
}

function NoticeRow({ item }: { item: Notice }) {
  return (
    <li>
      <div className={item.tone === "bad" ? "row row-bad" : "row"}>
        <h3 className="row-title">
          <a className="row-cover" href={item.href}>
            {item.title}
          </a>
        </h3>
        <p className="row-note row-note-full">{item.detail}</p>
        <span className="chevron" aria-hidden="true" />
      </div>
    </li>
  );
}

/**
 * What waits for the operator: calls to approve, then everything else that needs a look. One call is open at a time,
 * so there is one Approve on the page. The first opens by itself, but none does after a decision: a second press in the
 * same place must not approve the next.
 */
export function WaitingList({
  approvals,
  total = approvals.length,
  notices = NONE,
  whole,
}: {
  approvals: readonly ApprovalItem[];
  /** How many calls wait; `approvals` may hold only the newest. */
  total?: number;
  notices?: readonly Notice[];
  /** The page is about these: every one is listed. */
  whole?: boolean;
}) {
  const [open, setOpen] = useState<string | null>(() => approvals[0]?.id ?? null);
  const [all, setAll] = useState(whole === true);
  // New calls come first: one that is being read stays, however many arrive.
  const reading = approvals.findIndex((item) => item.id === open);
  const calls = all ? approvals : approvals.slice(0, Math.max(FIRST_APPROVALS, reading + 1));
  const others = all ? notices : notices.slice(0, FIRST_NOTICES);
  // Said here and not by the page: the list has to stay, or it would forget that a decision was made.
  if (approvals.length + notices.length === 0) return <EmptyState>Nothing waits for you.</EmptyState>;
  return (
    <>
      <ul className="rows">
        {calls.map((item) => (
          <ApprovalRow
            key={item.id}
            item={item}
            open={item.id === open}
            onToggle={() => setOpen(item.id === open ? null : item.id)}
          />
        ))}
        {others.map((item) => (
          <NoticeRow key={item.id} item={item} />
        ))}
      </ul>
      {calls.length + others.length < approvals.length + notices.length ? (
        <div className="actions actions-center">
          <Button variant="ghost" size="small" onClick={() => setAll(true)}>
            Show all {approvals.length + notices.length}
          </Button>
        </div>
      ) : total > approvals.length ? (
        <div className="actions actions-center">
          <a className="btn btn-ghost btn-small" href={formatRoute({ view: "approvals", param: null })}>
            Show all {total} approvals
          </a>
        </div>
      ) : null}
    </>
  );
}
