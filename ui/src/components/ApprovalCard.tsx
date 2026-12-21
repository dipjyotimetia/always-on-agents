import type { ApprovalRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import { ago } from "../lib/format.js";
import { keys, useAction } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";
import { Badge, Button, Disclosure, JsonBlock, StatusBadge } from "./primitives.js";

/** The approval fields a card needs; the dashboard's snake_case rows are mapped to it. */
export type ApprovalItem = Pick<ApprovalRow, "id" | "sessionKey" | "toolName" | "arguments" | "status" | "createdAt" | "expiresAt"> &
  Partial<Pick<ApprovalRow, "result" | "resolvedAt">>;

/**
 * A pending or decided tool call. Approve and Deny are large on a phone and
 * both disabled while either request runs.
 */
export function ApprovalCard({ item, compact }: { item: ApprovalItem; compact?: boolean }) {
  const pending = item.status === "pending";
  const decide = useAction({
    run: (decision: "approved" | "denied") =>
      call(api.decideApproval, { params: { id: item.id }, body: { decision } }),
    success: (_result, decision) => (decision === "approved" ? `Approved ${item.toolName}` : `Denied ${item.toolName}`),
    invalidates: [keys.approvals, keys.sessions, keys.session(item.sessionKey)],
  });
  return (
    <article className={pending ? "approval approval-pending" : "approval"}>
      <div className="approval-head">
        <span className="tool-name">{item.toolName}</span>
        <StatusBadge status={item.status} />
      </div>
      <p className="approval-meta">
        <a href={sessionHref(item.sessionKey)} className="wrap">{item.sessionKey}</a>
        <span>asked {ago(item.createdAt)}</span>
        {pending ? <Badge tone="warn">expires {ago(item.expiresAt)}</Badge> : null}
        {!pending && item.resolvedAt ? <span>decided {ago(item.resolvedAt)}</span> : null}
      </p>
      {compact ? (
        <Disclosure summary="Arguments"><JsonBlock value={item.arguments} /></Disclosure>
      ) : (
        <JsonBlock value={item.arguments} />
      )}
      {item.result ? <Disclosure summary="Result"><JsonBlock value={item.result} /></Disclosure> : null}
      {pending ? (
        <div className="actions">
          <Button variant="primary" size="large" disabled={decide.isPending || decide.isSuccess} onClick={() => decide.mutate("approved")}>
            Approve
          </Button>
          <Button variant="danger" size="large" disabled={decide.isPending || decide.isSuccess} onClick={() => decide.mutate("denied")}>
            Deny
          </Button>
        </div>
      ) : null}
    </article>
  );
}
