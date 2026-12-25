import { randomUUID } from "node:crypto";
import { isRecord, recordOrEmpty, stringField, tryParseJson } from "../../src/util/json.js";

/*
 * A model provider for end-to-end runs of the real process. It speaks the OpenAI Chat Completions API and does what
 * the message tells it to, so that a test decides every tool call:
 *
 *   CALL write_file {"path":"a.txt","content":"hi"}
 *   ALSO read_file {"path":"b.txt"}       in the same turn as the line before it
 *   WAIT 2000                             the next reply takes this long, in ms
 *   FAIL 500                              the next request is answered with this status, once
 *   SAY All done.                         the reply that ends the run
 *
 * One CALL is one turn. A message without a script is answered with "Echo: <the message>".
 */

type Call = { name: string; args: string };
type Turn = { calls: Call[]; waitMs: number; failWith?: number };
type Script = { turns: Turn[]; say?: string };

export type ScriptedModel = {
  url: string;
  /** Every request body, oldest first. */
  requests: Record<string, unknown>[];
  /** The tool results of the newest request, oldest first. */
  toolResults(): string[];
  stop(): Promise<void>;
};

export function parseScript(text: string): Script | undefined {
  const script: Script = { turns: [] };
  let next: Omit<Turn, "calls"> = { waitMs: 0 };
  let found = false;
  for (const line of text.split("\n")) {
    const [, verb, rest = ""] = /^\s*(CALL|ALSO|WAIT|FAIL|SAY)\b\s*(.*)$/.exec(line) ?? [];
    if (!verb) continue;
    found = true;
    if (verb === "WAIT") next.waitMs = Number(rest);
    else if (verb === "FAIL") next.failWith = Number(rest);
    else if (verb === "SAY") script.say = script.say === undefined ? rest : `${script.say}\n${rest}`;
    else {
      const [, name = "", args = ""] = /^(\S+)\s*(.*)$/.exec(rest) ?? [];
      const call = { name, args: args || "{}" };
      const last = script.turns.at(-1);
      if (verb === "ALSO" && last) last.calls.push(call);
      else {
        script.turns.push({ calls: [call], ...next });
        next = { waitMs: 0 };
      }
    }
  }
  if (next.waitMs > 0 || next.failWith !== undefined) script.turns.push({ calls: [], ...next });
  return found ? script : undefined;
}

/** Every string inside a value under a key of its own, so that a script is found wherever the prompt puts it. */
function stringsIn(value: unknown, key = ""): { key: string; text: string }[] {
  if (typeof value === "string") return [{ key, text: value }];
  if (Array.isArray(value)) return value.flatMap((item) => stringsIn(item, key));
  return isRecord(value) ? Object.entries(value).flatMap(([name, item]) => stringsIn(item, name)) : [];
}

/** The strings of the events in a prompt, or the prompt itself. What someone wrote comes last. */
export function spoken(content: string): string[] {
  const fenced = [...content.matchAll(/<<<(\w+)>>>\n([\s\S]*?)\n?<<<END_\1>>>/g)].flatMap(([, , body = ""]) =>
    stringsIn(tryParseJson(body.slice(Math.max(body.indexOf("{"), 0)))),
  );
  if (fenced.length === 0) return [content];
  const written = (item: { key: string }) => Number(["text", "goal", "instruction"].includes(item.key));
  return fenced.toSorted((a, b) => written(a) - written(b)).map((item) => item.text);
}

function contentOf(message: Record<string, unknown>): string {
  const { content } = message;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => stringField(recordOrEmpty(part), "text") ?? "").join("") : "";
}

function reply(message: Record<string, unknown>, finish: string): Response {
  return Response.json({
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "scripted",
    choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: null, ...message } }],
    usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
  });
}

export function startScriptedModel(port = 0): ScriptedModel {
  const requests: Record<string, unknown>[] = [];
  const failed = new Set<string>();

  async function complete(body: Record<string, unknown>): Promise<Response> {
    requests.push(body);
    const messages = Array.isArray(body["messages"]) ? body["messages"].map(recordOrEmpty) : [];
    const at = messages.findLastIndex((message) => message["role"] === "user");
    const asked = contentOf(messages[at] ?? {});
    // What a routine asks for is in the system prompt, also of the run that goes on after a decision.
    const decided = asked.includes('"approval_result"');
    const systems = decided ? [] : messages.filter((message) => message["role"] === "system").map(contentOf);
    const script = [...spoken(asked), ...systems].map(parseScript).find((item) => item !== undefined);
    if (!script) {
      if (messages.at(-1)?.["role"] === "tool") return reply({ content: "Done." }, "stop");
      return reply({ content: `Echo: ${spoken(asked).at(-1)?.slice(0, 300) ?? ""}` }, "stop");
    }
    const step = messages.slice(at + 1).filter((message) => message["role"] === "assistant").length;
    const turn = script.turns[step];
    if (turn?.waitMs) await Bun.sleep(turn.waitMs);
    // By the script and not by the prompt: that holds the time, so it is another one in the next minute.
    const once = `${JSON.stringify(script)}#${step}`;
    if (turn?.failWith !== undefined && !failed.has(once)) {
      failed.add(once);
      return Response.json({ error: { message: `scripted failure ${turn.failWith}` } }, { status: turn.failWith });
    }
    if (turn?.calls.length)
      return reply(
        {
          tool_calls: turn.calls.map(({ name, args }) => ({
            id: `call_${randomUUID()}`,
            type: "function",
            function: { name, arguments: args },
          })),
        },
        "tool_calls",
      );
    return reply({ content: script.say ?? "Done." }, "stop");
  }

  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const model = { id: "scripted", object: "model" };
      if (pathname.endsWith("/models")) return Response.json({ object: "list", data: [model] });
      if (pathname.endsWith("/models/scripted")) return Response.json(model);
      if (!pathname.endsWith("/chat/completions"))
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      return await complete(recordOrEmpty(await req.json()));
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    toolResults() {
      const { messages } = requests.at(-1) ?? {};
      return (Array.isArray(messages) ? messages.map(recordOrEmpty) : [])
        .filter((message) => message["role"] === "tool")
        .map(contentOf);
    },
    stop: () => server.stop(true),
  };
}
