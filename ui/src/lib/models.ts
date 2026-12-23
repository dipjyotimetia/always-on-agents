import type { ModelProviderStatus, ModelWay } from "../../../src/http/ui/types.js";
import type { Tone } from "./format.js";

/** Whether a provider can answer, as a word and its tone. Pure. */
export function providerState({ access, inUse, signIn }: ModelProviderStatus): { label: string; tone: Tone } {
  if (access === "none" && !signIn?.signedIn) return { label: "not set up", tone: "neutral" };
  if (access === "api-key" || access === "plan") return { label: "ready", tone: "ok" };
  if (signIn?.signedIn) return { label: "signed in", tone: "ok" };
  return inUse ? { label: "sign in needed", tone: "bad" } : { label: "signed out", tone: "neutral" };
}

/** One way to use a provider, as the value of a select. */
export const wayId = ({ access, engine }: ModelWay): string => `${access} ${engine}`;

/** A way to use a provider, in words. */
export function wayLabel({ access, engine }: ModelWay): string {
  const paid = { "api-key": "API key", plan: "Claude subscription", "sign-in": "Your sign-in" }[access];
  return engine === "claude-agent-sdk" ? `${paid}, with the Claude Agent SDK` : paid;
}
