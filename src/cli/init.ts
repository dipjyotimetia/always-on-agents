import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { defaultStateDir, loadConfig, PROVIDER_KEY_ENV, RESOLVED_BRAINS } from "../core/config.js";
import { openDb } from "../core/db.js";
import { buildInfo } from "../core/build-info.js";
import { chatGptAccount } from "../agent/brains/chatgpt-auth.js";
import { checkProvider } from "../ops/provider-check.js";
import { passwords, prompt } from "../operator/cli.js";
import { setPassword, verifier } from "../operator/sessions.js";
import { errorMessage } from "../util/errors.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { envFilePath, loadEnvFile, readEnvFile, updateEnvFile } from "./env-file.js";
import { chooseChatGptModel, signInWithChatGpt } from "./chatgpt.js";
import { openRouterSignedIn } from "../agent/brains/openrouter-auth.js";
import { signInWithOpenRouter } from "./openrouter.js";
import { installService, serviceUnavailable } from "./service.js";
import { serviceInstalled } from "./service-state.js";
import { ask, confirm, interactiveTerminal } from "./terminal.js";

const CHATGPT_SIGN_IN = "ChatGPT sign-in";
const OPENROUTER_SIGN_IN = "OpenRouter sign-in";
const PROVIDERS = RESOLVED_BRAINS;
type Provider = (typeof PROVIDERS)[number];

function isProvider(value: string): value is Provider {
  return PROVIDERS.some((item) => item === value);
}

const PROVIDER_NAMES: Record<Provider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  openrouter: "OpenRouter (one account for models of many providers)",
  mock: "None yet (offline demo, no key)",
};

async function askProvider(): Promise<Provider> {
  console.error("\nWhich model provider should the agent use?");
  for (const [index, name] of PROVIDERS.entries()) console.error(`  ${index + 1}) ${PROVIDER_NAMES[name]}`);
  for (;;) {
    const answer = (await ask(`Choose 1-${PROVIDERS.length} [1]: `)).toLowerCase() || "1";
    const chosen = PROVIDERS[Number(answer) - 1] ?? answer;
    if (isProvider(chosen)) return chosen;
  }
}

/** Ask for the key until the provider accepts it. An empty answer skips; a provider we cannot reach does not block setup. */
async function askProviderKey(
  provider: Exclude<Provider, "mock">,
  variable: string,
  dirs: { dataDir: string; workspaceDir: string },
): Promise<string | undefined> {
  for (;;) {
    const key = (await prompt(`${variable} (input hidden, empty to skip): `)).trim();
    if (!key) return undefined;
    const field = `${provider}ApiKey` as const;
    const result = await checkProvider(loadConfig({ ...dirs, [field]: key }), provider);
    if (result.ok) console.error(`The key works (${result.model}).`);
    else if (result.reason === "key") {
      console.error(`${result.message}. Try again.`);
      continue;
    } else console.error(`Saved without a full check: ${result.message}.`);
    return key;
  }
}

/** Undefined when the operator would rather use an API key, or the sign-in failed. The answer is the model to use. */
async function offerChatGptPlan(dirs: { dataDir: string; workspaceDir: string }): Promise<string | undefined> {
  console.error("\nOpenAI can be paid with an API key, or with your ChatGPT plan (you sign in with ChatGPT).");
  if (!(await confirm("Use your ChatGPT plan?", false))) return undefined;
  const config = loadConfig(dirs);
  try {
    await signInWithChatGpt(config);
    return await chooseChatGptModel(config);
  } catch (error) {
    console.error(`The ChatGPT sign-in did not finish: ${errorMessage(error)}. An API key works too.`);
    return undefined;
  }
}

/** True once signed in. Otherwise the operator is asked for an API key. */
async function offerOpenRouterSignIn(dirs: { dataDir: string; workspaceDir: string }): Promise<boolean> {
  if (!(await confirm("\nSign in to OpenRouter in a browser? (No: paste an API key)", true))) return false;
  try {
    await signInWithOpenRouter(loadConfig(dirs));
    return true;
  } catch (error) {
    console.error(`The OpenRouter sign-in did not finish: ${errorMessage(error)}. An API key works too.`);
    return false;
  }
}

/** Optional Discord chat. The token is checked first; nothing is stored when the user skips. */
async function askDiscord(): Promise<ReadonlyMap<string, string> | undefined> {
  console.error(
    "\nDiscord lets you message the agent from your phone. You need a bot token and your user id (docs/setup/discord.md).",
  );
  if (!(await confirm("Connect Discord now?", false))) return undefined;
  for (;;) {
    const token = (await prompt("Discord bot token (input hidden, empty to skip): ")).trim();
    if (!token) return undefined;
    try {
      const response = await fetch("https://discord.com/api/v10/users/@me", {
        headers: { authorization: `Bot ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 401) {
        console.error("Discord rejected the token. Try again.");
        continue;
      }
      const name = stringField(recordOrEmpty(tryParseJson(await response.text())), "username");
      console.error(
        response.ok && name
          ? `The token works (bot ${name}).`
          : `Saved without a check: Discord answered HTTP ${response.status}.`,
      );
    } catch (error) {
      console.error(`Saved without a check: ${errorMessage(error).slice(0, 100)}.`);
    }
    let user = "";
    while (!/^\d{15,22}$/.test(user))
      user = await ask("Your Discord user id (a long number; only this account can talk to the agent): ");
    return new Map([
      ["DISCORD_BOT_TOKEN", token],
      ["DISCORD_ALLOWED_USER_IDS", user],
    ]);
  }
}

async function offerService(): Promise<boolean> {
  const problem = serviceUnavailable();
  if (problem) {
    console.error(`\nNot set up to run in the background: ${problem}.`);
    return false;
  }
  if (!(await confirm("\nRun the agent in the background and start it with this computer?", true))) return false;
  const autoUpdate = buildInfo()
    ? await confirm(
        "Install new releases every night? A backup is made first, and a release that does not start is undone.",
        true,
      )
    : false;
  try {
    const { healthy, notes } = await installService({ autoUpdate });
    for (const note of notes) console.error(note);
    return healthy;
  } catch (error) {
    console.error(`The background service was not set up: ${errorMessage(error)}`);
    return false;
  }
}

export interface InitResult {
  file: string;
  created: boolean;
  /** Settings added to the file by this run (names only). */
  added: string[];
  dataDir: string;
  workspaceDir: string;
  existingState: boolean;
  provider: string;
  missing: string[];
  passwordConfigured: boolean;
  url: string;
  /** The background service was set up by this run and is up. */
  running: boolean;
}

/** True when this user has a settings file, so a bare `always-on` can start serving. */
export function isInitialized(): boolean {
  const file = envFilePath();
  return Boolean(file && existsSync(file));
}

export interface InitOptions {
  provider?: string;
  port?: string;
  /** False with --no-interactive / --non-interactive. */
  interactive?: boolean;
  /** False with --no-password. */
  password?: boolean;
}

/**
 * Create or complete the per-user settings file and state directories. Existing
 * values are kept; only missing settings are added, and explicit flags replace
 * saved values. Secrets are generated, never printed; the operator password is
 * never replaced on a rerun.
 */
export async function initCommand(options: InitOptions = {}): Promise<InitResult> {
  const providerFlag = options.provider?.toLowerCase();
  const portFlag = options.port;
  const skipPassword = options.password === false;
  const nonInteractive = options.interactive === false;
  if (providerFlag !== undefined && !isProvider(providerFlag))
    throw new Error(`Use --provider ${PROVIDERS.join("|")}.`);
  if (portFlag !== undefined && !(/^\d{1,5}$/.test(portFlag) && Number(portFlag) >= 1 && Number(portFlag) <= 65535)) {
    throw new Error("Use --port <1-65535>.");
  }
  const interactive = !nonInteractive && interactiveTerminal();

  const file = envFilePath();
  if (!file) throw new Error("AOA_ENV_FILE=none: there is no settings file to initialize.");
  const existing = readEnvFile(file);
  const values = new Map(existing ?? []);
  const updates = new Map<string, string>();
  const env = process.env;
  /** Record VALUE for KEY when it is missing, or, with override (an explicit flag), when it differs. */
  const set = (key: string, value: string | undefined, override = false) => {
    if (value === undefined || (override ? values.get(key) === value : values.has(key))) return;
    values.set(key, value);
    updates.set(key, value);
  };
  const setDefault = (key: string, value: string | undefined) => set(key, value);
  const boolLiteral = (raw: string | undefined) =>
    raw !== undefined && /^(1|0|true|false|yes|no|on|off)$/i.test(raw) ? raw.toLowerCase() : undefined;

  const stateDir = defaultStateDir();
  setDefault("DATA_DIR", path.resolve(env["DATA_DIR"] ?? path.join(stateDir, "data")));
  setDefault("WORKSPACE_DIR", path.resolve(env["WORKSPACE_DIR"] ?? path.join(stateDir, "workspace")));
  setDefault("HOST", env["HOST"] ?? "127.0.0.1");
  set("PORT", portFlag, true);
  setDefault("PORT", env["PORT"] ?? "8787");
  if (!env["APPROVAL_SECRET_FILE"]) setDefault("APPROVAL_SECRET", randomBytes(32).toString("hex"));
  if (!env["WEBHOOK_SECRET_FILE"]) setDefault("WEBHOOK_SECRET", randomBytes(32).toString("hex"));
  // BROWSER is often a desktop browser command (BROWSER=firefox); only a boolean counts.
  setDefault("BROWSER", boolLiteral(env["BROWSER"]) ?? (env["BROWSER_EXECUTABLE"] ? "true" : "false"));

  set("BRAIN", providerFlag, true);
  // A blank BRAIN= line is no choice.
  let provider = values.get("BRAIN") || env["BRAIN"] || undefined;
  // Without a choice, use a hosted provider whose key is already in the environment.
  provider ??= Object.entries(PROVIDER_KEY_ENV).find(([, key]) => env[key] || env[`${key}_FILE`])?.[0];
  provider ??= interactive ? await askProvider() : "mock";
  set("BRAIN", provider, !values.get("BRAIN"));

  const missing: string[] = [];
  const dirs = {
    dataDir: values.get("DATA_DIR") ?? stateDir,
    workspaceDir: values.get("WORKSPACE_DIR") ?? stateDir,
  };
  const hasOpenAiKey = ["OPENAI_API_KEY", "OPENAI_API_KEY_FILE"].some((name) => values.get(name) || env[name]);
  let plan = (values.get("OPENAI_AUTH") || env["OPENAI_AUTH"]) === "chatgpt";
  if (provider === "openai" && !plan && interactive && !hasOpenAiKey) {
    const model = await offerChatGptPlan(dirs);
    if (model) {
      set("OPENAI_AUTH", "chatgpt", true);
      set("OPENAI_MODEL", model, true);
      plan = true;
    }
  }
  const has = (name: string) => [name, `${name}_FILE`].some((item) => values.get(item) || env[item]);
  const signedIn =
    provider === "openrouter" &&
    !has("OPENROUTER_API_KEY") &&
    (openRouterSignedIn(loadConfig(dirs)) || (interactive && (await offerOpenRouterSignIn(dirs))));
  const onPlan = provider === "openai" && plan;
  if (onPlan && !chatGptAccount(loadConfig(dirs).chatgptAuthPath)?.signedIn) missing.push(CHATGPT_SIGN_IN);
  const keyVar =
    isProvider(provider) && provider !== "mock" && !onPlan && !signedIn ? PROVIDER_KEY_ENV[provider] : undefined;
  if (keyVar && !values.get(keyVar) && !values.get(`${keyVar}_FILE`) && !env[keyVar] && !env[`${keyVar}_FILE`]) {
    const key =
      interactive && isProvider(provider) && provider !== "mock"
        ? await askProviderKey(provider, keyVar, dirs)
        : undefined;
    if (key) set(keyVar, key, true);
    else missing.push(provider === "openrouter" ? OPENROUTER_SIGN_IN : keyVar);
  } else if (interactive && keyVar && env[keyVar] && !values.get(keyVar) && !values.get(`${keyVar}_FILE`)) {
    // A key exported in this shell is gone at the next login, and a background service never sees it.
    if (await confirm(`${keyVar} is set in this shell. Save it to the settings file too?`, true))
      set(keyVar, env[keyVar], true);
  }
  if (interactive && !existing && !values.has("DISCORD_BOT_TOKEN") && !env["DISCORD_BOT_TOKEN"]) {
    for (const [name, value] of (await askDiscord()) ?? []) set(name, value);
  }

  if (updates.size) {
    updateEnvFile(file, updates);
  }
  // The file was already applied before this command ran, so overwrite with what
  // changed. Each update came from the environment or an explicit flag, so this
  // never replaces a value the caller set.
  for (const [key, value] of updates) process.env[key] = value;
  loadEnvFile();

  const config = loadConfig();
  const existingState = existsSync(config.dbPath);
  for (const dir of [config.dataDir, config.workspaceDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  let passwordConfigured = Boolean(verifier(config));
  if (!passwordConfigured && interactive && !skipPassword) {
    console.error("\nCreate the operator password for the dashboard (at least 15 characters).");
    const db = openDb(config.dbPath);
    try {
      while (!passwordConfigured) {
        const { password } = await passwords(false, "setup").catch((error: unknown) => {
          if (error instanceof Error && error.name === "AbortError")
            throw new Error("cancelled; run `always-on init` again to finish");
          console.error(errorMessage(error));
          return { password: undefined };
        });
        if (password === undefined) continue;
        await setPassword(db, config, "setup", password).then(
          () => {
            passwordConfigured = true;
          },
          (error: unknown) => console.error(errorMessage(error)),
        );
      }
    } finally {
      db.close();
    }
  }

  const running = interactive && !serviceInstalled() ? await offerService() : false;

  const host = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
  return {
    file,
    created: !existing,
    added: [...updates.keys()],
    dataDir: config.dataDir,
    workspaceDir: config.workspaceDir,
    existingState,
    provider,
    missing,
    passwordConfigured,
    url: `http://${host.includes(":") ? `[${host}]` : host}:${config.port}/ui`,
    running,
  };
}

/** Human summary of an init run, without any secret values. */
export function describeInit(result: InitResult): string {
  const lines = [
    `${result.created ? "Created" : result.added.length ? "Updated" : "Kept"} ${result.file}` +
      (result.added.length
        ? ` (added ${result.added
            .filter((key) => !/SECRET|KEY/.test(key))
            .concat(result.added.some((key) => /SECRET|KEY/.test(key)) ? ["generated secrets"] : [])
            .join(", ")})`
        : ""),
    `Data:      ${result.dataDir}${result.existingState ? " (existing instance reused)" : ""}`,
    `Workspace: ${result.workspaceDir}`,
    `Provider:  ${result.provider}`,
  ];
  for (const key of result.missing) {
    lines.push(
      key === CHATGPT_SIGN_IN
        ? `Missing:   ${key}. Run \`always-on chatgpt login\` before serving.`
        : key === OPENROUTER_SIGN_IN
          ? `Missing:   ${key}. Sign in on the dashboard's Models screen, or run \`always-on openrouter login\`.`
          : `Missing:   ${key}. Add it to ${result.file} or the environment before serving.`,
    );
  }
  lines.push(
    result.passwordConfigured
      ? `Dashboard: ${result.url}`
      : `Dashboard: ${result.url} after running: always-on auth setup`,
  );
  if (result.running) lines.push("Running in the background. Talk to it: always-on chat    Check it: always-on doctor");
  else lines.push("Start:     always-on serve   (or in the background: always-on service install)");
  return lines.join("\n");
}
