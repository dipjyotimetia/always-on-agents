import { idAt } from "../../src/gateway/discord/message.js";
import type { GatewaySocketFactory } from "../../src/gateway/types.js";
import { recordOrEmpty, stringField } from "../../src/util/json.js";

type Message = {
  id: string;
  channel_id: string;
  type: number;
  content: string;
  timestamp: string;
  author: { id: string; username: string; bot?: boolean };
  attachments?: { filename: string }[];
};
type Written = { by?: string; ageMs?: number; file?: string; bot?: boolean; guild?: string; type?: number };

/** The parts of Discord the adapter uses, in memory: channels with a history, the REST API and the gateway. */
export class FakeDiscord {
  readonly history = new Map<string, Message[]>();
  readonly posted: { channel: string; content: string }[] = [];
  /** Each posted message as it looks now, by its id. */
  readonly shown = new Map<string, { channel: string; content: string; components: unknown[] }>();
  /** Presses that Discord still takes an answer for: it forgets them after three seconds. */
  private readonly presses = new Map<string, string>();
  /** How often the client must send a heartbeat. */
  heartbeatMs = 60_000;
  /** Nonces of posted messages: Discord posts a message with a known one no second time. */
  private readonly nonces = new Set<string>();
  /** Posts a message and then answers with a failure, this many times. */
  losesAnswers = 0;
  /** Method and path of each REST request. */
  readonly requests: string[] = [];
  /** Answers a REST request instead of this class, when it returns something. */
  answer: (method: string, path: string) => Response | undefined = () => undefined;
  /** Whether an interrupted session can be resumed. */
  resumable = false;
  /** Ends a new connection with this close code instead of a hello. */
  refuseWith: number | undefined;
  private socket: FakeSocket | undefined;
  private lost: unknown[] = [];
  private count = 0;

  get connected(): boolean {
    return this.socket !== undefined;
  }

  /** Someone writes a message. It arrives live when there is a connection. */
  write(channel: string, content: string, { by = "111", ageMs = 0, file, bot, guild, type = 0 }: Written = {}): string {
    const at = Date.now() - ageMs;
    const message: Message = {
      id: String(BigInt(idAt(at)) + BigInt(++this.count)),
      channel_id: channel,
      type,
      content,
      timestamp: new Date(at).toISOString(),
      author: { id: by, username: `user-${by}`, ...(bot ? { bot } : {}) },
      ...(file ? { attachments: [{ filename: file }] } : {}),
    };
    const list = [...(this.history.get(channel) ?? []), message];
    this.history.set(
      channel,
      list.sort((a, b) => Number(BigInt(a.id) - BigInt(b.id))),
    );
    const packet = {
      op: 0,
      t: "MESSAGE_CREATE",
      s: this.count,
      d: { ...message, ...(guild ? { guild_id: guild } : {}) },
    };
    if (this.socket) this.socket.say(packet);
    else this.lost.push(packet);
    return message.id;
  }

  /** Someone presses the first button of the newest card that has this label. Discord drops the press when nobody is there. */
  press(label: string, by = "111"): void {
    const card = [...this.shown].reverse().find(([, { components }]) => JSON.stringify(components).includes(label));
    if (!card) throw new Error(`no button ${label}`);
    const [id, { channel, content, components }] = card;
    const button = components
      .flatMap((row) => {
        const { components: buttons } = recordOrEmpty(row);
        return Array.isArray(buttons) ? buttons.map(recordOrEmpty) : [];
      })
      .find((item) => stringField(item, "label") === label);
    const token = `press-${++this.count}`;
    const packet = {
      op: 0,
      t: "INTERACTION_CREATE",
      s: this.count,
      d: {
        id: String(this.count),
        token,
        type: 3,
        channel_id: channel,
        user: { id: by, username: `user-${by}` },
        data: { custom_id: stringField(button ?? {}, "custom_id") },
        message: { id, content, components },
      },
    };
    if (this.socket) {
      this.presses.set(token, id);
      this.socket.say(packet);
    } else this.lost.push(packet);
  }

  /** Discord drops the connection. */
  hangUp(code = 1006): void {
    this.socket?.end(code);
  }

  readonly fetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const route = url.pathname.replace("/api/v10", "");
      const method = init?.method ?? "GET";
      this.requests.push(`${method} ${route}`);
      const given = this.answer(method, route);
      if (given) return given;
      if (route === "/gateway/bot") return Response.json({ url: "wss://fake" });
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (route === "/users/@me/channels" && body !== null && typeof body === "object" && "recipient_id" in body)
        return Response.json({ id: `9${String(body.recipient_id)}` });
      const pressed = /^\/interactions\/\d+\/([^/]+)\/callback$/.exec(route)?.[1];
      if (pressed !== undefined) {
        const card = this.shown.get(this.presses.get(pressed) ?? "");
        if (!card) return Response.json({ message: "Unknown interaction", code: 10062 }, { status: 404 });
        this.presses.delete(pressed);
        Object.assign(card, recordOrEmpty(body)["data"]);
        return new Response(null, { status: 204 });
      }
      const edited = /^\/channels\/\w+\/messages\/(\d+)$/.exec(route)?.[1];
      if (edited !== undefined && method === "PATCH") {
        const card = this.shown.get(edited);
        if (!card) return Response.json({ message: "Unknown Message", code: 10008 }, { status: 404 });
        return Response.json({ id: edited, ...Object.assign(card, body) });
      }
      const channel = /^\/channels\/(\w+)\/messages$/.exec(route)?.[1];
      if (channel === undefined) return Response.json({ message: "404" }, { status: 404 });
      if (method === "POST") {
        const nonce = body !== null && typeof body === "object" && "nonce" in body ? String(body.nonce) : undefined;
        if (body !== null && typeof body === "object" && "content" in body && !(nonce && this.nonces.has(nonce)))
          this.posted.push({ channel, content: String(body.content) });
        if (nonce) this.nonces.add(nonce);
        if (this.losesAnswers > 0) {
          this.losesAnswers--;
          return Response.json({ message: "bad gateway" }, { status: 502 });
        }
        const id = String(++this.count);
        const { content, components } = recordOrEmpty(body);
        this.shown.set(id, {
          channel,
          content: typeof content === "string" ? content : "",
          components: Array.isArray(components) ? components : [],
        });
        return Response.json({ id });
      }
      const before = url.searchParams.get("before");
      const older = (this.history.get(channel) ?? []).filter((item) => !before || BigInt(item.id) < BigInt(before));
      return Response.json(older.reverse().slice(0, Number(url.searchParams.get("limit") ?? 50)));
    },
    { preconnect: fetch.preconnect },
  );

  private readonly hooks: SocketHooks = {
    onEnd: (socket) => {
      if (this.socket === socket) this.socket = undefined;
    },
    onSend: (socket, op) => {
      // As in Discord's documentation: an acknowledgement has no other field.
      if (op === 1) socket.say({ op: 11 });
      else if (op === 2) {
        this.lost = [];
        this.socket = socket;
        socket.say({ op: 0, t: "READY", s: 1, d: { session_id: "s", resume_gateway_url: "wss://fake" } });
      } else if (op === 6 && this.resumable) {
        this.socket = socket;
        for (const packet of this.lost.splice(0)) socket.say(packet);
        socket.say({ op: 0, t: "RESUMED", s: 1, d: {} });
      } else if (op === 6) socket.say({ op: 9, d: false });
    },
  };

  readonly webSocket: GatewaySocketFactory = ((discord: FakeDiscord) =>
    class extends FakeSocket {
      constructor() {
        super(discord.hooks);
        queueMicrotask(() => {
          if (discord.refuseWith !== undefined) this.end(discord.refuseWith);
          else this.say({ op: 10, d: { heartbeat_interval: discord.heartbeatMs } });
        });
      }
    })(this);
}

type SocketHooks = { onEnd: (socket: FakeSocket) => void; onSend: (socket: FakeSocket, op: number) => void };

class FakeSocket extends EventTarget {
  private closed = false;
  private readonly hooks: SocketHooks;

  constructor(hooks: SocketHooks) {
    super();
    this.hooks = hooks;
  }

  say(packet: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(packet) }));
  }

  send(data: string): void {
    this.hooks.onSend(this, Number(JSON.parse(data).op));
  }

  close(code = 1000): void {
    this.end(code);
  }

  end(code: number): void {
    if (this.closed) return;
    this.closed = true;
    this.hooks.onEnd(this);
    queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code })));
  }
}
