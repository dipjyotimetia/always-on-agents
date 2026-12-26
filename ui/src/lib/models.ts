import type { ModelProviderStatus, ModelWay } from "../../../src/http/ui/types.js";
/** The provider the agent uses answers only after the operator signs in to it. Pure. */
export function needsSignIn({ access, inUse, signIn }: ModelProviderStatus): boolean {
  return inUse && access === "sign-in" && !signIn?.signedIn;
}

/** One way to use a provider, as the value of a select. */
export const wayId = ({ access, engine }: ModelWay): string => `${access} ${engine}`;

/** A way to use a provider, in words. */
export function wayLabel({ access, engine }: ModelWay): string {
  const paid = { "api-key": "API key", plan: "Claude subscription", "sign-in": "Your sign-in" }[access];
  return engine === "claude-agent-sdk" ? `${paid}, with the Claude Agent SDK` : paid;
}
