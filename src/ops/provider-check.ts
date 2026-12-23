import { ChatGptAuthError, chatGptModels } from "../agent/brains/chatgpt-auth.js";
import { checkOpenRouterKey, OpenRouterError, openRouterModels } from "../agent/brains/openrouter-auth.js";
import { providerForModel } from "../agent/brains/label.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import type { ModelProviderId } from "../http/ui/types.js";
import type { ResolvedBrain } from "../agent/brains/label.js";
import type { Config } from "../core/config.js";
import { errorMessage } from "../util/errors.js";

/** Reads one model's description from the provider: it proves the key and the model name without spending tokens. */
export type ProviderCheck =
  { ok: true; model: string } | { ok: false; reason: "key" | "model" | "unreachable"; message: string };

type Request = { url: string; headers: Record<string, string>; model: string };

function modelRequest(config: Config, provider: Exclude<ResolvedBrain, "mock" | "openrouter">): Request {
  const join = (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path}`;
  switch (provider) {
    case "anthropic":
      return {
        url: join(config.anthropicBaseUrl, `v1/models/${encodeURIComponent(config.anthropicModel)}`),
        headers: { "x-api-key": config.anthropicApiKey ?? "", "anthropic-version": "2023-06-01" },
        model: config.anthropicModel,
      };
    case "openai":
      return {
        url: join(config.openaiBaseUrl, `models/${encodeURIComponent(config.openaiModel)}`),
        headers: { authorization: `Bearer ${config.openaiApiKey ?? ""}` },
        model: config.openaiModel,
      };
    case "gemini":
      return {
        url: join(
          config.geminiBaseUrl ?? "https://generativelanguage.googleapis.com",
          `v1beta/models/${encodeURIComponent(config.geminiModel)}`,
        ),
        headers: { "x-goog-api-key": config.geminiApiKey ?? "" },
        model: config.geminiModel,
      };
  }
}

async function checkChatGptPlan(
  config: Config,
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
): Promise<ProviderCheck> {
  try {
    const models = await chatGptModels(config.chatgptAuthPath, fetcher);
    if (models.some((model) => model.id === config.openaiModel)) return { ok: true, model: config.openaiModel };
    const offered = models.map((model) => model.id).join(", ") || "none";
    return {
      ok: false,
      reason: "model",
      message: `your ChatGPT plan does not offer the model ${config.openaiModel} (it offers ${offered})`,
    };
  } catch (error) {
    const down = error instanceof ChatGptAuthError && error.status !== undefined && error.status >= 429;
    return { ok: false, reason: down ? "unreachable" : "key", message: errorMessage(error) };
  }
}

async function checkOpenRouter(
  config: Config,
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
): Promise<ProviderCheck> {
  const model = config.openrouterModel;
  try {
    await checkOpenRouterKey(config, fetcher);
    const offered = new Set((await openRouterModels(config, fetcher)).map((item) => item.id));
    // `:nitro` and the like choose how a model is served, and are not listed.
    if (offered.has(model) || offered.has(model.replace(/:[^/]*$/, ""))) return { ok: true, model };
    return { ok: false, reason: "model", message: `openrouter offers no model ${model} that can call tools` };
  } catch (error) {
    const down = error instanceof OpenRouterError && error.status !== undefined && error.status >= 429;
    return { ok: false, reason: down ? "unreachable" : "key", message: errorMessage(error) };
  }
}

export async function checkProvider(
  config: Config,
  provider: Exclude<ResolvedBrain, "mock">,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<ProviderCheck> {
  if (provider === "openai" && config.openaiAuth === "chatgpt") return await checkChatGptPlan(config, fetcher);
  if (provider === "openrouter") return await checkOpenRouter(config, fetcher);
  const { url, headers, model } = modelRequest(config, provider);
  let response: Response;
  try {
    response = await fetcher(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    // The error text can quote the request; the address is enough to act on.
    return { ok: false, reason: "unreachable", message: `could not reach ${new URL(url).host}` };
  }
  const body = await response.text().catch(() => "");
  if (response.ok) return { ok: true, model };
  // Gemini answers 400 INVALID_ARGUMENT for a bad key.
  if (response.status === 401 || response.status === 403 || (response.status === 400 && /api[ _]key/i.test(body))) {
    return { ok: false, reason: "key", message: `${provider} rejected the API key (HTTP ${response.status})` };
  }
  if (response.status === 404)
    return { ok: false, reason: "model", message: `${provider} does not offer the model ${model} to this key` };
  return { ok: false, reason: "unreachable", message: `${provider} answered HTTP ${response.status}` };
}

/** The models a key or sign-in can use, to choose from. Empty when the provider has no way to list them. */
export async function listModels(
  config: Config,
  provider: ModelProviderId,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<{ id: string; name: string }[]> {
  if (provider === "openrouter") return await openRouterModels(config, fetcher);
  if (provider === "openai" && config.openaiAuth === "chatgpt")
    return await chatGptModels(config.chatgptAuthPath, fetcher);
  const { url, headers } = modelRequest(config, provider);
  // Without the model at its end, the address of one model is that of the list.
  const list = new URL(url.slice(0, url.lastIndexOf("/")));
  if (provider === "anthropic") list.searchParams.set("limit", "1000");
  if (provider === "gemini") list.searchParams.set("pageSize", "1000");
  let response: Response;
  try {
    response = await fetcher(list.toString(), { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    return [];
  }
  const { data, models } = recordOrEmpty(tryParseJson(await response.text().catch(() => "")));
  const items: unknown[] = Array.isArray(data) ? data : Array.isArray(models) ? models : [];
  const own = provider !== "openai" || providerForModel(config.openaiModel) === "openai";
  return items.flatMap((item) => {
    const row = recordOrEmpty(item);
    const id = stringField(row, "id") ?? stringField(row, "name")?.replace(/^models\//, "");
    // The lists of OpenAI and Google also hold models for speech, images and search.
    if (!id || (own && providerForModel(id) !== provider)) return [];
    return [{ id, name: stringField(row, "display_name") ?? stringField(row, "displayName") ?? id }];
  });
}
