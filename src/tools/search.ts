import { z } from "zod";
import type { Config } from "../core/config.js";
import { expectShape, parseJson } from "../util/json.js";

/**
 * Web search for the native engine, through the operator's own SearXNG instance
 * or the Brave Search API. The endpoint comes from configuration, never from the
 * model, so it may be a private address.
 */
export function searchConfigured(config: Pick<Config, "searxngUrl" | "braveSearchApiKey">): boolean {
  return Boolean(config.searxngUrl || config.braveSearchApiKey);
}

const MAX_RESULTS = 20;
const found = { title: z.string().nullish(), url: z.string() };
const searxngSchema = z.object({
  results: z.array(z.object({ ...found, content: z.string().nullish() })).nullish(),
  /** Pairs of an engine and what went wrong with it. */
  unresponsive_engines: z.array(z.array(z.string())).nullish().catch(undefined),
});
const braveSchema = z.object({
  web: z.object({ results: z.array(z.object({ ...found, description: z.string().nullish() })).nullish() }).nullish(),
});

type Hit = { title: string; url: string; snippet: string };

/** The result list as text. It does not repeat the query, which the model wrote. */
export async function webSearch(config: Config, query: string, count = 8, signal?: AbortSignal): Promise<string> {
  const text = query.trim();
  if (!text) throw new Error("query is required");
  const limit = Math.min(MAX_RESULTS, Math.max(1, Math.floor(count)));
  const hits = config.searxngUrl
    ? await searxng(config.searxngUrl, text, signal)
    : config.braveSearchApiKey
      ? await brave(config.braveSearchApiKey, text, limit, signal)
      : undefined;
  if (!hits) throw new Error("web search is not configured (set SEARXNG_URL or BRAVE_SEARCH_API_KEY)");
  if (hits.length === 0) return "no results";
  return hits
    .slice(0, limit)
    .map((hit, index) => `${index + 1}. ${hit.title}\n   ${hit.url}\n   ${hit.snippet}`)
    .join("\n");
}

async function searxng(base: string, query: string, signal?: AbortSignal): Promise<Hit[]> {
  const url = new URL("search", base.endsWith("/") ? base : `${base}/`);
  url.searchParams.set("q", query);
  url.searchParams.set("format", "json");
  const { results, unresponsive_engines: silent } = expectShape(
    searxngSchema,
    await getJson("SearXNG", url, {}, signal),
    "SearXNG answer",
  );
  // Search engines often block such an instance. That is not the same as finding nothing.
  if (!results?.length && silent?.length) {
    const engines = silent
      .slice(0, 8)
      .map(([engine = "", problem = ""]) => plain(`${engine} (${problem})`).slice(0, 80));
    throw new Error(`the search failed: SearXNG got no answer from ${engines.join(", ")}`);
  }
  return (results ?? []).map((item) => ({ title: plain(item.title), url: item.url, snippet: plain(item.content) }));
}

async function brave(key: string, query: string, count: number, signal?: AbortSignal): Promise<Hit[]> {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(count));
  const { web } = expectShape(
    braveSchema,
    await getJson("Brave Search", url, { "x-subscription-token": key }, signal),
    "Brave Search answer",
  );
  return (web?.results ?? []).map((item) => ({
    title: plain(item.title),
    url: item.url,
    snippet: plain(item.description),
  }));
}

async function getJson(
  name: string,
  url: URL,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetch(url, {
    headers: { accept: "application/json", ...headers },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `${name} returned HTTP ${response.status}${name === "SearXNG" && response.status === 403 ? "; add json to search.formats in its settings.yml" : ""}`,
    );
  }
  const body = await response.text();
  try {
    return parseJson(body);
  } catch {
    throw new Error(`${name} did not answer with JSON${name === "SearXNG" ? "; check SEARXNG_URL" : ""}`);
  }
}

function plain(value: string | null | undefined): string {
  return value
    ? value
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500)
    : "";
}
