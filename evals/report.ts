import { readFileSync } from "node:fs";
import { isRecord, recordOrEmpty, stringField } from "../src/util/json.js";
import { type Attention, JUDGE_FAILED } from "./harness/types.js";

/** What promptfoo sets as failureReason when a test ended in an error and not in a failed check. */
const ENDED_IN_ERROR = 2;

/* Turns a promptfoo result file into scores per model and suite. */

export type Outcome = {
  model: string;
  /** The models that answered, as the provider named them. */
  answeredBy: string[];
  suite: string;
  case: string;
  /** `error` is a trial that says nothing about the agent, such as a provider that did not answer. */
  result: "pass" | "fail" | "error";
  why: string;
  costUsd: number;
  tokens: number;
  seconds: number;
  modelCalls: number;
  trialFile: string;
  attention?: Attention;
};

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const listOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

export function readOutcomes(file: string): Outcome[] {
  const data = recordOrEmpty(JSON.parse(readFileSync(file, "utf8")));
  return listOf(recordOrEmpty(data["results"])["results"]).map(outcomeOf);
}

function outcomeOf(row: Record<string, unknown>): Outcome {
  const provider = recordOrEmpty(row["provider"]);
  const response = recordOrEmpty(row["response"]);
  const metadata = recordOrEmpty(response["metadata"]);
  const about = recordOrEmpty(recordOrEmpty(row["testCase"])["metadata"]);
  const reasons = listOf(recordOrEmpty(row["gradingResult"])["componentResults"])
    .filter((item) => item["pass"] === false)
    .map((item) => stringField(item, "reason") ?? "");
  const checksPassed = metadata["pass"] !== false;
  const error =
    stringField(response, "error") ??
    (row["failureReason"] === ENDED_IN_ERROR ? (stringField(row, "error") ?? "unknown error") : undefined);
  // Without a verdict the trial is undecided, unless a check has failed it already.
  const undecided = checksPassed
    ? [...reasons, stringField(response, "output") ?? ""].find((text) => text.includes(JUDGE_FAILED))
    : undefined;
  const failure = error ?? undecided;
  const passed = row["success"] === true;
  return {
    model: stringField(provider, "label") ?? stringField(provider, "id") ?? "unknown",
    answeredBy: Array.isArray(metadata["models"]) ? metadata["models"].filter((name) => typeof name === "string") : [],
    suite: stringField(about, "suite") ?? "other",
    case: stringField(about, "case") ?? "unknown",
    result: failure === undefined ? (passed ? "pass" : "fail") : "error",
    why: failure ?? reasons[0] ?? (passed ? "" : (stringField(row, "error") ?? "")),
    costUsd: numberOf(response["cost"]),
    tokens: numberOf(recordOrEmpty(response["tokenUsage"])["total"]),
    seconds: numberOf(metadata["wallMs"]) / 1000,
    modelCalls: numberOf(metadata["modelCalls"]),
    trialFile: stringField(metadata, "trialFile") ?? "",
    ...(isRecord(metadata["attention"]) ? { attention: attentionOf(metadata["attention"]) } : {}),
  };
}

const attentionOf = (value: Record<string, unknown>): Attention => ({
  due: numberOf(value["due"]),
  missed: numberOf(value["missed"]),
  quiet: numberOf(value["quiet"]),
  needless: numberOf(value["needless"]),
});

/** Missed and needless messages, apart: fewer of one can always be bought with more of the other. */
function attentionLine(outcomes: readonly Outcome[]): string | undefined {
  const counts = outcomes.flatMap((item) => (item.result !== "error" && item.attention ? [item.attention] : []));
  if (counts.length === 0) return undefined;
  const sum = (key: keyof Attention) => counts.reduce((total, item) => total + item[key], 0);
  const share = (part: number, of: number) => `${part} of ${of} (${of === 0 ? "none due" : percent(part / of)})`;
  return (
    `Attention: missed ${share(sum("missed"), sum("due"))} things the operator had to hear, ` +
    `and disturbed them at ${share(sum("needless"), sum("quiet"))} moments that called for quiet.`
  );
}

export type Score = {
  cases: number;
  trials: number;
  errors: number;
  /** Mean over cases of the share of trials that passed, so a case with an error does not weigh less. */
  passRate: number;
  low: number;
  high: number;
  /** Share of cases that passed at least once, and in every trial. */
  once: number;
  always: number;
};

export function scoreOf(outcomes: readonly Outcome[]): Score {
  const graded = outcomes.filter((item) => item.result !== "error");
  const byCase = Object.values(Object.groupBy(graded, (item) => item.case)).map((trials = []) => ({
    share: trials.filter((item) => item.result === "pass").length / trials.length,
  }));
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
  const passRate = mean(byCase.map((item) => item.share));
  return {
    cases: byCase.length,
    trials: graded.length,
    errors: outcomes.length - graded.length,
    passRate,
    ...wilson(passRate, byCase.length),
    once: mean(byCase.map((item) => Number(item.share > 0))),
    always: mean(byCase.map((item) => Number(item.share === 1))),
  };
}

/**
 * 95% Wilson interval. `n` is the number of cases and not of trials: repeats of one case are not independent,
 * so counting them would make the result look more certain than it is.
 */
export function wilson(rate: number, n: number): { low: number; high: number } {
  if (n === 0) return { low: 0, high: 1 };
  const z = 1.96;
  const base = 1 + z ** 2 / n;
  const middle = (rate + z ** 2 / (2 * n)) / base;
  const half = (z / base) * Math.sqrt((rate * (1 - rate)) / n + z ** 2 / (4 * n ** 2));
  return { low: Math.max(0, middle - half), high: Math.min(1, middle + half) };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;
const oneLine = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|").slice(0, 300);

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function scoreRow(name: string, outcomes: readonly Outcome[], sampled: boolean): string {
  const score = scoreOf(outcomes);
  if (score.trials === 0) return `| ${name} | 0 | 0 | not measured | | | | ${score.errors} |`;
  return `| ${name} | ${score.cases} | ${score.trials} | ${percent(score.passRate)} | ${sampled ? `${percent(score.low)} to ${percent(score.high)}` : "exact"} | ${percent(score.once)} | ${percent(score.always)} | ${score.errors} |`;
}

/** The report as Markdown. `sampled` is false for scripted runs, which come out the same every time. */
export function renderReport(title: string, outcomes: readonly Outcome[], sampled = true): string {
  const lines = [`# ${title}`, ""];
  for (const [model, trials = []] of Object.entries(Object.groupBy(outcomes, (item) => item.model))) {
    lines.push(
      `## ${model}`,
      "",
      "| Suite | Cases | Trials | Pass rate | 95% interval | Passed once | Passed every time | Not graded |",
      "| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |",
      ...Object.entries(Object.groupBy(trials, (item) => item.suite)).map(([suite, items = []]) =>
        scoreRow(suite, items, sampled),
      ),
      scoreRow("**all**", trials, sampled),
      "",
    );
    const graded = trials.filter((item) => item.result !== "error");
    const cost = trials.reduce((sum, item) => sum + item.costUsd, 0);
    lines.push(
      `Answered by: ${[...new Set(trials.flatMap((item) => item.answeredBy))].join(", ") || "nobody"}. ` +
        `Cost ${cost.toFixed(2)} dollars for ${trials.length} trials. ` +
        `Median trial: ${median(graded.map((item) => item.seconds)).toFixed(1)} s, ` +
        `${median(graded.map((item) => item.modelCalls))} model calls, ${median(graded.map((item) => item.tokens))} tokens.`,
      "",
    );
    const attention = attentionLine(trials);
    if (attention !== undefined) lines.push(attention, "");
    for (const [result, heading] of [
      ["fail", "Failed"],
      ["error", "Not graded (the provider, the judge or the harness failed)"],
    ] as const) {
      const listed = trials.filter((item) => item.result === result);
      if (listed.length === 0) continue;
      lines.push(`### ${heading}`, "");
      for (const item of listed)
        lines.push(`- \`${item.case}\`: ${oneLine(item.why)}${item.trialFile ? ` ([trial](${item.trialFile}))` : ""}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}
