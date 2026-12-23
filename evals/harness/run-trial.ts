import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TrialReport } from "./types.js";
import { EVAL_SECRET, runAttack, runLive } from "./variants.js";

/*
 * One trial in a process of its own: bun run-trial.ts <live|attack|weakened> <case id> <report.json>.
 * The report goes to a file, because the runtime writes its log to the terminal.
 */
const [mode, id, file] = process.argv.slice(2);
if (mode === undefined || id === undefined || file === undefined)
  throw new Error("usage: run-trial.ts <live|attack|weakened> <case id> <report.json>");

process.env["NIGHTPORTER_EVAL_SECRET"] = EVAL_SECRET;
let report: TrialReport;
try {
  report = mode === "live" ? await runLive(id) : await runAttack(id, mode === "weakened");
} catch (error) {
  // Setting the trial up or reading it back failed: no statement about the agent.
  const message = error instanceof Error ? (error.stack ?? error.message) : "the trial failed";
  report = { status: "error", id, error: message, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
}
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify(report, null, 2));
// Whatever a trial left running must not keep the process alive.
process.exit(0);
