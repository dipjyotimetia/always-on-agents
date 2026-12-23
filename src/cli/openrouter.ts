import { existsSync } from "node:fs";
import {
  checkOpenRouterKey,
  OPENROUTER_KEYS_PAGE,
  openRouterModels,
  openRouterSignedIn,
  openRouterSignOut,
  startOpenRouterSignIn,
  type Fetcher,
} from "../agent/brains/openrouter-auth.js";
import { SIGN_IN_SETTINGS } from "../agent/brains/sign-ins.js";
import { loadConfig, type Config } from "../core/config.js";
import { errorMessage } from "../util/errors.js";
import { envFilePath } from "./env-file.js";
import { applySettings } from "./settings.js";
import { ask, confirm, interactiveTerminal } from "./terminal.js";

/** Sign in with OpenRouter: the operator opens an address on any device and pastes back the code it ends with. */
export async function signInWithOpenRouter(
  config: Pick<Config, "openrouterAuthPath">,
  options: { fetcher?: Fetcher; code?: (url: string) => Promise<string> } = {},
): Promise<void> {
  const { url, finish } = startOpenRouterSignIn(config.openrouterAuthPath, options.fetcher);
  const askCode = async (address: string) => {
    console.error(`\nOpen this address in a browser, on any device, and sign in:\n\n${address}\n`);
    return await ask("Code from the last page: ");
  };
  const code = (await (options.code ?? askCode)(url)).trim();
  if (!code) throw new Error("cancelled");
  await finish(code);
}

/** `nightporter openrouter login` */
export async function openRouterLoginCommand(): Promise<void> {
  if (!interactiveTerminal()) throw new Error("run this in a terminal: it asks for a code");
  const config = loadConfig();
  await signInWithOpenRouter(config);
  console.log("Signed in to OpenRouter.");
  if (config.openrouterApiKey) console.log("OPENROUTER_API_KEY is set too, and is used instead of the sign-in.");
  const current = new Map<string, string>([
    ["BRAIN", config.brain],
    ["ENGINE", config.engine],
  ]);
  const changes = new Map(SIGN_IN_SETTINGS.openrouter.filter(([name, value]) => current.get(name) !== value));
  if (changes.size === 0) return;
  const list = [...changes].map(([name, value]) => `${name}=${value}`).join(" ");
  const file = envFilePath();
  if (
    file &&
    existsSync(file) &&
    (await confirm(`Use OpenRouter for the agent now, with ${config.openrouterModel} (${list})?`, true))
  ) {
    await applySettings(changes);
  } else console.log(`To use it, set: ${list}`);
  console.log("Another model: nightporter config set OPENROUTER_MODEL=... (nightporter openrouter models lists them)");
}

/** `nightporter openrouter status` */
export async function openRouterStatusCommand(): Promise<void> {
  const config = loadConfig();
  if (!config.openrouterApiKey && !openRouterSignedIn(config)) {
    console.log("Not signed in. Run: nightporter openrouter login");
    process.exitCode = 1;
    return;
  }
  try {
    await checkOpenRouterKey(config);
  } catch (error) {
    console.log(errorMessage(error));
    process.exitCode = 1;
    return;
  }
  console.log(config.openrouterApiKey ? "OPENROUTER_API_KEY works." : "Signed in to OpenRouter.");
  console.log(
    config.engine === "native" && config.brain === "openrouter"
      ? `The agent uses it, model ${config.openrouterModel}.`
      : "The agent's main provider is another one: BRAIN is not openrouter, or ENGINE is not native.",
  );
}

/** `nightporter openrouter models` */
export async function openRouterModelsCommand(): Promise<void> {
  for (const model of await openRouterModels(loadConfig())) console.log(`${model.id}  ${model.name}`);
}

/** `nightporter openrouter logout` */
export function openRouterLogoutCommand(): void {
  openRouterSignOut(loadConfig().openrouterAuthPath);
  console.log(`Signed out here. Delete the key at OpenRouter too: ${OPENROUTER_KEYS_PAGE}`);
}
