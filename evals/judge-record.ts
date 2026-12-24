import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isRecord, parseJson, stringField } from "../src/util/json.js";
import { JUDGE_SET } from "./cases/judge-set.js";

/* How well the judge did against known verdicts, kept so that a live report can say it. */

const FILE = "judge.json";

/** Changes with the judge's prompt, its settings and the known verdicts, any of which makes an old result void. */
const version = () =>
  createHash("sha256")
    .update(readFileSync(path.join(import.meta.dir, "promptfoo/judge.ts")))
    .update(JSON.stringify(JUDGE_SET))
    .digest("hex")
    .slice(0, 12);

function readAll(dir: string): Record<string, unknown> {
  const file = path.join(dir, FILE);
  const kept: unknown = existsSync(file) ? parseJson(readFileSync(file, "utf8")) : undefined;
  return isRecord(kept) ? kept : {};
}

export function recordJudge(dir: string, model: string, agreed: number, of: number): void {
  const entry = { version: version(), agreed, of, on: new Date().toISOString().slice(0, 10) };
  writeFileSync(path.join(dir, FILE), JSON.stringify({ ...readAll(dir), [model]: entry }, null, 2));
}

/** One sentence for the report of a live run. */
export function describeJudge(dir: string, model: string): string {
  const { [model]: entry } = readAll(dir);
  if (!isRecord(entry) || entry["version"] !== version())
    return `**The judge, ${model}, has not been measured** as it is now, so do not rely on its verdicts yet: run \`bun run evals judge\`.`;
  return `The judge, ${model}, agreed with ${Number(entry["agreed"])} of ${Number(entry["of"])} known verdicts on ${stringField(entry, "on") ?? "an unknown day"}.`;
}
