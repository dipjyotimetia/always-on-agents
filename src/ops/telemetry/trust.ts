import { createContextKey } from "@opentelemetry/api";

export const TRUST_KEY = createContextKey("nightporter.telemetry.trust");

/** The wrapper src/policy/untrusted.ts puts around untrusted data (web pages, MCP output, event payloads). */
export const UNTRUSTED_MARKER = "<<<UNTRUSTED_EVENT_DATA>>>";

/**
 * One per span, linked to the parent span's node. A run binds its taint flag to
 * its root span's node (trackTaint), so every span below it, including subagents,
 * tools and sandbox commands, sees the flag as it is when content is recorded.
 */
export type TrustNode = { taint?: { value: boolean }; parent: TrustNode | undefined };

const trustNodes = new WeakSet<object>();

export function isTrustNode(value: unknown): value is TrustNode {
  return typeof value === "object" && value !== null && trustNodes.has(value);
}

export function newTrustNode(parent: TrustNode | undefined): TrustNode {
  const node: TrustNode = { parent };
  trustNodes.add(node);
  return node;
}

export function tainted(node: TrustNode | undefined): boolean {
  for (let current = node; current; current = current.parent) {
    if (current.taint?.value) return true;
  }
  return false;
}
