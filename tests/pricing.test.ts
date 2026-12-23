import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { withFallback } from "../src/agent/brains/factory.js";
import type { Brain, BrainInput, BrainOutput } from "../src/agent/types.js";
import type { Config } from "../src/core/config.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { insertEvent } from "../src/inbox/store.js";
import { callCost, costOf, priceFor, pricingFileStatus } from "../src/ops/pricing.js";
import { pricingDoctor } from "../src/ops/pricing-report.js";
import { fundAccount, inboxAccount, parseUsd, walletTotals } from "../src/wallet/ledger.js";

let root: string;
let dataDir: string;
let runtime: Runtime | undefined;

const FALLBACK = { costPerMTokIn: 3, costPerMTokOut: 15 };

function pricing(): Pick<Config, "costPerMTokIn" | "costPerMTokOut" | "pricingPath"> {
  return { ...FALLBACK, pricingPath: path.join(dataDir, "pricing.json") };
}

function writePricing(value: unknown): void {
  writeFileSync(path.join(dataDir, "pricing.json"), typeof value === "string" ? value : JSON.stringify(value));
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-pricing-"));
  dataDir = path.join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(root, "workspace"), { recursive: true });
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("price resolution", () => {
  it("uses the built-in table, dated snapshots and the fallback for unknown models", () => {
    const sonnet = priceFor(pricing(), "anthropic", "claude-sonnet-5-5");
    expect(sonnet).toMatchObject({ source: "builtin", input: 2, output: 10 });
    expect(priceFor(pricing(), "anthropic", "claude-haiku-4-5-20251001")).toMatchObject({
      source: "builtin",
      input: 1,
      output: 5,
    });
    expect(priceFor(pricing(), "openai", "gpt-5.5-2026-04-23")).toMatchObject({
      source: "builtin",
      input: 5,
      output: 30,
    });
    expect(priceFor(pricing(), "anthropic", "claude-opus-5-6")).toMatchObject({
      source: "builtin",
      input: 4,
      output: 20,
    });
    expect(priceFor(pricing(), "anthropic", "claude-sonnet-5-6")).toMatchObject({
      source: "builtin",
      input: 2,
      output: 10,
    });
    // A listed sibling is not borrowed for an unlisted variant.
    expect(priceFor(pricing(), "openai", "gpt-5.4-nano")).toMatchObject({ source: "fallback", input: 3, output: 15 });
    expect(priceFor(pricing(), "openai", "gpt-5.5-pro")).toMatchObject({ source: "builtin", input: 30, output: 180 });
    expect(priceFor(pricing(), "anthropic", "claude-something-new")).toMatchObject({ source: "fallback" });
    expect(priceFor(pricing(), undefined, undefined)).toMatchObject({ source: "fallback" });
    // The provider must agree when both name one.
    expect(priceFor(pricing(), "openai", "claude-sonnet-5-5").source).toBe("fallback");
    // gen_ai provider names are accepted too.
    expect(priceFor(pricing(), "gcp.gemini", "gemini-3.5-flash-lite").source).toBe("builtin");
  });

  it("prices the mock brain at zero", () => {
    expect(priceFor(pricing(), "mock", "mock")).toMatchObject({ source: "free", input: 0, output: 0 });
    expect(callCost(pricing(), "mock", "mock", { inputTokens: 10_000, outputTokens: 10_000 }).usd).toBe(0);
  });

  it("applies date windows, long-context tiers and cache rates", () => {
    expect(priceFor(pricing(), "gemini", "gemini-3.8-flash", new Date("2026-12-20T00:00:00Z")).input).toBe(0.75);
    expect(priceFor(pricing(), "gemini", "gemini-3.8-flash", new Date("2027-01-02T00:00:00Z")).input).toBe(1.5);
    const haiku = priceFor(pricing(), "anthropic", "claude-haiku-5-5");
    expect(costOf({ inputTokens: 100_000, outputTokens: 0 }, haiku)).toBeCloseTo(0.01, 10);
    expect(costOf({ inputTokens: 100_001, outputTokens: 0 }, haiku)).toBeCloseTo((100_001 * 0.5) / 1e6, 10);
    const sonnet = priceFor(pricing(), "anthropic", "claude-sonnet-5-5");
    // 1000 input of which 600 cache reads at $0.10 and 100 cache writes at $2.50; 300 plain at $2.
    expect(
      costOf({ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 600, cacheWriteTokens: 100 }, sonnet),
    ).toBeCloseTo((300 * 2 + 600 * 0.1 + 100 * 2.5) / 1e6, 12);
    // Of 100 written, 60 are kept for an hour, at twice the input price.
    const written = { inputTokens: 100, outputTokens: 0, cacheWriteTokens: 100, cacheWriteHourTokens: 60 };
    expect(costOf(written, sonnet)).toBeCloseTo((40 * 2.5 + 60 * 4) / 1e6, 12);
  });

  it("lets pricing.json override, by prefix and longest match, and keeps the last good copy", () => {
    writePricing({
      models: {
        "anthropic/claude-sonnet-5-5": { input: 1, output: 2 },
        "my-model-*": { input: 7, output: 8 },
        "my-model-large-*": { input: 9, output: 10 },
        mock: { input: 1, output: 1 },
      },
    });
    expect(priceFor(pricing(), "anthropic", "claude-sonnet-5-5")).toMatchObject({
      source: "override",
      input: 1,
      output: 2,
    });
    expect(priceFor(pricing(), "openai", "my-model-small")).toMatchObject({ source: "override", input: 7 });
    expect(priceFor(pricing(), "openai", "my-model-large-2")).toMatchObject({ source: "override", input: 9 });
    expect(priceFor(pricing(), "mock", "mock")).toMatchObject({ source: "override", input: 1 });

    writePricing("{ this is not json, and longer than before so the size changes }");
    expect(priceFor(pricing(), "anthropic", "claude-sonnet-5-5")).toMatchObject({ source: "override", input: 1 });
    expect(pricingFileStatus(pricing()).error).toContain("JSON");

    writePricing({ models: { "claude-sonnet-5-5": { input: -1, output: 2 } }, padding: "x".repeat(50) });
    const status = pricingFileStatus(pricing());
    expect(status.error).toContain("invalid pricing.json");
    expect(priceFor(pricing(), "anthropic", "claude-sonnet-5-5").input).toBe(1);
  });
});

/* ---------- costs through a run ---------- */

const USAGE = { inputTokens: 1000, outputTokens: 100 };
const GPT55 = (1000 * 5 + 100 * 30) / 1e6;
const HAIKU45 = (1000 * 1 + 100 * 5) / 1e6;

function labeled(
  label: { provider: string; model: string },
  complete: (input: BrainInput) => Promise<BrainOutput>,
): Brain {
  return {
    label,
    async complete(input) {
      const output = await complete(input);
      return { ...output, provider: output.provider ?? label.provider, model: output.model ?? label.model };
    },
  };
}

function runtimeConfig(extra: Partial<Config> = {}): Partial<Config> {
  return {
    dataDir,
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    sandbox: "none",
    browser: false,
    compactWithModel: false,
    maxRunsPerDay: 100,
    maxTokensPerDay: 10_000_000,
    maxBudgetUsdPerRun: 2,
    approvalSecret: "pricing-test-secret-0123456789",
    ...FALLBACK,
    ...extra,
  };
}

function runCost(current: Runtime): number | undefined {
  return current.db.query<{ cost_usd: number }, []>("SELECT cost_usd FROM run_log ORDER BY id DESC LIMIT 1").get()
    ?.cost_usd;
}

describe("run costs", () => {
  it("costs a fallback run at the model that answered, in run_log and the wallet", async () => {
    const primary = labeled({ provider: "anthropic", model: "claude-sonnet-5-5" }, async () => {
      throw new Error("primary is down");
    });
    const second = labeled({ provider: "openai", model: "gpt-5.5" }, async () => ({
      type: "message",
      content: "",
      usage: USAGE,
    }));
    runtime = createRuntime({
      config: runtimeConfig(),
      brain: withFallback([primary, second]),
      deliver: async () => {},
    });
    fundAccount(runtime.db, {
      accountId: inboxAccount("default"),
      amount: parseUsd("5"),
      idempotencyKey: "seed",
      reason: "seed",
      actor: "operator",
    });
    insertEvent(runtime.db, {
      source: "cli",
      sourceId: "fallback",
      sessionKey: "cli:fallback",
      payload: { text: "hi" },
    });
    await runtime.runOnce();
    expect(runCost(runtime)).toBeCloseTo(GPT55, 6);
    const totals = walletTotals(runtime.db, inboxAccount("default"));
    expect(totals.spentMicros).toBe(Math.round(GPT55 * 1e6));
    expect(totals.heldMicros).toBe(0);
  });

  it("costs a subagent at its own model and sums it into the run", async () => {
    let mainTurn = 0;
    const brain = labeled({ provider: "openai", model: "gpt-5.5" }, async (input) => {
      const system = input.messages.find((message) => message.role === "system")?.content ?? "";
      if (system.includes("You are a subagent")) {
        return { type: "message", content: "report", usage: USAGE, provider: "anthropic", model: "claude-haiku-4-5" };
      }
      mainTurn += 1;
      if (mainTurn === 1) {
        return {
          type: "tool_calls",
          toolCalls: [{ id: "d1", name: "delegate", arguments: { tasks: [{ goal: "look" }] } }],
          usage: USAGE,
        };
      }
      return { type: "message", content: "", usage: USAGE };
    });
    runtime = createRuntime({ config: runtimeConfig(), brain, deliver: async () => {} });
    insertEvent(runtime.db, { source: "cli", sourceId: "sub", sessionKey: "cli:sub", payload: { text: "hi" } });
    await runtime.runOnce();
    expect(runCost(runtime)).toBeCloseTo(2 * GPT55 + HAIKU45, 6);
  });

  it("costs a model with no listed price at the fallback rate, and doctor says so", async () => {
    const brain = labeled({ provider: "openai", model: "gpt-unlisted" }, async () => ({
      type: "message",
      content: "",
      usage: USAGE,
    }));
    runtime = createRuntime({ config: runtimeConfig(), brain, deliver: async () => {} });
    insertEvent(runtime.db, { source: "cli", sourceId: "unknown", sessionKey: "cli:unknown", payload: { text: "hi" } });
    await runtime.runOnce();
    expect(runCost(runtime)).toBeCloseTo((1000 * 3 + 100 * 15) / 1e6, 6);

    const doctor = pricingDoctor({
      ...runtime.config,
      brain: "openai",
      openaiApiKey: "sk-test",
      openaiModel: "gpt-unlisted",
    });
    expect(doctor.warnings.some((warning) => warning.includes("gpt-unlisted"))).toBe(true);
    expect(doctor.models.find((item) => item.use === "primary")?.source).toBe("fallback");
  });

  it("charges nothing for the mock brain", async () => {
    runtime = createRuntime({ config: runtimeConfig(), deliver: async () => {} });
    insertEvent(runtime.db, { source: "cli", sourceId: "mock", sessionKey: "cli:mock", payload: { text: "hi" } });
    await runtime.runOnce();
    expect(runCost(runtime)).toBe(0);
  });
});
