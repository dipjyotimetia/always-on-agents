import { log } from "../../ops/log.js";
import { webSocketProxy } from "../../tools/proxy.js";
import { errorMessage } from "../../util/errors.js";
import { asRecord, stringField, tryParseJson } from "../../util/json.js";
import { sleep } from "../../util/sleep.js";
import type { GatewaySocketFactory } from "../types.js";

export type ListenOptions = {
  url: string;
  apiKey: string;
  inboxId: string;
  /** Mail arrived, or may have while there was no connection. */
  onMail: () => void;
  webSocketImpl?: GatewaySocketFactory | undefined;
};

/** One websocket session; resolves when it closes. New mail only triggers a poll. */
async function listen(
  { url, apiKey, inboxId, onMail, webSocketImpl }: ListenOptions,
  signal: AbortSignal,
): Promise<void> {
  const Socket: GatewaySocketFactory = webSocketImpl ?? WebSocket;
  // Bun's WebSocket takes headers, which keeps the key out of the URL.
  const ws = new Socket(`${url.replace(/\/+$/, "")}/v0`, {
    headers: { authorization: `Bearer ${apiKey}` },
    ...webSocketProxy(url),
  });
  await new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      ws.close(1000);
      finish();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "subscribe", inbox_ids: [inboxId], event_types: ["message.received"] }));
      onMail(); // catch up on anything sent while disconnected
    });
    ws.addEventListener("message", (raw: MessageEvent) => {
      const event = asRecord(tryParseJson(String(raw.data)));
      if (!event) return;
      const type = stringField(event, "type");
      if (type === "event" && stringField(event, "event_type") === "message.received") onMail();
      if (type === "error") {
        log.error("agentmail.websocket_error", { detail: String(raw.data).slice(0, 200) });
      }
    });
    ws.addEventListener("close", finish);
    ws.addEventListener("error", () => ws.close());
  });
}

export async function listenForMail(opts: ListenOptions, signal: AbortSignal): Promise<void> {
  let backoff = 1_000;
  while (!signal.aborted) {
    const started = Date.now();
    try {
      await listen(opts, signal);
    } catch (error) {
      log.error("agentmail.websocket_failed", { error: errorMessage(error) });
    }
    if (signal.aborted) break;
    backoff = Date.now() - started > 60_000 ? 1_000 : Math.min(backoff * 2, 300_000);
    await sleep(backoff, signal);
  }
}
