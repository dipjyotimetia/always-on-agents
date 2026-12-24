import { createHash } from "node:crypto";
import type { Config } from "../../core/config.js";
import { createAnthropicBrain } from "./anthropic.js";
import { createChatGptBrain } from "./chatgpt.js";
import { chatGptAccount } from "./chatgpt-auth.js";
import { createGeminiBrain } from "./gemini.js";
import { createMockBrain } from "./mock.js";
import { createOpenAiBrain } from "./openai.js";
import { createOpenRouterBrain } from "./openrouter.js";
import { openRouterKey } from "./openrouter-auth.js";
import {
  defaultModel,
  providerForModel,
  requireAnthropicKey,
  requireKey,
  resolveBrainKind,
  usesClaudeSubscription,
} from "./label.js";
import type { ResolvedBrain, Brain } from "../types.js";
import { modelFingerprint } from "../../core/model-choice.js";
import { OPENAI_API } from "../../core/config-checks.js";
import { KEY_FIELDS } from "../../core/stored-keys.js";
import { errorMessage } from "../../util/errors.js";
import { failureKind, SignInNeeded } from "../../util/failures.js";
import { isRecord, parseJsonObject, recordOrEmpty } from "../../util/json.js";
import { log } from "../../ops/log.js";
import { countIncident } from "../../ops/telemetry/metrics.js";
import { spanEvent } from "../../ops/telemetry/spans.js";

export function createBrain(config: Config): Brain {
  return createBrainResolver(config)();
}

/** Tag a brain and its outputs with the provider and model it calls. */
function labeled(brain: Brain, provider: ResolvedBrain, model: string): Brain {
  return {
    label: { provider, model },
    async complete(input) {
      const output = await brain.complete(input).catch((error: unknown) => {
        throw readable(error);
      });
      return { ...output, provider: output.provider ?? provider, model: output.model ?? model };
    },
  };
}

/**
 * What stands in front of a provider answers an outage with a web page, and the SDKs put all of it in the
 * message, which the operator reads in the chat. Its title says what matters. Gemini's SDK does the same with
 * the JSON of an error, whose own message says what matters. The error stays the same one.
 */
function readable(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { error: answer } = parseJsonObject(error.message);
  const { code, status, message } = recordOrEmpty(answer);
  if (typeof message === "string") {
    error.message = [code, status, message].filter(Boolean).join(" ");
    return error;
  }
  if (!/<(!doctype html|html)\b/i.test(error.message)) return error;
  const title = /<title[^>]*>([^<]{1,200})/i.exec(error.message)?.[1]?.replaceAll(/\s+/g, " ").trim();
  const number = "status" in error && typeof error.status === "number" ? `${error.status} ` : "";
  error.message = `${number}the server answered with a web page${title ? `: ${title}` : ""}`;
  return error;
}

/** A brain for one provider, with an optional model override. */
function createBrainOfKind(config: Config, kind: ResolvedBrain, model?: string): Brain {
  return labeled(createUnlabeledBrain(config, kind, model), kind, model ?? defaultModel(config, kind));
}

/** The main provider may be signed in to later, while the agent runs. Another one is passed over until then. */
const isPrimary = (config: Config, kind: ResolvedBrain) => resolveBrainKind(config) === kind;

function createUnlabeledBrain(config: Config, kind: ResolvedBrain, model?: string): Brain {
  switch (kind) {
    case "mock":
      return createMockBrain();
    case "anthropic":
      // The SDK makes the calls. What would call Claude directly, such as an approved native delegation, fails then.
      if (!config.anthropicApiKey && usesClaudeSubscription(config)) {
        return { complete: () => Promise.reject(new Error("a direct call to Claude needs ANTHROPIC_API_KEY")) };
      }
      requireAnthropicKey(config);
      return createAnthropicBrain({
        apiKey: config.anthropicApiKey,
        model: model ?? config.anthropicModel,
        baseUrl: config.anthropicBaseUrl,
        cacheTtl: config.promptCacheTtl,
      });
    case "openai":
      if (config.openaiAuth === "chatgpt") {
        if (!isPrimary(config, kind) && !chatGptAccount(config)?.signedIn) {
          throw new SignInNeeded("OPENAI_AUTH=chatgpt needs a ChatGPT sign-in");
        }
        return createChatGptBrain({ auth: config, model: model ?? config.openaiModel });
      }
      requireKey(config.openaiApiKey, "OPENAI_API_KEY", "openai");
      return createOpenAiBrain({
        apiKey: config.openaiApiKey,
        model: model ?? config.openaiModel,
        baseUrl: config.openaiBaseUrl,
        ...(config.openaiBaseUrl === OPENAI_API ? { caching: { style: "openai" } } : {}),
      });
    case "gemini":
      requireKey(config.geminiApiKey, "GEMINI_API_KEY", "gemini");
      return createGeminiBrain({
        apiKey: config.geminiApiKey,
        model: model ?? config.geminiModel,
        ...(config.geminiBaseUrl ? { baseUrl: config.geminiBaseUrl } : {}),
      });
    case "openrouter":
      if (!isPrimary(config, kind)) openRouterKey(config);
      return createOpenRouterBrain(config, model ?? config.openrouterModel);
    default: {
      const unknown: never = kind;
      throw new Error(`Unknown brain: ${String(unknown)}`);
    }
  }
}

/**
 * Try each brain in order. A provider error (not an abort) falls through to the next one.
 * When all fail, an outage wins over other errors: the event then waits for the provider to
 * come back, instead of dying because a fallback has a bad key.
 * Used for BRAIN_FALLBACK, e.g. BRAIN=anthropic BRAIN_FALLBACK=openai,gemini.
 */
export function withFallback(brains: Brain[]): Brain {
  const [only] = brains;
  if (only && brains.length === 1) return only;
  return {
    ...(only?.label ? { label: only.label } : {}),
    async complete(input) {
      let last: unknown;
      let outage: unknown;
      for (const brain of brains) {
        try {
          return await brain.complete(input);
        } catch (error) {
          if (input.signal?.aborted) throw error;
          last = error;
          if (outage === undefined && failureKind(error) === "outage") outage = error;
          const provider = brain.label?.provider ?? "unknown";
          log.error("brain.fallback", { error: errorMessage(error), provider, model: brain.label?.model });
          // Recorded on the active chat span, so the trace shows which provider failed before the one that answered.
          spanEvent("gen_ai.provider.fallback", {
            "gen_ai.provider.name": provider,
            "gen_ai.request.model": brain.label?.model,
            "error.type": errorType(error),
          });
          countIncident("nightporter.brain.fallbacks", { provider });
        }
      }
      const thrown = outage ?? last;
      throw thrown instanceof Error ? thrown : new Error(String(thrown));
    },
  };
}

/**
 * Text cut in the middle of an emoji, or sent that way by a server, holds half a character.
 * Providers can refuse a request over it, and it would stay in the transcript, so the session
 * would fail for good. The half is replaced with U+FFFD on the way out.
 */
export function sendingWholeCharacters(brain: Brain): Brain {
  return {
    ...(brain.label ? { label: brain.label } : {}),
    complete: (input) =>
      brain.complete({
        ...input,
        messages: input.messages.map((message) =>
          message.role === "assistant" && message.toolCalls
            ? {
                ...message,
                content: message.content.toWellFormed(),
                toolCalls: message.toolCalls.map((call) => ({ ...call, arguments: wholeCharacters(call.arguments) })),
              }
            : { ...message, content: message.content.toWellFormed() },
        ),
        tools: input.tools.map((tool) => ({ ...tool, description: tool.description.toWellFormed() })),
        ...(input.cacheableSystemPrefix === undefined
          ? {}
          : { cacheableSystemPrefix: input.cacheableSystemPrefix.toWellFormed() }),
      }),
  };
}

/**
 * Some servers number the calls of every reply from zero. Each call gets an id of its own: Claude refuses a
 * history that repeats one, and a request made with a secret is told from the last one by it. It is the same
 * one when a run is tried again after a crash, so that such a request still counts as the one already made.
 */
function withDistinctCalls(brain: Brain): Brain {
  return {
    ...(brain.label ? { label: brain.label } : {}),
    async complete(input) {
      const output = await brain.complete(input);
      if (output.type !== "tool_calls") return output;
      const taken = new Set(
        input.messages.flatMap((message) =>
          message.role === "assistant" ? (message.toolCalls ?? []).map((call) => call.id) : [],
        ),
      );
      const toolCalls = output.toolCalls.map((call) => {
        const id = taken.has(call.id) ? distinctId(call.id, taken.size) : call.id;
        taken.add(id);
        return { ...call, id };
      });
      return { ...output, toolCalls };
    },
  };
}

const distinctId = (id: string, before: number) =>
  createHash("sha256").update(`${before}:${id}`).digest("hex").slice(0, 32);

function wholeCharacters(args: Record<string, unknown>): Record<string, unknown> {
  const fix = (value: unknown): unknown => {
    if (typeof value === "string") return value.toWellFormed();
    if (Array.isArray(value)) return value.map(fix);
    return isRecord(value) ? wholeCharacters(value) : value;
  };
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, fix(value)]));
}

/** The main brain, looked up for each call, so that a new choice reaches whoever holds it. */
export function currentBrain(brainFor: BrainResolver): Brain {
  return {
    get label() {
      const { label } = brainFor();
      return label ?? { provider: "unknown", model: "unknown" };
    },
    complete: (input) => brainFor().complete(input),
  };
}

export type BrainResolver = (model?: string) => Brain;

/**
 * Returns a cached brain per model. An injected brain (tests) serves every model.
 * Without a model, the configured primary provider and model are used, with fallbacks.
 */
export function createBrainResolver(config: Config, injected?: Brain): BrainResolver {
  const cache = new Map<string, Brain>();
  let settings = "";
  return (model) => {
    if (injected) return injected;
    // The operator can choose another provider or model, or enter a key, while the agent runs.
    const current = JSON.stringify([modelFingerprint(config), KEY_FIELDS.map((field) => config[field] ?? null)]);
    if (current !== settings) cache.clear();
    settings = current;
    const key = model ?? "";
    let brain = cache.get(key);
    if (!brain) {
      const primary = resolveBrainKind(config);
      let kind = model ? (providerForModel(model) ?? primary) : primary;
      let first: Brain;
      // Such a brain is built again for the next run, which may find the provider signed in.
      let signedOut = false;
      try {
        first = createBrainOfKind(config, kind, model);
      } catch (error) {
        // An agent asks for a provider with no API key: use the primary brain and its model.
        if (kind === primary) throw error;
        signedOut = error instanceof SignInNeeded;
        log.error("brain.model_unavailable", { model, error: errorMessage(error) });
        kind = primary;
        first = createBrainOfKind(config, kind);
      }
      const chain = [first];
      for (const fallback of config.brainFallback) {
        if (fallback === kind) continue;
        try {
          chain.push(createBrainOfKind(config, fallback));
        } catch (error) {
          // A fallback without a key is skipped.
          if (error instanceof SignInNeeded) signedOut = true;
        }
      }
      brain = sendingWholeCharacters(withDistinctCalls(withFallback(chain)));
      if (!signedOut) cache.set(key, brain);
    }
    return brain;
  };
}

function errorType(error: unknown): string {
  if (error instanceof Error) {
    return "status" in error && typeof error.status === "number" ? String(error.status) : error.name;
  }
  return "error";
}
