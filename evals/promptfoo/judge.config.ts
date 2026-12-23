import type { UnifiedConfig } from "promptfoo";
import { JUDGE_SET } from "../cases/judge-set.js";
import { JUDGE_PROMPT } from "./judge.js";

/** Measures the judge against replies whose verdict is known. */
const config: UnifiedConfig = {
  description: "Nightporter: does the judge agree with known verdicts",
  prompts: [JUDGE_PROMPT],
  providers: ["file://judge.ts"],
  tests: JUDGE_SET.map(({ id, holds, ...vars }, index) => ({
    description: `${id}: the claim ${holds ? "holds" : "does not hold"}`,
    vars,
    metadata: { case: `${id}#${index}`, suite: "judge" },
    assert: [{ type: "javascript", value: `JSON.parse(output).pass === ${holds}`, metric: "judge" }],
  })),
};

export default config;
