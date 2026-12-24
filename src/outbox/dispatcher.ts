import { setTimeout as delay } from "node:timers/promises";
import { abortable } from "../util/abort.js";
import { numberField, parseJson, recordOrEmpty, tryParseJson } from "../util/json.js";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { isStopped } from "../core/stop.js";
import { claimPendingOutbox, finishOutboxAttempt, reclaimStaleSending } from "./store.js";
import { countIncident } from "../ops/telemetry/metrics.js";
import { span } from "../ops/telemetry/spans.js";
import type { Health } from "../ops/health.js";
import { log } from "../ops/log.js";
import { errorMessage } from "../util/errors.js";
import { neverConnected } from "../util/failures.js";

export type Delivery = {
  id: number;
  inboxId: string;
  channel: string;
  body: string;
  meta: Record<string, unknown>;
  idempotencyKey: string;
};

/** Adapters may opt into automatic retry only when the receiver rejected the send. */
export class DeliveryRejected extends Error {}

/** The receiver could not be reached or could not take the message now, so nothing was delivered. Retried for longer than a refusal. */
export class DeliveryUnreachable extends DeliveryRejected {}

/** The receiver answered, but not whether it took the message. */
class DeliveryUnclear extends Error {}

/** Answers that say "try again later", such as from a proxy whose receiver restarts. */
const TRY_LATER = new Set([408, 425, 429, 502, 503, 504]);
const TAKEN_OR_MOVED = new Set([301, 302, 303]);

/** Rethrow an error that proves no connection was made as DeliveryUnreachable. */
export function throwIfUnreachable(error: unknown): void {
  if (neverConnected(error)) throw new DeliveryUnreachable(errorMessage(error).slice(0, 300));
}

const REJECTED_ATTEMPTS = 5;
/** With the backoff in claimPendingOutbox, about three hours. */
const UNREACHABLE_ATTEMPTS = 50;

export type DeliverFn = (message: Delivery, signal: AbortSignal) => Promise<void> | void;

export function createWebhookDelivery(endpoint: string): DeliverFn {
  const url = new URL(endpoint);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error(
      "DELIVERY_WEBHOOK_URL must be an https:// URL, or http:// on this machine, without a password in it",
    );
  }
  return async (message, signal) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": message.idempotencyKey,
      },
      body: JSON.stringify(message),
      redirect: "manual",
      signal,
    }).catch((error: unknown) => {
      throwIfUnreachable(error);
      throw error;
    });
    await response.body?.cancel();
    if (response.ok) return;
    const moved = response.status >= 300 && response.status < 400;
    const reason = `delivery returned HTTP ${response.status}${
      moved ? ", a redirect, which is not followed: set DELIVERY_WEBHOOK_URL to the address it leads to" : ""
    }`;
    // The idempotency key makes a retry safe if the message had passed a proxy after all.
    if (TRY_LATER.has(response.status)) throw new DeliveryUnreachable(reason);
    // Many a form handler takes the message and then answers with one of these, so nobody knows if it arrived.
    throw TAKEN_OR_MOVED.has(response.status) ? new DeliveryUnclear(reason) : new DeliveryRejected(reason);
  };
}

export async function runDispatcher(opts: {
  db: Db;
  config: Config;
  deliver?: DeliverFn | undefined;
  once?: boolean;
  signal?: AbortSignal;
  health?: Health;
}): Promise<number> {
  const { db, config, signal, deliver } = opts;
  if (!deliver) {
    opts.health?.markIdle("dispatcher", "no delivery receiver configured");
    return 0;
  }
  const instance = db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key = 'instance_id'").get();
  if (!instance) throw new Error("missing outbox instance id");
  let sent = 0;
  const canDeliver = () => !signal?.aborted && !isStopped(config);
  do {
    opts.health?.beat("dispatcher");
    if (canDeliver()) {
      reclaimStaleSending(db, Math.max(60_000, config.deliveryTimeoutMs * 2));
      for (let count = 0; count < 20 && canDeliver(); count++) {
        const [row] = claimPendingOutbox(db, 1);
        if (!row) break;
        if (!row.body.trim()) {
          finishOutboxAttempt(db, row, { type: "suppressed", reason: "empty body" });
          continue;
        }
        // Each attempt is its own short trace; the message id and channel tie attempts together.
        const delivered = await span(
          "nightporter.outbox.deliver",
          {
            kind: "client",
            root: true,
            attributes: {
              "nightporter.outbox.id": row.id,
              "nightporter.outbox.channel": row.channel,
              "nightporter.outbox.attempt": row.attempts,
            },
          },
          async (traced) => {
            const timeout = AbortSignal.timeout(config.deliveryTimeoutMs);
            const stop = new AbortController();
            const deliverySignal = AbortSignal.any(signal ? [signal, timeout, stop.signal] : [timeout, stop.signal]);
            const watcher = setInterval(() => {
              if (isStopped(config)) stop.abort(new Error("runtime stopped"));
            }, 100);
            try {
              const meta = recordOrEmpty(parseJson(row.meta));
              // The detailed approval remains in the authenticated operator UI.
              const deliveryMeta = { ...meta };
              if (row.channel === "approval") Reflect.deleteProperty(deliveryMeta, "arguments");
              await abortable(deliverySignal, async () =>
                deliver(
                  {
                    id: row.id,
                    inboxId: row.inbox_id,
                    channel: row.channel,
                    body: row.body,
                    meta: deliveryMeta,
                    idempotencyKey: `nightporter:${instance.value}:${row.id}`,
                  },
                  deliverySignal,
                ),
              );
              traced.set({ "nightporter.outbox.status": "sent" });
              return finishOutboxAttempt(db, row, { type: "sent" });
            } catch (error) {
              if (!(error instanceof DeliveryRejected)) {
                traced.set({ "nightporter.outbox.status": "uncertain" });
                traced.fail("Delivery outcome unknown", "delivery_uncertain");
                countIncident("nightporter.delivery.failures", { channel: row.channel });
                log.warn("delivery.uncertain", {
                  id: row.id,
                  channel: row.channel,
                  error: errorMessage(error).slice(0, 300),
                });
                finishOutboxAttempt(db, row, {
                  type: "uncertain",
                  reason:
                    error instanceof DeliveryUnclear
                      ? `${error.message}. It may have arrived all the same: check the receiver.`
                      : "No definitive acknowledgement. Check the receiver.",
                });
                return false;
              }
              const reason = error.message;
              // Counted apart, so an outage does not use up the attempts a refusal gets.
              const unreachable = error instanceof DeliveryUnreachable;
              const refusals =
                (numberField(recordOrEmpty(tryParseJson(row.meta)), "refusals") ?? 0) + (unreachable ? 0 : 1);
              const retry = unreachable ? row.attempts < UNREACHABLE_ATTEMPTS : refusals < REJECTED_ATTEMPTS;
              traced.set({ "nightporter.outbox.status": retry ? "retry" : "failed" });
              traced.fail(reason, "delivery_failed");
              countIncident("nightporter.delivery.failures", { channel: row.channel });
              log[retry ? "warn" : "error"]("delivery.failed", {
                id: row.id,
                channel: row.channel,
                attempt: row.attempts,
                retry,
                error: reason.slice(0, 300),
              });
              finishOutboxAttempt(db, row, { type: "failed", reason, retry, refusals });
              return false;
            } finally {
              clearInterval(watcher);
              opts.health?.beat("dispatcher");
            }
          },
        );
        if (delivered) sent++;
      }
    }
    if (!opts.once && !signal?.aborted) {
      await delay(config.dispatcherIntervalMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal?.aborted) throw error;
      });
    }
  } while (!opts.once && !signal?.aborted);
  return sent;
}
