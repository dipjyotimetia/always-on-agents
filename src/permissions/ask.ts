import type { Db } from "../core/db.js";
import { enqueueOutbox } from "../outbox/store.js";
import { createDeferredCall } from "./defer.js";

export type AskedCall = {
  inboxId: string;
  sessionKey: string;
  /** The name the call is stored under, which decides how it runs once approved. */
  toolName: string;
  args: Record<string, unknown>;
};

/**
 * Store a call with its exact arguments and ask the operator about it, both in the caller's
 * transaction. Returns the id the operator decides on.
 */
export function askOperator(
  db: Db,
  call: AskedCall,
  message: (id: string) => string,
  meta: Record<string, unknown> = { arguments: call.args },
): string {
  const { id } = createDeferredCall(db, call);
  enqueueOutbox(db, {
    inboxId: call.inboxId,
    channel: "approval",
    body: message(id),
    meta: { deferredId: id, toolName: call.toolName, sessionKey: call.sessionKey, ...meta },
    idempotencyKey: `approval:${id}`,
  });
  return id;
}
