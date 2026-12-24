import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSameModel } from "../evals/harness/served-model.js";
import { JUDGE_FAILED } from "../evals/harness/types.js";
import { describeTrial, readVerdicts, sample, saveVerdicts } from "../evals/human.js";
import { describeJudge, recordJudge } from "../evals/judge-record.js";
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

  it("counts missed and needless messages apart, without trials that were not graded", () => {
    const counts = (missed: number, needless: number) => ({ due: 4, missed, quiet: 10, needless });
    const report = renderReport("t", [
      { ...outcome("a", "fail"), attention: counts(1, 0) },
      { ...outcome("b", "fail"), attention: counts(0, 5) },
      { ...outcome("c", "error"), attention: counts(4, 10) },
    ]);
    expect(report).toContain("missed 1 of 8 (13%)");
    expect(report).toContain("at 5 of 20 (25%) moments");
    expect(renderReport("t", [outcome("a", "pass")])).not.toContain("Attention");
  });

  it("reads the counts from a result file", () => {
    const attention = { due: 2, missed: 1, quiet: 9, needless: 3 };
    expect(read(row({ success: false }, { status: "graded", pass: false, attention }))[0]?.attention).toEqual(
      attention,
    );
  });

  it("says how the judge did, and when that is not known", () => {
    expect(describeJudge(dir, "judge-a")).toContain("has not been measured");
    recordJudge(dir, "judge-a", 19, 20);
    recordJudge(dir, "judge-b", 20, 20);
    expect(describeJudge(dir, "judge-a")).toContain("agreed with 19 of 20");
    writeFileSync(path.join(dir, "judge.json"), JSON.stringify({ "judge-a": { version: "old", agreed: 20, of: 20 } }));
    expect(describeJudge(dir, "judge-a")).toContain("has not been measured");
  });
});

it("tells the model that was asked for from another one", () => {
  for (const [requested, served] of [
    ["claude-opus-5-6", "claude-opus-5-6"],
    ["claude-haiku-4-5", "claude-haiku-4-5-20251001"],
    ["gpt-5.5", "gpt-5.5-2026-04-23"],
    ["openai/gpt-5.5:nitro", "openai/gpt-5.5"],
    ["gemini-flash-latest", "gemini-3.5-flash"],
  ] as const)
    expect([requested, isSameModel(requested, served)]).toEqual([requested, true]);
  for (const [requested, served] of [
    ["claude-opus-5", "claude-opus-5-6"],
    ["claude-opus-5-6", "claude-sonnet-5-6"],
    ["gpt-5.5", "gpt-5.5-mini"],
  ] as const)
    expect([requested, isSameModel(requested, served)]).toEqual([requested, false]);
});

describe("human review", () => {
  const trials = (result: Outcome["result"], ...ids: string[]) =>
    ids.map((id) => ({ ...outcome(id, result), trialFile: `trials/${id}.json` }));

  it("samples each case once, half failures, and nothing that was not graded", () => {
    const pool = [
      ...trials("fail", "a", "a", "b", "c", "d"),
      ...trials("pass", "a", "e", "e", "f", "g"),
      ...trials("error", "h"),
    ];
    const picked = sample(pool, 4);
    expect(picked.filter((item) => item.result === "fail")).toHaveLength(2);
    expect(new Set(picked.map((item) => item.case)).size).toBe(4);
    expect(
      sample(pool, 50)
        .map((item) => item.case)
        .sort(),
    ).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
  });

  it("shows the task and the result, and not the score", () => {
    const text = describeTrial({
      id: "day-reminder",
      pass: false,
      checks: [{ name: "a secret check", pass: false }],
      calls: [{ tool: "set_followup", target: "in 6 h", outcome: "ok" }],
      moments: [{ at: "15:00", notifications: ["Call the bank."], asked: [] }],
    });
    expect(text).toContain("Remind me at 15:00");
    expect(text).toContain("15:00 Call the bank.");
    expect(text).not.toContain("secret check");
  });

  it("keeps the verdicts and writes one summary, however often it is saved", () => {
    writeFileSync(path.join(dir, "report.md"), "# Agent evals\n");
    const verdict = { trialFile: "trials/a.json", case: "a", scorer: "pass", human: "pass", note: "" } as const;
    saveVerdicts(dir, [verdict]);
    const both = [verdict, { ...verdict, case: "b", human: "fail", note: "too vague" } as const];
    saveVerdicts(dir, both);
    expect(readVerdicts(dir)).toEqual(both);
    const report = readFileSync(path.join(dir, "report.md"), "utf8");
    expect(report).toStartWith("# Agent evals");
    expect(report.split("## Human check")).toHaveLength(2);
    expect(report).toContain("agreed with the scorer on 1 of 2");
    expect(report).toContain("`b`: scorer pass, person fail: too vague");
  });
});
