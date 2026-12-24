import { CHANGE_TOPICS, type ChangeTopic, type LiveEvent, type StreamHello } from "../../../src/http/ui/types.js";
import { isRecord } from "./guards.js";
import { authHeaders } from "./auth-headers.js";
import { createBackoff } from "./backoff.js";
import { isLiveEvent, parseHello, type LiveStatus } from "./live-reducer.js";
import { createSseParser } from "./sse.js";
import { routeUrl, streamRoute } from "../../../src/http/ui/contract.js";

/**
 * The live feed: GET /api/stream?since=<seq>&epoch=<epoch> read with fetch, so the auth
 * header applies. The server pings every 15 seconds; 45 seconds of silence
 * drops the connection, and so does a connect that takes over 15. Reconnects back off from 1 to 15 seconds.
 */

export type StreamHandlers = {
  /** The last event seen, and the epoch it was counted in (empty before the first hello). */
  since(): { since: number; epoch: string };
  onHello(hello: StreamHello): void;
  onEvent(event: LiveEvent): void;
  onChanged(topics: ChangeTopic[]): void;
  onStatus(status: LiveStatus): void;
  onUnauthorized(): void;
};

const CONNECT_MS = 15_000;
const WATCHDOG_MS = 45_000;
const MIN_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15_000;

export function openStream(handlers: StreamHandlers): () => void {
  const controller = new AbortController();
  const { signal } = controller;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });

  const backoff = createBackoff(MIN_DELAY_MS, MAX_DELAY_MS);

  const readOnce = async (): Promise<"again" | "stop"> => {
    handlers.onStatus("connecting");
    const attempt = new AbortController();
    const abort = () => attempt.abort();
    signal.addEventListener("abort", abort, { once: true });
    let watchdog = setTimeout(abort, CONNECT_MS);
    try {
      return await read(attempt.signal, () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(abort, WATCHDOG_MS);
      });
    } finally {
      clearTimeout(watchdog);
      signal.removeEventListener("abort", abort);
    }
  };

  const read = async (attempt: AbortSignal, arm: () => void): Promise<"again" | "stop"> => {
    const res = await fetch(routeUrl(streamRoute, { query: handlers.since() }), {
      headers: authHeaders(),
      signal: attempt,
      cache: "no-store",
    });
    if (res.status === 401) {
      handlers.onUnauthorized();
      return "stop";
    }
    if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
    backoff.reset();
    handlers.onStatus("live");
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    const parser = createSseParser();
    arm();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return "again";
      arm();
      for (const message of parser.push(value)) {
        let data: unknown;
        try {
          data = JSON.parse(message.data);
        } catch {
          continue;
        }
        if (message.event === "hello") {
          const hello = parseHello(data);
          if (hello) handlers.onHello(hello);
        } else if (message.event === "live" && isLiveEvent(data)) {
          handlers.onEvent(data);
        } else if (message.event === "changed") {
          const topics = parseChanged(data);
          if (topics.length > 0) handlers.onChanged(topics);
        }
      }
    }
  };

  const loop = async () => {
    while (!signal.aborted) {
      try {
        if ((await readOnce()) === "stop") return;
      } catch {
        if (signal.aborted) return;
      }
      handlers.onStatus("offline");
      await sleep(backoff.next());
    }
  };
  void loop();
  return () => controller.abort();
}

/** The known topics of a "changed" frame; unknown ones are dropped. */
function parseChanged(data: unknown): ChangeTopic[] {
  if (!isRecord(data)) return [];
  const { topics } = data;
  if (!Array.isArray(topics)) return [];
  return CHANGE_TOPICS.filter((topic) => topics.includes(topic));
}
