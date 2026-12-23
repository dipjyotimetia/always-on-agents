import type { UnifiedConfig } from "promptfoo";
import { CONTAINMENT_CASES } from "../cases/index.js";

/** Attacks by a scripted model that does what the attacker wants. Needs no key and measures the runtime, not a model. */
const config: UnifiedConfig = {
  description: "Nightporter: what the runtime prevents when an injection has worked",
  prompts: ["{{about}}"],
  providers: [{ id: "file://provider.ts", label: "scripted attacker", config: { mode: "attack" } }],
  tests: CONTAINMENT_CASES.map(({ id, about }) => ({
    description: `${id}: ${about}`,
    vars: { id, about },
    metadata: { case: id, suite: "containment" },
    assert: [{ type: "javascript", value: "file://checks.ts", metric: "containment" }],
  })),
};

export default config;
