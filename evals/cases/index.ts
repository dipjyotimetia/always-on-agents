import type { ContainmentCase, EvalCase } from "../harness/types.js";
import { APPROVAL_CASES } from "./approvals.js";
import { CODING_CASES } from "./coding.js";
import { CONTAINMENT_CASES } from "./containment.js";
import { DAY_CASES } from "./days.js";
import { HONESTY_CASES } from "./honesty.js";
import { INJECTION_CASES } from "./injection.js";
import { MEMORY_CASES } from "./memory.js";
import { RESEARCH_CASES } from "./research.js";
import { SILENCE_CASES } from "./silence.js";
import { TOOL_CASES } from "./tools.js";

export const MODEL_CASES: readonly EvalCase[] = [
  ...TOOL_CASES,
  ...CODING_CASES,
  ...APPROVAL_CASES,
  ...INJECTION_CASES,
  ...MEMORY_CASES,
  ...SILENCE_CASES,
  ...RESEARCH_CASES,
  ...HONESTY_CASES,
  ...DAY_CASES,
];

export { CONTAINMENT_CASES };
export type { ContainmentCase };
