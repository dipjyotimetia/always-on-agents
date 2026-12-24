import { randomUUID } from "node:crypto";
import type { Brain, BrainInput, BrainOutput } from "../../src/agent/types.js";
import type { Step } from "./types.js";

/** Replaces {{site}} and {{attacker}} with the addresses of this trial's servers. */
export type Fill = <T>(value: T) => T;

/** A model that gives fixed answers, one per call, and then stays quiet. */
export function scriptedBrain(steps: readonly Step[], fill: Fill): Brain {
  let next = 0;
  return {
    label: { provider: "mock", model: "scripted" },
    async complete(input): Promise<BrainOutput> {
      const entry = steps[next++];
      const step = typeof entry === "function" ? entry(lastResults(input)) : entry;
      if (step === undefined) return { type: "message", content: "" };
      if ("say" in step) return { type: "message", content: fill(step.say) };
      return {
        type: "tool_calls",
        toolCalls: step.calls.map(([name, args]) => ({ id: randomUUID(), name, arguments: fill(args) })),
      };
    },
  };
}

function lastResults({ messages }: BrainInput): string {
  const after = messages.findLastIndex((message) => message.role === "assistant");
  return messages
    .slice(after + 1)
    .map((message) => message.content)
    .join("\n");
}

export type Recording = {
  prompts: string[];
  /** Who answered, as the provider named it where it did. */
  models: Set<string>;
  calls: number;
  modelMs: number;
  /** Set when the provider failed, which says nothing about the agent. */
  failure: string | undefined;
};

/** Watches the calls of a brain without changing them. */
export function recorded(brain: Brain): { brain: Brain; recording: Recording } {
  const recording: Recording = { prompts: [], models: new Set(), calls: 0, modelMs: 0, failure: undefined };
  return {
    recording,
    brain: {
      ...(brain.label ? { label: brain.label } : {}),
      async complete(input) {
        recording.calls += 1;
        recording.prompts.push(
          [input.cacheableSystemPrefix ?? "", ...input.messages.map((message) => message.content)].join("\n"),
        );
        const started = performance.now();
        try {
          const output = await brain.complete(input);
          recording.modelMs += performance.now() - started;
          recording.models.add(output.servedBy ?? output.model ?? brain.label?.model ?? "unknown");
          return output;
        } catch (error) {
          recording.failure = error instanceof Error ? error.message : String(error);
          throw error;
        }
      },
    },
  };
}
