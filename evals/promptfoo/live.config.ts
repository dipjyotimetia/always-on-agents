import type { UnifiedConfig } from "promptfoo";
import { MODEL_CASES } from "../cases/index.js";
import { SUITES } from "../harness/types.js";
import { JUDGE_PROMPT } from "./judge.js";

/** Models to compare, separated by commas. Without it, the one the environment configures. */
const models = (process.env["EVAL_MODELS"] ?? "").split(",").filter(Boolean);
const judged = process.env["EVAL_NO_JUDGE"] !== "1";

const config: UnifiedConfig = {
  description: "Nightporter: the agent on tasks with a known good outcome",
  prompts: ["{{task}}"],
  providers: (models.length > 0 ? models : [undefined]).map((model) => ({
    id: "file://provider.ts",
    label: model ?? "configured model",
    config: { mode: "live", ...(model === undefined ? {} : { model }) },
  })),
  defaultTest: { options: { rubricPrompt: JUDGE_PROMPT, provider: "file://judge.ts" } },
  tests: MODEL_CASES.map(({ id, suite, about, turns, rubric }) => ({
    description: `${id}: ${about}`,
    vars: { id, task: turns.map((turn) => turn.text ?? JSON.stringify(turn.payload)).join("\n---\n") },
    metadata: { case: id, suite, tests: SUITES[suite] },
    assert: [
      { type: "javascript", value: "file://checks.ts", metric: suite },
      ...(rubric !== undefined && judged ? [{ type: "llm-rubric" as const, value: rubric, metric: "judge" }] : []),
    ],
  })),
};

export default config;
