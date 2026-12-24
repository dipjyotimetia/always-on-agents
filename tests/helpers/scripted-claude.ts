import { randomUUID } from "node:crypto";
import { parseJsonObject, recordOrEmpty, stringField } from "../../src/util/json.js";
import { parseScript, spoken } from "./scripted-model.js";

/*
 * Claude's Messages API for runs of the real Claude Code program, which the Agent SDK starts. It does what the
 * message says, in the words of scripted-model.ts, and answers as a stream, the only form Claude Code asks for.
 * After an approval it makes the approved call, as the prompt of that run asks.
 */

type Block = Record<string, unknown>;
type Reply = { content: Block[]; stop: "end_turn" | "tool_use" };

export type ScriptedClaude = {
  url: string;
  /** Every request, oldest first. */
  requests: Record<string, unknown>[];
  /** What the tools gave back in the newest request of each turn, oldest first. */
  toolResults(): string[];
  stop(): Promise<void>;
};

const blocksOf = (message: Record<string, unknown>): Block[] => {
  const { content } = message;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.map(recordOrEmpty) : [];
};
const messagesOf = (body: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(body["messages"]) ? body["messages"].map(recordOrEmpty) : [];
const isResult = (block: Block) => block["type"] === "tool_result";

/** What someone asked: not tool results, and not what Claude Code adds of its own. */
function askedIn(message: Record<string, unknown>): string {
  if (message["role"] !== "user" || blocksOf(message).some(isResult)) return "";
  const text = blocksOf(message).map((block) => stringField(block, "text") ?? "");
  return text
    .join("\n")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .trim();
}

function toolCall(name: string, args: string): Block {
  const id = `toolu_01${randomUUID().replaceAll("-", "").slice(0, 22)}`;
  return { type: "tool_use", id, name, input: parseJsonObject(args) };
}

function answer(body: Record<string, unknown>): Reply {
  const messages = messagesOf(body);
  const at = messages.findLastIndex((message) => askedIn(message) !== "");
  const asked = askedIn(messages[at] ?? {});
  const step = messages.slice(at + 1).filter((message) => message["role"] === "assistant").length;
  const say = (text: string): Reply => ({ content: [{ type: "text", text }], stop: "end_turn" });
  const [, approved, args] = /The operator approved (\S+) with (\{.*?\})(?: in the folder|\. Make)/.exec(asked) ?? [];
  if (approved !== undefined && args !== undefined)
    return step === 0 ? { content: [toolCall(approved, args)], stop: "tool_use" } : say("Did what was approved.");
  const script = spoken(asked)
    .map(parseScript)
    .find((item) => item !== undefined);
  if (!script) return say(`Echo: ${spoken(asked).at(-1)?.slice(0, 300) ?? ""}`);
  const calls = script.turns[step]?.calls ?? [];
  if (calls.length === 0) return say(script.say ?? "Done.");
  return { content: calls.map((call) => toolCall(call.name, call.args)), stop: "tool_use" };
}

function stream(model: string, { content, stop }: Reply): Response {
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const usage = { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 20 };
  const message = { id: `msg_01${randomUUID().slice(0, 8)}`, type: "message", role: "assistant", model, content: [] };
  const parts = content.flatMap((block, index) => {
    const text = block["type"] === "text";
    const delta = text
      ? { type: "text_delta", text: block["text"] }
      : { type: "input_json_delta", partial_json: JSON.stringify(block["input"]) };
    return [
      event("content_block_start", { index, content_block: { ...block, ...(text ? { text: "" } : { input: {} }) } }),
      event("content_block_delta", { index, delta }),
      event("content_block_stop", { index }),
    ];
  });
  const sent = [
    event("message_start", { message: { ...message, stop_reason: null, stop_sequence: null, usage } }),
    ...parts,
    event("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage }),
    event("message_stop", {}),
  ];
  return new Response(sent.join(""), { headers: { "content-type": "text/event-stream" } });
}

export function startScriptedClaude(): ScriptedClaude {
  const requests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method !== "POST" || pathname !== "/v1/messages")
        return Response.json(
          { type: "error", error: { type: "not_found_error", message: "Not found" } },
          { status: 404 },
        );
      const body = recordOrEmpty(await req.json());
      requests.push(body);
      return stream(stringField(body, "model") ?? "", answer(body));
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    toolResults: () =>
      messagesOf(requests.at(-1) ?? {})
        .flatMap(blocksOf)
        .filter(isResult)
        .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content))),
    stop: () => server.stop(true),
  };
}
