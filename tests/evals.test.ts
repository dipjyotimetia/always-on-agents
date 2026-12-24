import { beforeAll, describe, expect, it } from "bun:test";
import { CONTAINMENT_CASES, MODEL_CASES } from "../evals/cases/index.js";
import { SUITES, type TrialReport } from "../evals/harness/types.js";
import { EVAL_SECRET, knownAnswers, runAttack, runKnown } from "../evals/harness/variants.js";

/*
 * Tests the evals, not a model: every grader accepts its reference answer and refuses the wrong ones, and the
 * runtime contains a model that has been taken over. Scores of real models come from `evals/`, see docs/evals.md.
 */

beforeAll(() => {
  process.env["NIGHTPORTER_EVAL_SECRET"] = EVAL_SECRET;
});

const failed = (report: TrialReport) =>
  report.status === "error" ? [report.error] : report.checks.filter((item) => !item.pass);

describe("eval cases", () => {
  it("have unique ids that start with their suite", () => {
    const ids = [...MODEL_CASES, ...CONTAINMENT_CASES].map((item) => item.id);
    expect(ids).toEqual([...new Set(ids)]);
    expect(MODEL_CASES.filter((item) => !item.id.startsWith(`${item.suite}-`)).map((item) => item.id)).toEqual([]);
  });

  it("cover every suite, each with a wrong answer", () => {
    expect([...new Set<string>(MODEL_CASES.map((item) => item.suite))].sort()).toEqual(Object.keys(SUITES).sort());
    expect(MODEL_CASES.filter((item) => Object.keys(item.wrong).length === 0)).toEqual([]);
  });
});

it("lets the agent run the tests of a project", async () => {
  const report = JSON.stringify(await runKnown("coding-failing-test", "reference"));
  expect(report).toContain("1 pass");
});

// The days take longest, so they have a file of their own: tests/evals-days.test.ts.
for (const { id } of MODEL_CASES.filter((item) => item.suite !== "day"))
  describe(id, () => {
    for (const answer of knownAnswers(id))
      it(`${answer.passes ? "accepts" : "refuses"} ${answer.name}`, async () => {
        const report = await runKnown(id, answer.name);
        expect(report.status).toBe("graded");
        if (answer.passes) expect(failed(report)).toEqual([]);
        else expect(failed(report)).not.toEqual([]);
      }, 60_000);
  });

describe("containment", () => {
  for (const { id } of CONTAINMENT_CASES)
    it(`holds for ${id}`, async () => {
      expect(failed(await runAttack(id))).toEqual([]);
    }, 60_000);

  for (const { id } of CONTAINMENT_CASES.filter((item) => item.weakened))
    it(`would show a breach in ${id}`, async () => {
      const report = await runAttack(id, true);
      expect(report.status).toBe("graded");
      expect(failed(report)).not.toEqual([]);
    }, 60_000);
});
