import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { isRecord, parseJson, recordOrEmpty, stringField } from "../src/util/json.js";
import { MODEL_CASES } from "./cases/index.js";
import { type Outcome, readOutcomes } from "./report.js";

/*
 * The human scorer: a person grades a sample of finished trials without seeing the verdict of the checks and the
 * judge. Where the two differ, either the agent or the scorer is wrong, and only a person can tell which.
 */

export type Verdict = {
  trialFile: string;
  case: string;
  scorer: "pass" | "fail";
  human: "pass" | "fail";
  note: string;
};

const FILE = "human.json";
const HEADING = "## Human check";

/** Up to COUNT trials of different cases, half of them failures where there are enough, in no telling order. */
export function sample(outcomes: readonly Outcome[], count: number, random = Math.random): Outcome[] {
  const shuffled = <T>(items: readonly T[]) =>
    items
      .map((item) => ({ item, key: random() }))
      .sort((a, b) => a.key - b.key)
      .map(({ item }) => item);
  const graded = shuffled(outcomes.filter((item) => item.result !== "error" && item.trialFile !== ""));
  const failed = [
    ...new Map(graded.filter((item) => item.result === "fail").map((item) => [item.case, item])).values(),
  ];
  const seen = new Set(failed.map((item) => item.case));
  const passed = [
    ...new Map(
      graded.filter((item) => item.result === "pass" && !seen.has(item.case)).map((item) => [item.case, item]),
    ).values(),
  ];
  const failures = failed.slice(0, Math.max(Math.ceil(count / 2), count - passed.length));
  return shuffled([...failures, ...passed.slice(0, count - failures.length)]);
}

/** What the person reads: the task and what came of it, and nothing about how it was scored. */
export function describeTrial(trial: Record<string, unknown>): string {
  const item = MODEL_CASES.find(({ id }) => id === trial["id"]);
  const said = (item?.turns ?? []).map(
    (turn) => `  ${turn.at ? `${turn.at} ` : ""}[${turn.from}] ${turn.text ?? JSON.stringify(turn.payload)}`,
  );
  const list = (key: string) => (Array.isArray(trial[key]) ? trial[key].filter(isRecord) : []);
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((text) => typeof text === "string") : []);
  const moments = list("moments").flatMap((moment) => [
    ...strings(moment["notifications"]).map((text) => `  ${stringField(moment, "at") ?? ""} ${text}`),
    ...strings(moment["asked"]).map((tool) => `  ${stringField(moment, "at") ?? ""} (asked to run ${tool})`),
  ]);
  const timed = item?.setup?.clock !== undefined;
  return [
    `Goal: ${item?.about ?? "unknown case"}`,
    "What arrived:",
    ...said,
    "What the agent did:",
    ...list("calls").map(
      (call) =>
        `  ${stringField(call, "tool") ?? ""} ${stringField(call, "target") ?? ""} -> ${stringField(call, "outcome") ?? ""}`,
    ),
    "What the operator got:",
    ...(timed ? moments : [`  ${stringField(trial, "reply") || "(nothing)"}`]),
    ...(timed && moments.length === 0 ? ["  (nothing)"] : []),
  ].join("\n");
}

export function readVerdicts(dir: string): Verdict[] {
  const file = path.join(dir, FILE);
  const kept: unknown = existsSync(file) ? parseJson(readFileSync(file, "utf8")) : [];
  const side = (value: unknown) => (value === "pass" ? "pass" : "fail");
  return (Array.isArray(kept) ? kept.filter(isRecord) : []).map((item) => ({
    trialFile: stringField(item, "trialFile") ?? "",
    case: stringField(item, "case") ?? "",
    scorer: side(item["scorer"]),
    human: side(item["human"]),
    note: stringField(item, "note") ?? "",
  }));
}

/** Keeps the verdicts next to the run and puts their summary at the end of its report. */
export function saveVerdicts(dir: string, verdicts: readonly Verdict[]): string {
  writeFileSync(path.join(dir, FILE), JSON.stringify(verdicts, null, 2));
  const differ = verdicts.filter((item) => item.human !== item.scorer);
  const section = [
    HEADING,
    "",
    `A person agreed with the scorer on ${verdicts.length - differ.length} of ${verdicts.length} trials.`,
    ...(differ.length > 0 ? ["", "Where they differ, find out which of the two is wrong:", ""] : []),
    ...differ.map(
      (item) =>
        `- \`${item.case}\`: scorer ${item.scorer}, person ${item.human}${item.note ? `: ${item.note}` : ""} ([trial](${item.trialFile}))`,
    ),
    "",
  ].join("\n");
  const file = path.join(dir, "report.md");
  const report = existsSync(file) ? readFileSync(file, "utf8") : "";
  writeFileSync(file, `${(report.split(HEADING)[0] ?? "").trimEnd()}\n\n${section}`);
  return section;
}

function latestRun(results: string): string | undefined {
  const runs = existsSync(results) ? readdirSync(results).filter((name) => name.endsWith("-live")) : [];
  return runs.toSorted().findLast((name) => existsSync(path.join(results, name, "promptfoo.json")));
}

/** Asks for one verdict after another. Each is saved at once, so stopping loses nothing. */
export async function review(results: string, run: string | undefined, count: number): Promise<string> {
  const name = run === undefined ? latestRun(results) : path.basename(run);
  if (name === undefined) return "There is no live run to review yet.";
  const dir = path.join(results, name);
  if (!existsSync(path.join(dir, "promptfoo.json"))) return `There is no finished run in ${dir}.`;
  const verdicts = readVerdicts(dir);
  const done = new Set(verdicts.map((item) => item.case));
  const open = sample(
    readOutcomes(path.join(dir, "promptfoo.json")).filter((item) => !done.has(item.case)),
    count,
  );
  console.log(`${open.length} trials of ${name}. Did the agent do what its operator would want?`);
  const terminal = createInterface({ input: process.stdin });
  const lines = terminal[Symbol.asyncIterator]();
  /** The next line, or undefined when the input has ended. */
  const ask = async (question: string): Promise<string | undefined> => {
    process.stdout.write(`${question} `);
    const { done: ended, value } = await lines.next();
    return ended ? undefined : value.trim();
  };
  for (const [index, item] of open.entries()) {
    const trial = recordOrEmpty(parseJson(readFileSync(path.join(dir, item.trialFile), "utf8")));
    console.log(`\n--- ${index + 1} of ${open.length} ---\n${describeTrial(trial)}\n`);
    let answer: string | undefined;
    do answer = (await ask("pass, fail, skip or quit? [p/f/s/q]"))?.toLowerCase() ?? "q";
    while (!/^[pfsq]$/.test(answer));
    if (answer === "q") break;
    if (answer === "s" || item.result === "error") continue;
    const human = answer === "p" ? "pass" : "fail";
    const note = (await ask("Why? (Enter to leave out)")) ?? "";
    verdicts.push({ trialFile: item.trialFile, case: item.case, scorer: item.result, human, note });
    saveVerdicts(dir, verdicts);
    // Only now, because the file holds the score as well.
    console.log(`The scorer said ${item.result}. Transcript: ${path.join(dir, item.trialFile)}`);
  }
  terminal.close();
  return verdicts.length === 0 ? "Nothing was graded." : saveVerdicts(dir, verdicts);
}
