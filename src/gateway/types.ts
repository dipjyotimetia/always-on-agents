import type { AttachmentReader } from "../tools/attachments.js";
import type { Delivery, DeliverFn } from "../outbox/dispatcher.js";

/**
 * A chat adapter connects one messaging app to the runtime in both directions:
 * inbound messages become inbox events, and outbox messages (notifications and
 * approval requests) are delivered back to the operator. Add a platform by
 * implementing this interface and registering it in gateway/index.ts.
 */
export interface ChatAdapter {
  readonly name: string;
  /** Receive messages until the signal aborts. */
  start(signal: AbortSignal): Promise<void>;
  /** Deliver one outbox message. Throw to retry. */
  deliver: DeliverFn;
}

/**
 * A connector talks to third parties rather than the operator, such as an email
 * inbox. What it receives is untrusted and becomes tainted inbox events; it sends
 * only approved external messages (send_external), never notifications or approvals.
 */
export interface Connector {
  readonly name: string;
  /** Receive until the signal aborts. */
  start(signal: AbortSignal): Promise<void>;
  /** Whether this connector should deliver this approved external message. */
  accepts(message: Delivery): boolean;
  /** Deliver one approved external message. Throw to retry. */
  deliver: DeliverFn;
  /** Fetch an attachment of a message this connector received. */
  readonly readAttachment?: AttachmentReader;
}

/** The parts of a WebSocket the gateways use, so tests can pass a stand-in. */
export type GatewaySocket = Pick<WebSocket, "send" | "close" | "addEventListener" | "removeEventListener">;

/** Opens a GatewaySocket; the global WebSocket is the default. */
export type GatewaySocketFactory = new (
  url: string,
  options?: { headers?: Record<string, string>; proxy?: string },
) => GatewaySocket;
