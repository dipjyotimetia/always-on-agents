import { isStringArray, recordOrEmpty, stringField, tryParseJson } from "../../src/util/json.js";

export type FakeAgentMail = {
  url: string;
  /** What was sent, once for each idempotency key. */
  sent: { path: string; body: Record<string, unknown>; messageId: string }[];
  /** Whether someone listens on the websocket. */
  readonly listening: boolean;
  /** Mail from outside arrives. */
  receive(mail: { id: string; from: string; subject: string; text: string }): void;
  /** An event about mail that was sent, such as message.bounced. Only a subscriber that asked for this type gets it. */
  report(type: string, details: Record<string, unknown>): void;
  stop(): Promise<void>;
};

type Socket = Bun.ServerWebSocket<{ types: string[] }>;

/** One AgentMail inbox over HTTP and its websocket, as the public API reference describes them, for runs of the real process. */
export function startFakeAgentMail(inbox: string, key: string): FakeAgentMail {
  const mail: Record<string, unknown>[] = [];
  const sent: FakeAgentMail["sent"] = [];
  const byKey = new Map<string, { message_id: string; thread_id: string }>();
  const sockets = new Set<Socket>();
  const failed = (status: number, name: string) => Response.json({ name, message: name }, { status });
  const add = (item: Record<string, unknown>) => {
    const at = new Date().toISOString();
    const message = { inbox_id: inbox, timestamp: at, size: 1, updated_at: at, created_at: at, ...item };
    mail.push(message);
    return message;
  };
  const push = (type: string, details: Record<string, unknown>) => {
    const event = JSON.stringify({ type: "event", event_type: type, event_id: crypto.randomUUID(), ...details });
    for (const socket of sockets) if (socket.data.types.includes(type)) socket.send(event);
  };

  const server = Bun.serve<{ types: string[] }>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, self) {
      if (req.headers.get("authorization") !== `Bearer ${key}`) return failed(403, "ForbiddenError");
      const url = new URL(req.url);
      if (url.pathname === "/v0")
        return self.upgrade(req, { data: { types: [] } }) ? undefined : failed(400, "ValidationError");
      const [, box, rest = ""] = /^\/v0\/inboxes\/([^/]+)\/messages(?:\/(.+))?$/.exec(url.pathname) ?? [];
      if (box === undefined || decodeURIComponent(box) !== inbox) return failed(404, "NotFoundError");
      const [first = "", action] = rest.split("/");
      const one = mail.find((item) => item["message_id"] === decodeURIComponent(first));
      if (req.method === "POST") {
        if (first !== "send" && action === "reply" && !one) return failed(404, "NotFoundError");
        const again = byKey.get(req.headers.get("idempotency-key") ?? "");
        if (again) return Response.json(again);
        const body = recordOrEmpty(await req.json());
        const id = `<sent-${sent.length + 1}@agentmail.test>`;
        const answer = { message_id: id, thread_id: stringField(one ?? {}, "thread_id") ?? crypto.randomUUID() };
        byKey.set(req.headers.get("idempotency-key") ?? id, answer);
        sent.push({ path: decodeURIComponent(url.pathname), body, messageId: id });
        const subject = stringField(body, "subject") ?? `Re: ${stringField(one ?? {}, "subject")}`;
        add({ ...answer, labels: ["sent"], from: inbox, to: body["to"], subject, text: body["text"] });
        return Response.json(answer);
      }
      if (first !== "") return one ? Response.json(one) : failed(404, "NotFoundError");
      const after = Date.parse(url.searchParams.get("after") ?? "1970-01-01");
      const messages = mail
        .filter((item) => Date.parse(stringField(item, "timestamp") ?? "") > after)
        .map(({ text, ...item }) => ({ ...item, preview: typeof text === "string" ? text.slice(0, 100) : "" }));
      return Response.json({ count: messages.length, messages });
    },
    websocket: {
      open: (socket) => void sockets.add(socket),
      close: (socket) => void sockets.delete(socket),
      message(socket, data) {
        const { type, event_types: types } = recordOrEmpty(tryParseJson(String(data)));
        if (type !== "subscribe") return;
        socket.data.types = isStringArray(types) ? types : ["message.received"];
        socket.send(JSON.stringify({ type: "subscribed", event_types: types, inbox_ids: [inbox] }));
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    sent,
    get listening() {
      return [...sockets].some((socket) => socket.data.types.length > 0);
    },
    receive({ id, ...item }) {
      const message = add({
        message_id: `<${id}@mail.example.com>`,
        thread_id: `thread-${id}`,
        labels: ["received", "unread"],
        to: [inbox],
        ...item,
      });
      push("message.received", { message, thread: { thread_id: `thread-${id}`, message_count: 1 } });
    },
    report: push,
    stop: () => server.stop(true),
  };
}
