import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  type Config,
  defaultDataDir,
  defaultWorkspaceDir,
  loadConfig,
  PROVIDER_KEY_ENV,
  RESOLVED_BRAINS,
  resolveDirs,
} from "../core/config.js";
import { openDb } from "../core/db.js";
import { buildInfo } from "../core/build-info.js";
import { chatGptAccount } from "../agent/brains/chatgpt-auth.js";
import { checkProvider } from "../ops/provider-check.js";
import { passwords, prompt, PromptCancelled } from "./remote.js";
import { setPassword, verifier } from "../operator/sessions.js";
import { errorMessage } from "../util/errors.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { envFilePath, isSecretName, loadEnvFile, readSettings, saveSettings } from "./env-file.js";
import { chooseChatGptModel, signInWithChatGpt } from "./chatgpt.js";
import { openRouterSignedIn } from "../agent/brains/openrouter-auth.js";
import { signInWithOpenRouter } from "./openrouter.js";
import { installService, serviceUnavailable } from "./service.js";
import { serviceInstalled } from "./service-state.js";
import { ask, confirm, interactiveTerminal } from "./terminal.js";

type StateDirs = { dataDir: string; workspaceDir: string };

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
  dirs: StateDirs,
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
async function offerChatGptPlan(dirs: StateDirs): Promise<string | undefined> {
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
async function offerOpenRouterSignIn(dirs: StateDirs): Promise<boolean> {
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
  /** Where keys, tokens and sign-ins are kept, encrypted. */
  secretsDir: string;
  existingState: boolean;
  provider: string;
  missing: string[];
  passwordConfigured: boolean;
  url: string;
  /** The background service was set up by this run and is up. */
  running: boolean;
}

/** True when this user has a settings file, so a bare `nightporter` can start serving. */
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

/** The settings file as it will be, and what this run adds to it. */
class SettingsDraft {
  readonly updates = new Map<string, string>();
  private readonly values: Map<string, string>;

  constructor(existing: ReadonlyMap<string, string> | undefined) {
    this.values = new Map(existing ?? []);
  }

  /** The value in the file, or undefined when it is missing or blank. */
  saved(key: string): string | undefined {
    return this.values.get(key) || undefined;
  }

  /** The value in the file, else the one in this shell. */
  current(key: string): string | undefined {
    return this.saved(key) ?? (process.env[key] || undefined);
  }

  /** True when the setting, or the file that holds it, is given in the settings file or this shell. */
  has(key: string): boolean {
    return Boolean(this.current(key) ?? this.current(`${key}_FILE`));
  }

  /** Records a value for a setting the file does not name. */
  setDefault(key: string, value: string): void {
    if (!this.values.has(key)) this.replace(key, value);
  }

  /** Records a value over the one in the file. */
  replace(key: string, value: string): void {
    if (this.values.get(key) === value) return;
    this.values.set(key, value);
    this.updates.set(key, value);
  }
}

function checkOptions(options: InitOptions): { provider: Provider | undefined; port: string | undefined } {
  const provider = options.provider?.toLowerCase();
  const { port } = options;
  if (provider !== undefined && !isProvider(provider)) throw new Error(`Use --provider ${PROVIDERS.join("|")}.`);
  if (port !== undefined && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    throw new Error("Use --port <1-65535>.");
  }
  return { provider, port };
}

function setBasics(draft: SettingsDraft, port: string | undefined): StateDirs {
  const { env } = process;
  const boolLiteral = (raw: string | undefined) =>
    raw !== undefined && /^(1|0|true|false|yes|no|on|off)$/i.test(raw) ? raw.toLowerCase() : undefined;
  // The folders that commands before this one used, so that what they left is found and kept.
  draft.setDefault("DATA_DIR", path.resolve(env["DATA_DIR"] || defaultDataDir()));
  const dataDir = draft.saved("DATA_DIR") ?? defaultDataDir();
  draft.setDefault("WORKSPACE_DIR", path.resolve(env["WORKSPACE_DIR"] || defaultWorkspaceDir(dataDir)));
  draft.setDefault("HOST", env["HOST"] ?? "127.0.0.1");
  if (port !== undefined) draft.replace("PORT", port);
  draft.setDefault("PORT", env["PORT"] ?? "8787");
  for (const secret of ["APPROVAL_SECRET", "WEBHOOK_SECRET"]) {
    if (!env[`${secret}_FILE`]) draft.setDefault(secret, randomBytes(32).toString("hex"));
  }
  // BROWSER is often a desktop browser command (BROWSER=firefox); only a boolean counts.
  draft.setDefault("BROWSER", boolLiteral(env["BROWSER"]) ?? (env["BROWSER_EXECUTABLE"] ? "true" : "false"));
  return { dataDir, workspaceDir: draft.saved("WORKSPACE_DIR") ?? defaultWorkspaceDir(dataDir) };
}

async function chooseProvider(draft: SettingsDraft, flag: string | undefined, interactive: boolean): Promise<string> {
  if (flag !== undefined) draft.replace("BRAIN", flag);
  const { env } = process;
  const provider =
    draft.current("BRAIN") ??
    // Without a choice, use a hosted provider whose key is already in the environment.
    Object.entries(PROVIDER_KEY_ENV).find(([, key]) => env[key] || env[`${key}_FILE`])?.[0] ??
    (interactive ? await askProvider() : "mock");
  // A blank BRAIN= line is no choice.
  if (!draft.saved("BRAIN")) draft.replace("BRAIN", provider);
  return provider;
}

/** Sign in to the provider or save its key. Returns what is still missing before the agent can answer. */
async function setUpAccess(
  draft: SettingsDraft,
  provider: string,
  dirs: StateDirs,
  interactive: boolean,
): Promise<string | undefined> {
  if (!isProvider(provider) || provider === "mock") return undefined;
  if (provider === "openai" && (await usesChatGptPlan(draft, dirs, interactive))) {
    return chatGptAccount(loadConfig(dirs))?.signedIn ? undefined : CHATGPT_SIGN_IN;
  }
  if (provider === "openrouter" && !draft.has("OPENROUTER_API_KEY")) {
    if (openRouterSignedIn(loadConfig(dirs)) || (interactive && (await offerOpenRouterSignIn(dirs)))) return undefined;
  }
  const variable = PROVIDER_KEY_ENV[provider];
  if (!draft.has(variable)) {
    const key = interactive ? await askProviderKey(provider, variable, dirs) : undefined;
    if (!key) return provider === "openrouter" ? OPENROUTER_SIGN_IN : variable;
    draft.replace(variable, key);
    return undefined;
  }
  const { [variable]: exported } = process.env;
  if (interactive && exported && !draft.saved(variable) && !draft.saved(`${variable}_FILE`)) {
    // A key exported in this shell is gone at the next login, and a background service never sees it.
    if (await confirm(`${variable} is set in this shell. Save it, encrypted, for the agent too?`, true))
      draft.replace(variable, exported);
  }
  return undefined;
}

async function usesChatGptPlan(draft: SettingsDraft, dirs: StateDirs, interactive: boolean): Promise<boolean> {
  if (draft.current("OPENAI_AUTH") === "chatgpt") return true;
  if (!interactive || draft.has("OPENAI_API_KEY")) return false;
  const model = await offerChatGptPlan(dirs);
  if (!model) return false;
  draft.replace("OPENAI_AUTH", "chatgpt");
  draft.replace("OPENAI_MODEL", model);
  return true;
}

/** Asks until a password is saved. */
async function createPassword(config: Config): Promise<void> {
  console.error("\nCreate the operator password for the dashboard (at least 15 characters).");
  const db = openDb(config.dbPath);
  let saved = false;
  try {
    while (!saved) {
      const { password } = await passwords(false, "setup").catch((error: unknown) => {
        if (error instanceof PromptCancelled) throw new Error("cancelled; run `nightporter init` again to finish");
        console.error(errorMessage(error));
        return { password: undefined };
      });
      if (password === undefined) continue;
      await setPassword(db, config, "setup", password).then(
        () => {
          saved = true;
        },
        (error: unknown) => console.error(errorMessage(error)),
      );
    }
  } finally {
    db.close();
  }
}

/**
 * Create or complete the per-user settings file and state directories. Existing
 * values are kept; only missing settings are added, and explicit flags replace
 * saved values. Secrets are generated, never printed; the operator password is
 * never replaced on a rerun.
 */
export async function initCommand(options: InitOptions = {}): Promise<InitResult> {
  const flags = checkOptions(options);
  const interactive = options.interactive !== false && interactiveTerminal();
  const file = envFilePath();
  if (!file) throw new Error("NIGHTPORTER_ENV_FILE=none: there is no settings file to initialize.");
  const existing = existsSync(file) ? readSettings(file) : undefined;
  if (existing?.problem) throw new Error(existing.problem);
  const draft = new SettingsDraft(existing?.all);

  const dirs = setBasics(draft, flags.port);
  // Before any question: without folders it can write, nothing below can be saved.
  resolveDirs(dirs);
  const provider = await chooseProvider(draft, flags.provider, interactive);
  const missing = await setUpAccess(draft, provider, dirs, interactive);
  if (interactive && !existing && !draft.current("DISCORD_BOT_TOKEN")) {
    for (const [name, value] of (await askDiscord()) ?? []) draft.setDefault(name, value);
  }

  const { updates } = draft;
  if (updates.size) saveSettings(file, updates);
  // The file was already applied before this command ran, so overwrite with what
  // changed. Each update came from the environment or an explicit flag, so this
  // never replaces a value the caller set.
  for (const [key, value] of updates) process.env[key] = value;
  loadEnvFile();

  const config = loadConfig();
  const existingState = existsSync(config.dbPath);
  for (const dir of [config.dataDir, config.workspaceDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!verifier(config) && interactive && options.password !== false) await createPassword(config);
  const passwordConfigured = Boolean(verifier(config));
  const running = interactive && !serviceInstalled() ? await offerService() : false;

  const host = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
  return {
    file,
    created: !existing,
    added: [...updates.keys()],
    dataDir: config.dataDir,
    workspaceDir: config.workspaceDir,
    secretsDir: config.secretsDir,
    existingState,
    provider,
    missing: missing === undefined ? [] : [missing],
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
            .filter((key) => !isSecretName(key))
            .concat(result.added.some(isSecretName) ? ["encrypted secrets"] : [])
            .join(", ")})`
        : ""),
    `Data:      ${result.dataDir}${result.existingState ? " (existing instance reused)" : ""}`,
    `Workspace: ${result.workspaceDir}`,
    `Secrets:   ${result.secretsDir} (encrypted)`,
    `Provider:  ${result.provider}`,
  ];
  for (const key of result.missing) {
    lines.push(
      key === CHATGPT_SIGN_IN
        ? `Missing:   ${key}. Run \`nightporter chatgpt login\` before serving.`
        : key === OPENROUTER_SIGN_IN
          ? `Missing:   ${key}. Sign in on the dashboard's Models screen, or run \`nightporter openrouter login\`.`
          : `Missing:   ${key}. Add it with \`nightporter config set ${key}\` before serving.`,
    );
  }
  lines.push(
    result.passwordConfigured
      ? `Dashboard: ${result.url}`
      : `Dashboard: ${result.url} after running: nightporter auth setup`,
  );
  if (result.running)
    lines.push("Running in the background. Talk to it: nightporter chat    Check it: nightporter doctor");
  else lines.push("Start:     nightporter serve   (or in the background: nightporter service install)");
  return lines.join("\n");
}
