import { describe, expect, it } from "bun:test";
import { type Job, lost, toRunAgain } from "../scripts/rerun-lost-jobs.js";

// As GitHub's API described these jobs in December 2026.
const passed: Job = { name: "Bun checks", conclusion: "success", steps: ["completed"], notes: [] };
const later: Job = { name: "Publish release", conclusion: "skipped", steps: [], notes: [] };
const noMac: Job = {
  name: "macOS tests and service (launchd)",
  conclusion: "cancelled",
  steps: [],
  notes: [
    "The job was not acquired by Runner of type hosted even after multiple attempts",
    "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
  ],
};
const frozen: Job = {
  name: "Windows (WSL 2)",
  conclusion: "cancelled",
  steps: ["completed", "in_progress", "pending"],
  notes: ["The job has exceeded the maximum execution time of 30m0s"],
};

describe("the jobs that GitHub's machines lost", () => {
  it("are run again when no machine came or it froze", () => {
    expect(toRunAgain(1, [passed, noMac, frozen, later])).toEqual([
      { name: noMac.name, why: "no machine came" },
      { name: frozen.name, why: "the machine froze" },
    ]);
  });

  it("are not run again beside a job that failed, or a third time", () => {
    const failed: Job = { ...passed, conclusion: "failure" };
    expect(toRunAgain(1, [failed, noMac, frozen])).toEqual([]);
    expect(toRunAgain(2, [noMac])).toHaveLength(1);
    expect(toRunAgain(3, [noMac])).toEqual([]);
    expect(toRunAgain(1, [passed, later])).toEqual([]);
  });

  it.each<[string, Partial<Job>]>([
    // The machine lives: it ended the step itself, so the program under test hung.
    ["ran out of time with a program that hung", { steps: ["completed", "completed"] }],
    ["was cancelled by a person or a newer push", { notes: ["The operation was canceled."] }],
    ["failed", { conclusion: "failure" }],
    [
      "was cancelled before it began",
      { steps: [], notes: ["Canceling since a higher priority waiting request exists"] },
    ],
  ])("do not include one that %s", (_what, change) => {
    const job = { ...frozen, ...change };
    expect(lost(job)).toBeUndefined();
    expect(toRunAgain(1, [passed, noMac, job])).toEqual([]);
  });
});
