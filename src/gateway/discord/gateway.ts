import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { log } from "../../ops/log.js";
import { webSocketProxy } from "../../core/proxy.js";
import { errorMessage } from "../../util/errors.js";
import { tryParseJson } from "../../util/json.js";
import type { Link } from "../links.js";
import { DiscordHttpError } from "./client.js";
import type { GatewaySocket, GatewaySocketFactory } from "../types.js";

const DIRECT_MESSAGES = 1 << 12;
// GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT (privileged; enable it in the Developer Portal)
const GUILD_INTENTS = (1 << 9) | DIRECT_MESSAGES | (1 << 15);
/** Close codes after which reconnecting cannot help: bad token, intents or shard settings. */
const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const BAD_TOKEN = "Discord does not accept the bot token. Set DISCORD_BOT_TOKEN again and restart the agent.";
/** Close codes that invalidate the session, so the next connection must identify again. */
const RESET_CLOSE = new Set([4007, 4009]);
/** How long a new gateway connection may take to say hello. */
const HELLO_TIMEOUT_MS = 30_000;
/** Resume attempts without a hello before a new session is tried. */
const MAX_RESUME_MISSES = 3;

const gatewayPacketSchema = z.object({
  op: z.number(),
  // Discord's own example of a heartbeat ACK is only { "op": 11 }.
  d: z.unknown().optional(),
  s: z.number().nullish(),
  t: z.string().nullish(),
});
const helloSchema = z.object({ heartbeat_interval: z.number() });
const readySchema = z.object({ session_id: z.string(), resume_gateway_url: z.string() });

export type GatewayOptions = {
  token: string;
  /** Listen in guild channels too, not only in direct messages. */
  guilds: boolean;
  gatewayUrl: (signal: AbortSignal) => Promise<string>;
  onDispatch: (type: string, data: unknown) => Promise<void>;
  /** Told when the connection is there and when it is gone. */
  link: Pick<Link, "up" | "down">;
  webSocketImpl?: GatewaySocketFactory | undefined;
  /** The first wait before connecting again; it doubles up to a minute. */
  retryMs?: number | undefined;
};

/** What one connection leaves for the next, so that it can resume. */
type GatewayState = {
  seq?: number | null;
  sessionId?: string | undefined;
  resumeUrl?: string | undefined;
  delayMs?: number | undefined;
  /** Connections in a row that ended before a hello. */
  misses?: number;
};

/** Stay connected to the Discord gateway until the signal aborts or Discord refuses for good. */
export async function runGateway(opts: GatewayOptions, signal: AbortSignal): Promise<void> {
  const state: GatewayState = {};
  const shortest = opts.retryMs ?? 1_000;
  let backoff = shortest;
  while (!signal.aborted) {
    const started = Date.now();
    try {
      const code = await connect(opts, signal, state);
      if (code !== undefined && FATAL_CLOSE.has(code)) {
        log.error("discord.gateway_fatal", {
          code,
          hint:
            code === 4004
              ? "check DISCORD_BOT_TOKEN"
              : "check the bot's intents (Message Content) in the Developer Portal",
        });
        opts.link.down(refusal(code), true);
        return;
      }
      if (code !== undefined && RESET_CLOSE.has(code)) {
        state.sessionId = undefined;
        state.resumeUrl = undefined;
      }
      if (signal.aborted) break;
      opts.link.down(code === undefined ? "The connection was lost." : `The connection was closed (code ${code}).`);
    } catch (error) {
      if (signal.aborted) break;
      log.error("discord.gateway_failed", { error: errorMessage(error) });
      // Tried again all the same: it costs little, and Discord has been wrong about this before.
      const badToken = error instanceof DiscordHttpError && error.status === 401;
      opts.link.down(badToken ? BAD_TOKEN : errorMessage(error), badToken);
    }
    if (signal.aborted) break;
    backoff = Date.now() - started > 60_000 ? shortest : Math.min(backoff * 2, 60_000);
    const wait = Math.max(backoff, state.delayMs ?? 0);
    state.delayMs = undefined;
    await delay(wait, undefined, { signal }).catch(() => undefined);
  }
}

function refusal(code: number): string {
  if (code === 4004) return BAD_TOKEN;
  return code === 4014
    ? "Discord does not let the bot read messages. Turn on its Message Content intent in the Developer Portal and restart the agent."
    : `Discord refuses the connection (code ${code}).`;
}

function forgetSession(state: GatewayState): void {
  state.sessionId = undefined;
  state.resumeUrl = undefined;
}

/** One gateway connection; resolves with its close code when it closes. Resumes when it can. */
async function connect(opts: GatewayOptions, signal: AbortSignal, state: GatewayState): Promise<number | undefined> {
  let url = state.sessionId && (state.misses ?? 0) < MAX_RESUME_MISSES ? state.resumeUrl : undefined;
  if (!url) {
    // Fails while the network is down, which keeps the session: resuming it later replays what was missed.
    url = await opts.gatewayUrl(signal);
    forgetSession(state);
  }
  state.misses = (state.misses ?? 0) + 1;
  const Socket: GatewaySocketFactory = opts.webSocketImpl ?? WebSocket;
  const ws = new Socket(`${url}/?v=10&encoding=json`, webSocketProxy(url));
  return await new Promise<number | undefined>((resolve) => {
    let closeCode: number | undefined;
    // 4000 keeps the session resumable; a normal 1000 close would end it.
    const close = (code = 4000) => {
      heart.stop();
      clearTimeout(helloTimeout);
      try {
        ws.close(code);
      } catch {
        // already closed
      }
      resolve(closeCode);
    };
    const heart = new Heartbeat(ws, state, close);
    const helloTimeout = setTimeout(close, HELLO_TIMEOUT_MS);
    const onAbort = () => close(1000);
    signal.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("close", (event: CloseEvent) => {
      closeCode = event.code;
      signal.removeEventListener("abort", onAbort);
      close();
    });
    ws.addEventListener("error", () => close());
    ws.addEventListener("message", (raw: MessageEvent) => {
      const parsed = gatewayPacketSchema.safeParse(tryParseJson(String(raw.data)));
      if (!parsed.success) return;
      const packet = parsed.data;
      if (packet.s !== null && packet.s !== undefined) state.seq = packet.s;
      switch (packet.op) {
        case 0:
          onDispatch(opts, state, packet.t ?? "", packet.d);
          break;
        case 1:
          heart.send();
          break;
        case 7: // reconnect requested
          close();
          break;
        case 9: // invalid session
          if (packet.d !== true) {
            forgetSession(state);
            // Discord asks clients to wait 1-5 seconds before identifying again.
            state.delayMs = 1_000 + Math.floor(Math.random() * 4_000);
          }
          close();
          break;
        case 10: {
          const hello = helloSchema.safeParse(packet.d);
          if (!hello.success) {
            close();
            break;
          }
          clearTimeout(helloTimeout);
          state.misses = 0;
          heart.start(hello.data.heartbeat_interval);
          ws.send(JSON.stringify(identify(opts, state)));
          break;
        }
        case 11:
          heart.acknowledged();
          break;
        default:
          break;
      }
    });
  });
}

/** Tells Discord that this connection is alive, and closes it when Discord stops answering. */
class Heartbeat {
  private readonly ws: GatewaySocket;
  private readonly state: GatewayState;
  private readonly close: () => void;
  private first: ReturnType<typeof setTimeout> | undefined;
  private repeat: ReturnType<typeof setInterval> | undefined;
  private acked = true;

  constructor(ws: GatewaySocket, state: GatewayState, close: () => void) {
    this.ws = ws;
    this.state = state;
    this.close = close;
  }

  start(interval: number): void {
    // Discord asks for the first heartbeat after a random fraction of the interval.
    this.first = setTimeout(
      () => {
        this.beat();
        this.repeat = setInterval(() => this.beat(), interval);
      },
      Math.floor(interval * Math.random()),
    );
  }

  send(): void {
    this.ws.send(JSON.stringify({ op: 1, d: this.state.seq ?? null }));
  }

  acknowledged(): void {
    this.acked = true;
  }

  stop(): void {
    clearTimeout(this.first);
    clearInterval(this.repeat);
  }

  private beat(): void {
    if (!this.acked) return this.close(); // zombie connection: reconnect
    this.acked = false;
    this.send();
  }
}

/** The answer to a hello: resume the last session, or start a new one. */
function identify({ token, guilds }: GatewayOptions, state: GatewayState): unknown {
  if (state.sessionId && state.resumeUrl) {
    return { op: 6, d: { token, session_id: state.sessionId, seq: state.seq } };
  }
  return {
    op: 2,
    d: {
      token,
      intents: guilds ? GUILD_INTENTS : DIRECT_MESSAGES,
      properties: { os: "linux", browser: "nightporter", device: "nightporter" },
    },
  };
}

function onDispatch(opts: GatewayOptions, state: GatewayState, type: string, data: unknown): void {
  if (type === "READY") {
    const ready = readySchema.safeParse(data);
    if (ready.success) {
      state.sessionId = ready.data.session_id;
      state.resumeUrl = ready.data.resume_gateway_url;
    }
  }
  if (type === "READY" || type === "RESUMED") opts.link.up();
  void opts.onDispatch(type, data).catch((error: unknown) => {
    log.error("discord.dispatch_failed", { event: type, error: errorMessage(error) });
  });
}
