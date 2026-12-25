import { z } from "zod";
import type { Db } from "../core/db.js";
import { log } from "../ops/log.js";
import { enqueueOutbox } from "../outbox/store.js";
import { asError } from "../util/errors.js";
import { expectShape, isRecord, recordOrEmpty, stringField, type JsonObject } from "../util/json.js";
import {
  buildInputResponses,
  claimElicitation,
  closeElicitation,
  asksAlready,
  createElicitation,
  finishElicitation,
  restoreElicitation,
} from "./elicitations.js";
import { McpConfigError } from "./protocol.js";
import { type Client, safeMcpMessage } from "./sdk.js";
import type { RuntimeMcpServer } from "./store.js";

/** What a server may ask for during a call, and the operator's answers to it. */

/** The run a call is made for: where its questions are shown. */
export type McpSession = { inboxId: string; sessionKey: string };

type Asked = { db: Db; server: RuntimeMcpServer; signal: AbortSignal; session: McpSession };

/** What the operator's answer to an elicitation becomes on the wire. */
const elicitationResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  // A list answers a question with several choices.
  content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
});

/** What the operator's answer to a sampling request becomes on the wire. */
const samplingResultSchema = z.object({
  role: z.literal("assistant"),
  content: z.object({ type: z.literal("text"), text: z.string() }),
  model: z.string(),
  stopReason: z.literal("endTurn"),
});

type Waiter = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

const waiters = new Map<string, Waiter>();

export function installHandlers(client: Client, asked: Asked): void {
  const { capabilities, logLevel, name } = asked.server;
  if (capabilities.roots) client.setRequestHandler("roots/list", () => rootsOf(asked.server));
  if (capabilities.elicitationForm || capabilities.elicitationUrl) {
    client.setRequestHandler("elicitation/create", (request: unknown) => elicit(asked, paramsOf(request)));
  }
  if (capabilities.sampling) {
    client.setRequestHandler("sampling/createMessage", (request: unknown) => sample(asked, paramsOf(request)));
  }
  if (logLevel) {
    client.setNotificationHandler("notifications/message", (notification: unknown) => {
      const { level, logger, data } = paramsOf(notification);
      // The server's own words, cut short so that it cannot fill the log.
      const text = typeof data === "string" ? data : JSON.stringify(data ?? null);
      log.info("mcp.server_log", {
        server: name,
        serverLevel: typeof level === "string" ? level : "",
        ...(typeof logger === "string" ? { logger: logger.slice(0, 100) } : {}),
        text: text.slice(0, 1000),
      });
    });
  }
}

/** Answers for the questions that a running task waits on, for those the server was told it may ask. */
export async function answerInputRequests(asked: Asked, requests: JsonObject) {
  const answers = await Promise.all(
    Object.entries(requests).map(async ([key, request]) => {
      const { method } = recordOrEmpty(request);
      return [key, await answerOne(asked, method, paramsOf(request))] as const;
    }),
  );
  return Object.fromEntries(answers);
}

function answerOne(asked: Asked, method: unknown, params: JsonObject) {
  const { capabilities, name } = asked.server;
  if (method === "roots/list" && capabilities.roots) return rootsOf(asked.server);
  if (method === "elicitation/create") {
    const url = stringField(params, "mode") === "url";
    if (url ? capabilities.elicitationUrl : capabilities.elicitationForm) return elicit(asked, params);
    return { action: "decline" as const };
  }
  if (method === "sampling/createMessage" && capabilities.sampling) return sample(asked, params);
  throw new McpConfigError(`${name} asked for something its settings do not allow`);
}

const rootsOf = (server: RuntimeMcpServer) => ({
  roots: server.roots.map((root) => (root.name ? { uri: root.uri, name: root.name } : { uri: root.uri })),
});

async function elicit(asked: Asked, params: JsonObject) {
  const value = await waitForOperator(asked, "elicitation/create", params);
  return expectShape(elicitationResultSchema, value, "elicitation answer");
}

async function sample(asked: Asked, params: JsonObject) {
  const value = await waitForOperator(asked, "sampling/createMessage", params);
  return expectShape(samplingResultSchema, value, "sampling answer");
}

/** Only the control UI has the form, and the operator may be elsewhere. The server's words stay there. */
function tellOperator(db: Db, id: string, server: string, { inboxId, sessionKey }: McpSession): void {
  enqueueOutbox(db, {
    inboxId,
    channel: "notification",
    body:
      `The MCP server ${server} asks you something, and I wait for your answer until my time for this run is over. ` +
      "Answer it in the control UI, under MCP servers. It cannot be answered here.",
    meta: { sessionKey },
    idempotencyKey: `elicitation:${id}`,
  });
}

function waitForOperator({ db, server, signal, session }: Asked, method: string, params: JsonObject): Promise<unknown> {
  const told = asksAlready(db, server.id, session.sessionKey);
  const id = createElicitation(db, {
    serverId: server.id,
    inboxId: session.inboxId,
    sessionKey: session.sessionKey,
    method,
    params,
    manual: { ask: { method, params } },
    auto: {},
  });
  if (!told) tellOperator(db, id, server.name, session);
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown, value?: unknown) => {
      waiters.delete(id);
      signal.removeEventListener("abort", onAbort);
      if (error) {
        closeElicitation(db, id, "the agent run is no longer waiting");
        reject(asError(error));
      } else resolve(value);
    };
    const onAbort = () => finish(signal.reason ?? new Error("MCP request was cancelled"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    waiters.set(id, {
      resolve: (value) => finish(undefined, value),
      reject: (error) => finish(error),
    });
  });
}

export function submitElicitation(db: Db, id: string, answers: unknown): { pending: boolean } {
  const claimed = claimElicitation(db, id);
  if (!claimed) throw new McpConfigError("elicitation is no longer pending");
  const waiter = waiters.get(id);
  if (!waiter) {
    closeElicitation(db, id, "the agent run is no longer waiting");
    throw new McpConfigError("the agent run is no longer waiting");
  }
  try {
    const responses = buildInputResponses(claimed.manual, answers);
    const first = Object.values(responses)[0];
    finishElicitation(db, id, first);
    waiters.delete(id);
    waiter.resolve(first);
    return { pending: false };
  } catch (error) {
    restoreElicitation(db, id, safeMcpMessage(error));
    throw error;
  }
}

/** The params of a server-to-client request, whichever way the SDK hands it over. */
function paramsOf(request: unknown): JsonObject {
  const record = recordOrEmpty(request);
  const { params } = record;
  return isRecord(params) ? params : record;
}
