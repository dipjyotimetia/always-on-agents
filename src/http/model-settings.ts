import type { Config } from "../core/config.js";
import { assertRunnable } from "../core/config-checks.js";
import { defaultModel } from "../agent/brains/label.js";
import type { ModelSignIns } from "../agent/brains/sign-ins.js";
import { claudeCodeProblem, sdkSandboxProblem } from "../agent/sdk/process.js";
import { withChoice, type ModelChoice } from "../core/model-choice.js";
import { keyField, type KeyField } from "../core/stored-keys.js";
import { resolveSandbox } from "../tools/sandbox.js";
import { errorMessage } from "../util/errors.js";
import { HttpError } from "./errors.js";
import type { ModelAccess, ModelKeyKind, ModelProviderId } from "./ui/types.js";

/** What the control API checks and works out before it changes the model provider. */

/** CONFIG as if the agent paid that way, whatever it uses now. */
export const withAccess = (config: Config, id: ModelProviderId, access: ModelAccess): Config =>
  withChoice(config, { provider: id, access, engine: "native", model: defaultModel(config, id) });

/** The main provider as it is used now, in the form of a choice. */
export function currentChoice(config: Config, id: ModelProviderId, signIns: ModelSignIns): ModelChoice | undefined {
  const access = signIns.list().find((row) => row.id === id)?.access;
  if (!access || access === "none") return undefined;
  return { provider: id, access, engine: config.engine, model: defaultModel(config, id) };
}

/** Refuse settings the agent could not run with, as it would at its start. */
export function runnable(config: Config): void {
  try {
    assertRunnable(config);
    const problem = claudeCodeProblem(config) ?? sdkSandboxProblem(config, resolveSandbox(config));
    if (problem) throw new Error(problem);
  } catch (error) {
    throw new HttpError(409, errorMessage(error));
  }
}

export function fieldOf(id: ModelProviderId, kind: ModelKeyKind): KeyField {
  const field = keyField(id, kind);
  if (!field) throw new HttpError(400, "only Claude has a subscription token to enter");
  return field;
}

/** Claude's two kinds of key look alike and are not interchangeable. */
export function wrongKey(id: ModelProviderId, kind: ModelKeyKind, key: string): string | undefined {
  if (id !== "anthropic") return undefined;
  if (kind === "api-key" && key.startsWith("sk-ant-oat")) return "this is a subscription token, not an API key";
  if (kind === "plan" && key.startsWith("sk-ant-api"))
    return "this is an API key, not a subscription token; run `claude setup-token` to get one";
  return undefined;
}
