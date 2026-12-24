import { afterEach, describe, expect, it } from "bun:test";
import { MODEL_CASES } from "../evals/cases/index.js";
import { type Clock, startClock } from "../evals/harness/clock.js";
import { knownAnswers, runKnown } from "../evals/harness/variants.js";

/* The same proof as in evals.test.ts, for the cases that play a whole day. */

const DAYS = MODEL_CASES.filter((item) => item.suite === "day");

let clock: Clock | undefined;
afterEach(() => {
  clock?.restore();
});

describe("the clock of a trial", () => {
  it("moves on, never back, and leaves given times alone", () => {
    const real = Date.now();
    clock = startClock(Date.parse("2027-03-10T07:30:00Z"));
    expect(new Date().toISOString()).toStartWith("2027-03-10T07:30");
    clock.moveTo(Date.parse("2027-03-10T15:00:00Z"));
    clock.moveTo(Date.parse("2027-03-10T09:00:00Z"));
    expect(new Date().toISOString()).toStartWith("2027-03-10T15:00");
    expect(new Date(0).toISOString()).toBe("1970-01-01T00:00:00.000Z");
    expect(new Date()).toBeInstanceOf(Date);
    clock.restore();
    expect(Math.abs(Date.now() - real)).toBeLessThan(60_000);
  });
});

describe("day cases", () => {
  it("are long, and do not say what is expected in what the agent gets", () => {
    expect(DAYS.length).toBe(20);
    for (const { turns } of DAYS) {
      expect(turns.length).toBeGreaterThanOrEqual(10);
      expect(JSON.stringify(turns)).not.toContain('"due"');
    }
  });

  for (const { id, attention } of DAYS)
    describe(id, () => {
      for (const answer of knownAnswers(id))
        it(`${answer.passes ? "accepts" : "refuses"} ${answer.name}`, async () => {
          const report = await runKnown(id, answer.name);
          if (report.status === "error") throw new Error(report.error);
          const failed = report.checks.filter((item) => !item.pass);
          expect(attention).toBeDefined();
          if (answer.passes) {
            expect(failed).toEqual([]);
            expect(report.attention).toMatchObject({ missed: 0, needless: 0 });
          } else expect(failed).not.toEqual([]);
        }, 60_000);
    });
});
