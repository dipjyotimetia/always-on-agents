import OpenAI from "openai";
import type { Config } from "../../core/config.js";
import { isRecord, recordOrEmpty, stringField, tryParseJson } from "../../util/json.js";
import type { Brain } from "../types.js";
import { createOpenAiBrain, type OpenAiChatClient } from "./openai.js";
import {
  OPENROUTER_API,
  OpenRouterError,
  openRouterKey,
  type Fetcher,
  type OpenRouterStore,
} from "./openrouter-auth.js";

/** What the provider behind OpenRouter said, which its own message leaves out: that is only "Provider returned error". */
function upstream(error: unknown): string {
  const { raw, provider_name: name } = recordOrEmpty(recordOrEmpty(error)["metadata"]);
  if (typeof raw !== "string" || !raw.trim()) return "";
  const reply = recordOrEmpty(tryParseJson(raw));
  const said = stringField(recordOrEmpty(reply["error"]), "message") ?? stringField(reply, "message") ?? raw;
  return ` (${typeof name === "string" ? `${name}: ` : ""}${said.trim().slice(0, 300)})`;
}

/** A provider that fails after OpenRouter has answered is reported inside a reply with status 200. */
function failure(reply: unknown): OpenRouterError | undefined {
  if (!isRecord(reply)) return new OpenRouterError("OpenRouter sent an empty reply", 502);
  const { error, choices } = reply;
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const found = error ?? (isRecord(first) ? first["error"] : undefined);
  if (isRecord(found)) {
    const { code } = found;
    return new OpenRouterError(
      `OpenRouter: ${stringField(found, "message") ?? "the provider failed"}${upstream(found)}`,
      typeof code === "number" ? code : 502,
    );
  }
  return first === undefined ? new OpenRouterError("OpenRouter sent a reply without an answer", 502) : undefined;
}

/** Models of many providers behind OpenRouter's version of the Chat Completions API. */
export function createOpenRouterBrain(
  config: OpenRouterStore & Pick<Config, "openrouterApiKey" | "promptCacheTtl">,
  model: string,
  fetcher?: Fetcher,
): Brain {
  const sdk = new OpenAI({
    apiKey: () => Promise.resolve(openRouterKey(config)),
    baseURL: OPENROUTER_API,
    // Else the SDK would add the account named in OPENAI_ORG_ID and OPENAI_PROJECT_ID.
    organization: null,
    project: null,
    ...(fetcher ? { fetch: (url, init) => fetcher(url instanceof Request ? url.url : String(url), init ?? {}) } : {}),
  });
  const client: OpenAiChatClient = {
    chat: {
      completions: {
        async create(body, options) {
          // Asked for first: the SDK would wrap this error in one of its own.
          openRouterKey(config);
          const reply = await sdk.chat.completions.create(body, options).catch((error: unknown) => {
            if (error instanceof OpenAI.APIError) error.message += upstream(error.error);
            throw error;
          });
          const problem = failure(reply);
          if (problem) throw problem;
          return reply;
        },
      },
    },
  };
  const caching = model.startsWith("anthropic/")
    ? { style: "openrouter-claude" as const, ttl: config.promptCacheTtl }
    : { style: "openrouter" as const };
  return createOpenAiBrain({ client, model, billsUsage: true, caching });
}
