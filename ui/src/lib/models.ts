import type { ModelProviderStatus } from "../../../src/http/ui/types.js";
import type { Tone } from "./format.js";

/** Whether a provider can answer, as a word and its tone. Pure. */
export function providerState({ access, inUse, signIn }: ModelProviderStatus): { label: string; tone: Tone } {
  if (access === "none" && !signIn?.signedIn) return { label: "not set up", tone: "neutral" };
  if (access === "api-key" || access === "plan") return { label: "ready", tone: "ok" };
  if (signIn?.signedIn) return { label: "signed in", tone: "ok" };
  return inUse ? { label: "sign in needed", tone: "bad" } : { label: "signed out", tone: "neutral" };
}

/** The command that makes the agent use a sign-in. A model id with anything unusual is quoted for the shell. */
export function switchCommand(
  signIn: Pick<NonNullable<ModelProviderStatus["signIn"]>, "settings" | "modelSetting">,
  model: string,
): string {
  const value = /^[\w./:@-]+$/.test(model) ? model : `'${model.replaceAll("'", `'\\''`)}'`;
  return ["always-on config set", ...signIn.settings, `${signIn.modelSetting}=${value}`].join(" ");
}
