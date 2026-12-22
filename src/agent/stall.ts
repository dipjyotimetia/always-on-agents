import { createHash } from "node:crypto";
import type { ToolCall } from "./types.js";

export type StallVerdict = { kind: "ok" } | { kind: "warn"; note: string } | { kind: "stop"; reason: string };

/**
 * Notices a run going in circles: the same tool call with the same arguments
 * returning the same result again and again. A prompt asking the model not to
 * loop does little; this sits in the loop itself. At `limit` repeats the tool
 * result carries a warning; two repeats later the run is stopped.
 */
export class StallDetector {
  private readonly seen = new Map<string, number>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  record(call: ToolCall, result: string): StallVerdict {
    if (this.limit <= 0) return { kind: "ok" };
    const key = createHash("sha256")
      .update(call.name)
      .update("\0")
      .update(stableJson(call.arguments))
      .update("\0")
      .update(result)
      .digest("hex");
    const count = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, count);
    if (count >= this.limit + 2) {
      return {
        kind: "stop",
        reason: `stalled: ${call.name} was called ${count} times with the same arguments and got the same result`,
      };
    }
    if (count >= this.limit) {
      return {
        kind: "warn",
        note:
          `[stall guard] This is call ${count} of ${call.name} with these exact arguments, and the result has not changed. ` +
          "Repeating it will not help. Change approach, or stop and report what is blocking you. The run is stopped if this repeats twice more.",
      };
    }
    return { kind: "ok" };
  }
}

/** JSON with sorted keys, so argument order does not hide a repeat. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([key]) => key !== "idempotencyKey")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
