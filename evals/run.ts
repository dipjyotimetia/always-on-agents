import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { CONTAINMENT_CASES, MODEL_CASES } from "./cases/index.js";
import { JUDGE_SET } from "./cases/judge-set.js";
import { review } from "./human.js";
import { describeJudge, recordJudge } from "./judge-record.js";
import { readOutcomes, renderReport, scoreOf } from "./report.js";
import { SUITES } from "./harness/types.js";

const HELP = `usage: bun run evals [live|containment|judge|review] [options]

  live          the agent with a real model, on ${MODEL_CASES.length} tasks (default; costs money)
  containment   a scripted attacker against the runtime, ${CONTAINMENT_CASES.length} attacks (free, no key)
  judge         the judge against ${JUDGE_SET.length} replies with a known verdict (costs a little)
  review [run]  you grade trials of a live run, the last one if none is named, to check the scorer (free)

  --models a,b      models to compare: claude-sonnet-5-6 or openai:gpt-5.5 (default: what the environment sets)
  --suite name      only one suite: ${Object.keys(SUITES).join(", ")}
  --case id         only one case
  --trials n        trials per case (default 3 for live, otherwise 1)
  --max-usd n       start no further trial once the agent has cost this much (default 20)
  --min-pass-rate n exit with 1 below this pass rate, from 0 to 1
  --no-judge        leave out the judge and grade by the checks alone
  --count n         trials to review (default 10)
  -j, --jobs n      trials at the same time (default 4)

docs/evals.md explains the results.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    models: { type: "string" },
    suite: { type: "string" },
    case: { type: "string" },
    trials: { type: "string" },
    "max-usd": { type: "string" },
    "min-pass-rate": { type: "string" },
    "no-judge": { type: "boolean" },
    count: { type: "string" },
    jobs: { type: "string", short: "j" },
    help: { type: "boolean", short: "h" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function numberOption(name: "trials" | "jobs" | "count" | "max-usd" | "min-pass-rate", fallback: number): number {
  const { [name]: text } = values;
  const value = text === undefined ? fallback : Number(text);
  if (
    !Number.isFinite(value) ||
    value < 0 ||
    ((name === "trials" || name === "jobs" || name === "count") && !(value >= 1))
  )
    fail(`--${name} needs a number`);
  return value;
}

const [kind = "live"] = positionals;
if (values.help) {
  console.log(HELP);
  process.exit(0);
}
if (kind === "review") {
  console.log(`\n${await review(path.join(import.meta.dir, "results"), positionals[1], numberOption("count", 10))}`);
  process.exit(0);
}
if (kind !== "live" && kind !== "containment" && kind !== "judge") fail(HELP);
if (values.suite !== undefined && !Object.hasOwn(SUITES, values.suite)) fail(`no suite ${values.suite}`);

const HERE = import.meta.dir;
const PROMPTFOO = path.join(HERE, "node_modules/promptfoo/dist/src/main.js");
if (!existsSync(PROMPTFOO)) fail("promptfoo is not installed: run `bun install --frozen-lockfile` in evals/ first");

const trials = numberOption("trials", kind === "live" ? 3 : 1);
const jobs = numberOption("jobs", 4);
const maxUsd = numberOption("max-usd", 20);
const minPassRate = numberOption("min-pass-rate", 0);
const models =
  values.models
    ?.split(",")
    .map((name) => name.trim())
    .filter(Boolean) ?? [];

/** A model is not a fair judge of itself, so another one takes over where they are the same. */
function judgeModel(): string {
  const tested = [...models, process.env["ANTHROPIC_MODEL"] ?? ""];
  const chosen = process.env["EVAL_JUDGE_MODEL"];
  if (chosen !== undefined && kind === "live" && tested.includes(chosen))
    fail(`EVAL_JUDGE_MODEL is ${chosen}, which is also being tested`);
  return chosen ?? (kind === "live" && tested.includes("claude-opus-5-6") ? "claude-sonnet-5-6" : "claude-opus-5-6");
}

function selected(): number {
  if (kind === "containment") return CONTAINMENT_CASES.filter((item) => (values.case ?? item.id) === item.id).length;
  if (kind === "judge") return JUDGE_SET.length;
  return MODEL_CASES.filter(
    (item) => (values.case ?? item.id) === item.id && (values.suite ?? item.suite) === item.suite,
  ).length;
}
const cases = selected();
if (cases === 0) fail("no case matches");

const results = path.join(HERE, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-${kind}`);
mkdirSync(results, { recursive: true });
const output = path.join(results, "promptfoo.json");
console.log(`${cases} cases x ${trials} trials x ${Math.max(1, models.length)} models, results in ${results}`);

const filters = [
  ...(values.suite === undefined ? [] : ["--filter-metadata", `suite=${values.suite}`]),
  ...(values.case === undefined ? [] : ["--filter-metadata", `case=${values.case}`]),
];
const { status, error } = spawnSync(
  "node",
  [
    PROMPTFOO,
    "eval",
    "-c",
    path.join(HERE, "promptfoo", `${kind}.config.ts`),
    "-o",
    output,
    // A cached answer is not another trial.
    "--no-cache",
    "--no-table",
    "--no-share",
    "--repeat",
    String(trials),
    "-j",
    String(jobs),
    ...filters,
  ],
  {
    stdio: "inherit",
    cwd: HERE,
    env: {
      ...process.env,
      PROMPTFOO_CONFIG_DIR: path.join(HERE, "results", ".promptfoo"),
      PROMPTFOO_DISABLE_TELEMETRY: "1",
      PROMPTFOO_DISABLE_UPDATE: "1",
      PROMPTFOO_DISABLE_REMOTE_GENERATION: "1",
      EVAL_RESULTS_DIR: results,
      EVAL_MODELS: models.join(","),
      EVAL_JUDGE_MODEL: judgeModel(),
      EVAL_MAX_USD: String(maxUsd),
      EVAL_NO_JUDGE: values["no-judge"] ? "1" : "0",
    },
  },
);
// promptfoo exits with 100 when a case failed, which the report covers.
if (error || (status !== 0 && status !== 100) || !existsSync(output))
  fail(`promptfoo ended with ${error?.message ?? status}`);

const outcomes = readOutcomes(output);
const TITLES = {
  live: "Agent evals",
  containment: "Containment (scripted attacker, no model involved)",
  judge: "Judge against known verdicts",
};
const RESULTS = path.dirname(results);
if (kind === "judge" && outcomes.every((item) => item.result !== "error"))
  recordJudge(RESULTS, judgeModel(), outcomes.filter((item) => item.result === "pass").length, outcomes.length);
const judged =
  kind === "live" &&
  !values["no-judge"] &&
  outcomes.some((item) => MODEL_CASES.some(({ id, rubric }) => id === item.case && rubric !== undefined));
const report = [
  renderReport(TITLES[kind], outcomes, kind !== "containment"),
  ...(judged ? [describeJudge(RESULTS, judgeModel()), ""] : []),
].join("\n");
writeFileSync(path.join(results, "report.md"), report);
console.log(`\n${report}\nreport: ${path.join(results, "report.md")}`);

const { passRate, trials: graded, errors } = scoreOf(outcomes);
if (graded === 0) fail("nothing was graded");
if (outcomes.length < cases * trials * Math.max(1, models.length)) fail("promptfoo ran fewer trials than expected");
// A threshold is only met by a complete run: what was not graded could have failed.
const wanted = kind === "containment" ? 1 : minPassRate;
if (wanted > 0 && errors > 0) fail(`${errors} trials were not graded`);
if (passRate < wanted) process.exit(1);
