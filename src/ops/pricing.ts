import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { Config } from "../core/config.js";
import type { TokenUsage } from "../agent/types.js";
import { errorMessage } from "../util/errors.js";
import { parseJson } from "../util/json.js";
import { log } from "./log.js";

/**
 * Model prices, per million tokens in USD, so every model call is costed at the
 * rate of the provider and model that actually answered it. Resolution order:
 *
 *   1. DATA_DIR/pricing.json (operator overrides, re-read when it changes);
 *   2. the mock brain is free; the built-in table below;
 *   3. a fixed fallback rate ($3 in, $15 out) for anything else.
 *
 * A row matches a model by exact id, by `<id>-<date>` (a dated snapshot such as
 * claude-haiku-4-5-20251001 or gpt-5.5-2026-04-23), or, when its id ends in `*`,
 * by prefix. The longest match wins. A variant that is not listed (gpt-5.4-nano,
 * say) does not borrow a sibling's price: it falls back, and doctor says so.
 */

/** Rates in USD per million tokens. Cache rates default to the input rate. */
export type Rates = {
  input: number;
  output: number;
  /** Cached input read (Anthropic cache hits, OpenAI cached input, Gemini context caching). */
  cacheRead?: number;
  /** Cache writes: Anthropic's 5-minute ones (an hour costs twice the input rate), and OpenAI's from GPT-5.6 on. */
  cacheWrite?: number;
};

export type PriceRow = Rates & {
  /** anthropic, openai, gemini, openrouter; a row without one matches any provider. */
  provider?: string;
  /** Model id, or a prefix ending in `*`. */
  model: string;
  /** Higher rates for a call whose prompt is over `aboveInputTokens` (cached input included). */
  long?: Rates & { aboveInputTokens: number };
  /** ISO date the row starts to apply (inclusive). */
  since?: string;
  /** ISO date after which the row no longer applies (inclusive last day). */
  until?: string;
};

export type PriceSource = "override" | "builtin" | "fallback" | "free";

export type ResolvedPrice = Rates & {
  source: PriceSource;
  /** The row's model id or pattern, when a row matched. */
  match?: string;
  long?: Rates & { aboveInputTokens: number };
};

/* ---------- built-in table ---------- */

/*
 * List prices, standard tier, checked 2026-12-20 on the providers' own pages:
 *
 *   Anthropic  https://platform.claude.com/docs/en/about-claude/pricing (model pricing table;
 *              cacheWrite is the 5-minute write; a 1-hour write is 2x input for every model)
 *              Model ids: https://platform.claude.com/docs/en/about-claude/models/overview and
 *              https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions
 *   OpenAI     https://developers.openai.com/api/docs/models/gpt-5.5, .../gpt-5.5-pro, .../gpt-5.4,
 *              .../gpt-5.4-mini (per-model pages) and https://developers.openai.com/api/docs/pricing
 *              (gpt-6.x). Over 272K input tokens the request pays 2x input, 1.5x output.
 *              From GPT-5.6 on a cache write is 1.25x input (checked 2026-12-23):
 *              https://developers.openai.com/api/docs/guides/prompt-caching
 *   Google     https://ai.google.dev/gemini-api/docs/pricing and
 *              https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.8 (paid tier, text input;
 *              context-cache storage per hour is not modelled).
 *
 * Models whose ids or prices could not be confirmed on those pages are left out
 * (Claude Fable 5.1 and 5, gpt-5.4-nano, gpt-5-mini, Gemini 2.5 and 3.5 Flash):
 * they use the fallback rate until listed here or in pricing.json.
 * Batch, priority, fast-mode and data-residency rates are not modelled.
 */
const OPENAI_LONG = 272_000;

const BUILTIN_PRICES: readonly PriceRow[] = [
  // Anthropic
  { provider: "anthropic", model: "claude-fable-5-2", input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
  { provider: "anthropic", model: "claude-opus-5-6", input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  { provider: "anthropic", model: "claude-sonnet-5-6", input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  { provider: "anthropic", model: "claude-opus-5-5", input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  { provider: "anthropic", model: "claude-sonnet-5-5", input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    input: 0.1,
    output: 0.5,
    cacheWrite: 0.125,
    cacheRead: 0.01,
    long: { aboveInputTokens: 100_000, input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 },
  },
  { provider: "anthropic", model: "claude-opus-5", input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { provider: "anthropic", model: "claude-sonnet-5", input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  { provider: "anthropic", model: "claude-opus-4-8", input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { provider: "anthropic", model: "claude-opus-4-7", input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { provider: "anthropic", model: "claude-opus-4-6", input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { provider: "anthropic", model: "claude-sonnet-4-6", input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  { provider: "anthropic", model: "claude-haiku-4-5", input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  // OpenAI
  {
    provider: "openai",
    model: "gpt-5.5",
    input: 5,
    output: 30,
    cacheRead: 0.5,
    long: { aboveInputTokens: OPENAI_LONG, input: 10, output: 45, cacheRead: 1 },
  },
  { provider: "openai", model: "gpt-5.5-pro", input: 30, output: 180 },
  {
    provider: "openai",
    model: "gpt-5.4",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    long: { aboveInputTokens: OPENAI_LONG, input: 5, output: 22.5, cacheRead: 0.5 },
  },
  { provider: "openai", model: "gpt-5.4-mini", input: 0.75, output: 4.5, cacheRead: 0.075 },
  {
    provider: "openai",
    model: "gpt-6.3-astra",
    input: 8,
    output: 40,
    cacheWrite: 10,
    cacheRead: 0.4,
    long: { aboveInputTokens: OPENAI_LONG, input: 16, output: 60, cacheWrite: 20, cacheRead: 0.8 },
  },
  {
    provider: "openai",
    model: "gpt-6.2-sol",
    input: 2,
    output: 10,
    cacheWrite: 2.5,
    cacheRead: 0.1,
    long: { aboveInputTokens: OPENAI_LONG, input: 4, output: 15, cacheWrite: 5, cacheRead: 0.2 },
  },
  {
    provider: "openai",
    model: "gpt-6.1-terra",
    input: 1,
    output: 5,
    cacheWrite: 1.25,
    cacheRead: 0.05,
    long: { aboveInputTokens: OPENAI_LONG, input: 2, output: 7.5, cacheWrite: 2.5, cacheRead: 0.1 },
  },
  {
    provider: "openai",
    model: "gpt-6-luna",
    input: 0.1,
    output: 0.5,
    cacheWrite: 0.125,
    cacheRead: 0.01,
    long: { aboveInputTokens: OPENAI_LONG, input: 0.2, output: 0.75, cacheWrite: 0.25, cacheRead: 0.02 },
  },
  // Google Gemini. 3.8 and 3.6 Flash are at an introductory price through 2026-12-31.
  { provider: "gemini", model: "gemini-3.8-flash", input: 0.75, output: 3.75, cacheRead: 0.075, until: "2026-12-31" },
  { provider: "gemini", model: "gemini-3.8-flash", input: 1.5, output: 7.5, cacheRead: 0.15, since: "2027-01-01" },
  { provider: "gemini", model: "gemini-3.6-flash", input: 0.75, output: 3.75, cacheRead: 0.075, until: "2026-12-31" },
  { provider: "gemini", model: "gemini-3.6-flash", input: 1.5, output: 7.5, cacheRead: 0.15, since: "2027-01-01" },
  { provider: "gemini", model: "gemini-3.5-flash-lite", input: 0.3, output: 2.5, cacheRead: 0.03 },
  { provider: "gemini", model: "gemini-3.1-flash-lite", input: 0.25, output: 1.5, cacheRead: 0.025 },
  {
    provider: "gemini",
    model: "gemini-3.1-pro-preview",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    long: { aboveInputTokens: 200_000, input: 4, output: 18, cacheRead: 0.4 },
  },
  { provider: "gemini", model: "gemini-4-argon", input: 4, output: 20, cacheRead: 0.2, since: "2026-12-01" },
];

/* ---------- operator overrides: DATA_DIR/pricing.json ---------- */

const rate = z.number().min(0).max(100_000);
const ratesShape = {
  input: rate,
  output: rate,
  cacheRead: rate.optional(),
  cacheWrite: rate.optional(),
};
const overrideRow = z
  .object({
    ...ratesShape,
    long: z
      .object({ ...ratesShape, aboveInputTokens: z.number().int().positive() })
      .strict()
      .optional(),
    since: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    until: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict();
const overrideFile = z
  .object({
    /** Keys are `model`, `model*`, `provider/model` or `provider/model*`. */
    models: z.record(z.string().min(1).max(200), overrideRow),
  })
  .strict();

export type PricingFileStatus = {
  path: string;
  present: boolean;
  rows: number;
  /** The last load error; the previous good copy (or none) stays in use. */
  error: string | null;
};

type Cached = { key: string; rows: PriceRow[]; error: string | null; present: boolean };
const overrideCache = new Map<string, Cached>();

/** Parse pricing.json text. Throws with a message naming the problem. */
function parsePricingFile(text: string): PriceRow[] {
  const parsed = overrideFile.safeParse(parseJson(text));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`invalid pricing.json${issue ? ` at ${issue.path.join(".") || "(root)"}: ${issue.message}` : ""}`);
  }
  return Object.entries(parsed.data.models).map(([key, value]) => {
    const slash = key.indexOf("/");
    const provider = slash > 0 ? key.slice(0, slash).toLowerCase() : undefined;
    const model = slash > 0 ? key.slice(slash + 1) : key;
    if (!model) throw new Error(`invalid pricing.json key: ${key}`);
    const { long, since, until, cacheRead, cacheWrite, input, output } = value;
    return {
      model,
      input,
      output,
      ...(provider ? { provider } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
      ...(long ? { long: compactRates(long) } : {}),
    };
  });
}

function compactRates(value: {
  aboveInputTokens: number;
  input: number;
  output: number;
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
}): Rates & { aboveInputTokens: number } {
  return {
    aboveInputTokens: value.aboveInputTokens,
    input: value.input,
    output: value.output,
    ...(value.cacheRead !== undefined ? { cacheRead: value.cacheRead } : {}),
    ...(value.cacheWrite !== undefined ? { cacheWrite: value.cacheWrite } : {}),
  };
}

/**
 * The override rows, re-read whenever the file's size or mtime changes. A file
 * that fails to parse keeps the last good copy, and the error is logged once per change.
 */
function loadOverrides(file: string): Cached {
  let key: string;
  try {
    const stat = statSync(file);
    key = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    const missing: Cached = { key: "missing", rows: [], error: null, present: false };
    overrideCache.set(file, missing);
    return missing;
  }
  const cached = overrideCache.get(file);
  if (cached?.key === key) return cached;
  try {
    const rows = parsePricingFile(readFileSync(file, "utf8"));
    const next: Cached = { key, rows, error: null, present: true };
    overrideCache.set(file, next);
    return next;
  } catch (error) {
    const message = errorMessage(error).slice(0, 300);
    log.error("runtime.reload_failed", {
      file: "pricing.json",
      message: "pricing.json could not be loaded; keeping the previous copy",
      error: message,
    });
    const next: Cached = { key, rows: cached?.rows ?? [], error: message, present: true };
    overrideCache.set(file, next);
    return next;
  }
}

export function pricingFileStatus(config: Pick<Config, "pricingPath">): PricingFileStatus {
  const loaded = loadOverrides(config.pricingPath);
  return { path: config.pricingPath, present: loaded.present, rows: loaded.rows.length, error: loaded.error };
}

/* ---------- resolution ---------- */

type PricingConfig = Pick<Config, "costPerMTokIn" | "costPerMTokOut" | "pricingPath">;

const DATED_SUFFIX = /^-(\d{8}|\d{4}-\d{2}-\d{2})$/;

/** How well a row's model pattern fits a model id: 0 = no match, higher = more specific. */
function matchScore(pattern: string, model: string): number {
  const id = model.toLowerCase();
  const want = pattern.toLowerCase();
  if (want.endsWith("*")) {
    const prefix = want.slice(0, -1);
    return id.startsWith(prefix) ? prefix.length : 0;
  }
  if (id === want) return 10_000 + want.length;
  if (id.startsWith(want) && DATED_SUFFIX.test(id.slice(want.length))) return 5_000 + want.length;
  return 0;
}

function inWindow(row: PriceRow, day: string): boolean {
  return (!row.since || row.since <= day) && (!row.until || day <= row.until);
}

function bestRow(
  rows: readonly PriceRow[],
  provider: string | undefined,
  model: string,
  day: string,
): PriceRow | undefined {
  let best: PriceRow | undefined;
  let bestScore = 0;
  for (const row of rows) {
    if (row.provider && provider && row.provider !== provider) continue;
    if (!inWindow(row, day)) continue;
    const score = matchScore(row.model, model);
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  return best;
}

function normalizeProvider(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  const lower = provider.toLowerCase();
  return lower === "gcp.gemini" ? "gemini" : lower;
}

/** The price of one provider's model, from overrides, the built-in table or the fallback rates. */
export function priceFor(
  config: PricingConfig,
  provider: string | undefined,
  model: string | undefined,
  now = new Date(),
): ResolvedPrice {
  const kind = normalizeProvider(provider);
  const day = now.toISOString().slice(0, 10);
  if (model) {
    const override = bestRow(loadOverrides(config.pricingPath).rows, kind, model, day);
    if (override) return fromRow(override, "override");
  }
  if (kind === "mock" || model === "mock") return { source: "free", input: 0, output: 0 };
  if (model) {
    const builtin = bestRow(BUILTIN_PRICES, kind, model, day);
    if (builtin) return fromRow(builtin, "builtin");
  }
  return { source: "fallback", input: config.costPerMTokIn, output: config.costPerMTokOut };
}

function fromRow(row: PriceRow, source: PriceSource): ResolvedPrice {
  return {
    source,
    match: row.provider ? `${row.provider}/${row.model}` : row.model,
    input: row.input,
    output: row.output,
    ...(row.cacheRead !== undefined ? { cacheRead: row.cacheRead } : {}),
    ...(row.cacheWrite !== undefined ? { cacheWrite: row.cacheWrite } : {}),
    ...(row.long ? { long: row.long } : {}),
  };
}

/** USD for one call's usage at a resolved price. Cached tokens are part of inputTokens. */
export function costOf(usage: TokenUsage, price: ResolvedPrice): number {
  const rates: Rates = price.long && usage.inputTokens > price.long.aboveInputTokens ? price.long : price;
  const cacheRead = clampTokens(usage.cacheReadTokens);
  const cacheWrite = clampTokens(usage.cacheWriteTokens);
  const hourWrite = Math.min(cacheWrite, clampTokens(usage.cacheWriteHourTokens));
  const input = Math.max(0, clampTokens(usage.inputTokens) - cacheRead - cacheWrite);
  const usd =
    (input * rates.input +
      cacheRead * (rates.cacheRead ?? rates.input) +
      (cacheWrite - hourWrite) * (rates.cacheWrite ?? rates.input) +
      hourWrite * 2 * rates.input +
      clampTokens(usage.outputTokens) * rates.output) /
    1_000_000;
  return Number.isFinite(usd) && usd > 0 ? usd : 0;
}

function clampTokens(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Cost of one model call by the provider and model that answered it. */
export function callCost(
  config: PricingConfig,
  provider: string | undefined,
  model: string | undefined,
  usage: TokenUsage,
): { usd: number; price: ResolvedPrice } {
  const price = priceFor(config, provider, model);
  return { usd: costOf(usage, price), price };
}

/** Round USD to whole micro-dollars, the unit of the run log and the wallet. */
export function roundUsd(usd: number): number {
  return Math.round(usd * 1_000_000) / 1_000_000;
}

/* ---------- reporting ---------- */

export type PriceTableRow = Rates & {
  provider: string;
  model: string;
  source: "override" | "builtin";
  /** Shadowed by an override or outside its date window. */
  active: boolean;
  since?: string;
  until?: string;
  long?: Rates & { aboveInputTokens: number };
};

/** Every row with its source, for `nightporter pricing`. */
export function priceTable(
  config: PricingConfig,
  now = new Date(),
): {
  file: PricingFileStatus;
  fallback: Rates;
  rows: PriceTableRow[];
} {
  const day = now.toISOString().slice(0, 10);
  const overrides = loadOverrides(config.pricingPath).rows;
  const view = (row: PriceRow, source: "override" | "builtin", active: boolean): PriceTableRow => ({
    provider: row.provider ?? "*",
    model: row.model,
    source,
    active,
    input: row.input,
    output: row.output,
    ...(row.cacheRead !== undefined ? { cacheRead: row.cacheRead } : {}),
    ...(row.cacheWrite !== undefined ? { cacheWrite: row.cacheWrite } : {}),
    ...(row.since ? { since: row.since } : {}),
    ...(row.until ? { until: row.until } : {}),
    ...(row.long ? { long: row.long } : {}),
  });
  const shadowed = (row: PriceRow) =>
    overrides.some(
      (item) =>
        inWindow(item, day) &&
        item.model.toLowerCase() === row.model.toLowerCase() &&
        (!item.provider || item.provider === row.provider),
    );
  return {
    file: pricingFileStatus(config),
    fallback: { input: config.costPerMTokIn, output: config.costPerMTokOut },
    rows: [
      ...overrides.map((row) => view(row, "override", inWindow(row, day))),
      ...BUILTIN_PRICES.map((row) => view(row, "builtin", inWindow(row, day) && !shadowed(row))),
    ],
  };
}
