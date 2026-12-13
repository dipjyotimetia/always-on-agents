import type { DeliverFn } from "../outbox/dispatcher.js";

/**
 * A chat adapter connects one messaging app to the runtime in both directions:
 * inbound messages become inbox events, and outbox messages (notifications and
 * approval requests) are delivered back to the operator. Add a platform by
 * implementing this interface and registering it in gateway/index.ts.
 */
export type ChatAdapter = {
  name: string;
  /** Receive messages until the signal aborts. */
  start(signal: AbortSignal): Promise<void>;
  /** Deliver one outbox message. Throw to retry. */
  deliver: DeliverFn;
};
