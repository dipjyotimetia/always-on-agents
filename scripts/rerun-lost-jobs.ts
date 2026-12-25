#!/usr/bin/env bun
/**
 * Runs the jobs of a workflow run again when nothing but GitHub's machines failed them: no machine
 * came, or it froze. A job that failed, or ran into its time limit while its steps still reported,
 * is never run again, so a broken or flaky test stays red. Run by .github/workflows/rerun-lost-jobs.yml.
 *
 *   bun scripts/rerun-lost-jobs.ts RUN_ID [--check]
 *
 * --check only says what it would do. It needs `gh`, signed in, and GITHUB_REPOSITORY.
 */
import { asError } from "../src/util/errors.js";
import { recordOrEmpty, tryParseJson } from "../src/util/json.js";

/** The first run and two more: a Mac is sometimes missing twice. */
const MOST_ATTEMPTS = 3;

export type Job = {
  name: string;
  conclusion: string | null;
  /** The steps' statuses, as GitHub last heard them from the machine. */
  steps: readonly string[];
  /** What GitHub wrote on the job, such as why it ended it. */
  notes: readonly string[];
};

/** How GitHub's machine lost this job, or undefined when the job itself ended this way. */
export function lost(job: Job): string | undefined {
  if (job.conclusion !== "cancelled") return undefined;
  const says = (text: string) => job.notes.some((note) => note.includes(text));
  if (!job.steps.length && says("was not acquired by Runner")) return "no machine came";
  // A living machine ends its step at the time limit and says so. A frozen one leaves it in progress:
  // https://github.com/actions/runner-images/issues/14938
  if (job.steps.includes("in_progress") && says("exceeded the maximum execution time")) return "the machine froze";
  return undefined;
}

/** The jobs to run again. None when any other job failed or was cancelled, for then the run is red anyway. */
export function toRunAgain(attempt: number, jobs: readonly Job[]): { name: string; why: string }[] {
  if (attempt >= MOST_ATTEMPTS) return [];
  const bad = jobs.filter((job) => !["success", "skipped", "neutral"].includes(job.conclusion ?? ""));
  const found = bad.flatMap((job) => {
    const why = lost(job);
    return why ? [{ name: job.name, why }] : [];
  });
  return found.length === bad.length ? found : [];
}

async function gh(...args: string[]): Promise<unknown> {
  const call = Bun.spawn(["gh", "api", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(call.stdout).text(),
    new Response(call.stderr).text(),
    call.exited,
  ]);
  if (code) throw new Error(`GitHub did not answer: ${err.trim()}`);
  return tryParseJson(out);
}

const list = (value: unknown) => (Array.isArray(value) ? value.map(recordOrEmpty) : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");

async function main(args: string[]): Promise<void> {
  const id = args.find((arg) => /^\d+$/.test(arg));
  const repo = process.env["GITHUB_REPOSITORY"];
  if (!id || !repo)
    throw new Error("usage: GITHUB_REPOSITORY=OWNER/NAME bun scripts/rerun-lost-jobs.ts RUN_ID [--check]");
  const run = recordOrEmpty(await gh(`repos/${repo}/actions/runs/${id}`));
  if (run["status"] !== "completed") throw new Error(`run ${id} has not ended`);
  const page = recordOrEmpty(await gh(`repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`));
  const jobs: Job[] = [];
  for (const job of list(page["jobs"])) {
    const conclusion = text(job["conclusion"]) || null;
    const notes =
      conclusion === "cancelled" ? list(await gh(`repos/${repo}/check-runs/${Number(job["id"])}/annotations`)) : [];
    jobs.push({
      name: text(job["name"]),
      conclusion,
      steps: list(job["steps"]).map((step) => text(step["status"])),
      notes: notes.map((note) => text(note["message"])),
    });
  }
  const again = toRunAgain(Number(run["run_attempt"]), jobs);
  for (const job of again) console.log(`${job.name}: ${job.why}`);
  if (!again.length) console.log("Nothing to run again: no job was lost, or something else failed too.");
  else if (args.includes("--check")) console.log("Would run them again.");
  else {
    await gh("-X", "POST", `repos/${repo}/actions/runs/${id}/rerun-failed-jobs`);
    console.log("Running them again.");
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    const { message } = asError(error);
    console.error(process.env["GITHUB_ACTIONS"] ? `::error::${message}` : `error: ${message}`);
    process.exitCode = 1;
  });
}
