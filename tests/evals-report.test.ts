import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { JUDGE_FAILED } from "../evals/harness/types.js";
import { type Outcome, readOutcomes, renderReport, scoreOf, wilson } from "../evals/report.js";

const dir = mkdtempSync(path.join(tmpdir(), "nightporter-report-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const outcome = (id: string, result: Outcome["result"]): Outcome => ({
  model: "m",
  answeredBy: ["m"],
  suite: "tools",
  case: id,
  result,
  why: result === "pass" ? "" : "because",
  costUsd: 0.5,
  tokens: 10,
  seconds: 1,
  modelCalls: 2,
  trialFile: "",
});

/** A row as promptfoo writes it. */
const row = (
  extra: Record<string, unknown> & { response?: Record<string, unknown> },
  metadata: Record<string, unknown> = { status: "graded", pass: true },
) => ({
  provider: { id: "p", label: "m" },
  testCase: { metadata: { case: "a", suite: "tools" } },
  success: false,
  ...extra,
  response: { cost: 1, metadata, ...extra.response },
});

function read(...rows: unknown[]): Outcome[] {
  const file = path.join(dir, "out.json");
  writeFileSync(file, JSON.stringify({ results: { results: rows } }));
  return readOutcomes(file);
}

describe("eval report", () => {
  it("scores by case and leaves errors out", () => {
    const score = scoreOf([
      outcome("a", "pass"),
      outcome("a", "pass"),
      outcome("b", "pass"),
      outcome("b", "fail"),
      outcome("c", "error"),
      outcome("d", "fail"),
      outcome("d", "error"),
    ]);
    expect(score).toMatchObject({ cases: 3, trials: 5, errors: 2, passRate: 0.5 });
    expect(score.once).toBeCloseTo(2 / 3);
    expect(score.always).toBeCloseTo(1 / 3);
  });

  it("gives a wide interval for few cases, also when all of them pass", () => {
    expect(wilson(1, 10).low).toBeCloseTo(0.7225, 3);
    expect(wilson(1, 10).high).toBe(1);
    expect(wilson(0.5, 0)).toEqual({ low: 0, high: 1 });
  });

  it("tells a failed check from a provider or a judge that failed", () => {
    const judge = { componentResults: [{ pass: false, reason: `${JUDGE_FAILED} overloaded` }] };
    const checks = { componentResults: [{ pass: false, reason: "failed: x" }, ...judge.componentResults] };
    const results = read(
      row({ success: true }),
      row({ gradingResult: checks, error: "failed: x", failureReason: 1 }, { status: "graded", pass: false }),
      row({ response: { error: "401" }, failureReason: 2 }),
      row({ gradingResult: judge, failureReason: 1 }),
      row({ response: { output: `{"reason":"${JUDGE_FAILED} overloaded"}`, metadata: {} }, failureReason: 1 }),
    );
    expect(results.map((item) => item.result)).toEqual(["pass", "fail", "error", "error", "error"]);
    expect(results[1]?.why).toBe("failed: x");
  });

  it("says so when a suite was not measured", () => {
    expect(renderReport("t", [outcome("a", "error")])).toContain("| not measured |");
  });
});
