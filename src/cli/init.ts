import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { defaultStateDir, loadConfig, PROVIDER_KEY_ENV, RESOLVED_BRAINS } from "../core/config.js";
import { openDb } from "../core/db.js";
import { passwords, prompt } from "../operator/cli.js";
import { setPassword, verifier } from "../operator/sessions.js";
import { envFilePath, loadEnvFile, readEnvFile, updateEnvFile } from "./env-file.js";

const PROVIDERS = RESOLVED_BRAINS;
type Provider = (typeof PROVIDERS)[number];

function isProvider(value: string): value is Provider {
  return PROVIDERS.some((item) => item === value);
}

export function interactiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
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
  if (providerFlag !== undefined && !isProvider(providerFlag)) throw new Error(`Use --provider ${PROVIDERS.join("|")}.`);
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
  let provider = values.get("BRAIN") ?? env["BRAIN"];
  if (!provider && interactive) {
    const answer = (await ask(`Model provider (${PROVIDERS.join(", ")}) [mock]: `)).toLowerCase() || "mock";
    if (!isProvider(answer)) throw new Error(`Unknown provider ${answer}. Use one of ${PROVIDERS.join(", ")}.`);
    provider = answer;
  }
  // Without a choice, use a hosted provider whose key is already in the environment.
  provider ??= Object.entries(PROVIDER_KEY_ENV).find(([, key]) => env[key] || env[`${key}_FILE`])?.[0] ?? "mock";
  setDefault("BRAIN", provider);

  const missing: string[] = [];
  const keyVar = isProvider(provider) && provider !== "mock" ? PROVIDER_KEY_ENV[provider] : undefined;
  if (keyVar && !values.get(keyVar) && !values.get(`${keyVar}_FILE`) && !env[keyVar] && !env[`${keyVar}_FILE`]) {
    const key = interactive ? await prompt(`${keyVar} (input hidden, empty to skip): `) : "";
    if (key.trim()) setDefault(keyVar, key.trim());
    else missing.push(keyVar);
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
    console.error("Create the operator password for the dashboard (at least 15 characters).");
    const { password } = await passwords(false, "setup");
    const db = openDb(config.dbPath);
    try {
      await setPassword(db, config, "setup", password);
      passwordConfigured = true;
    } finally {
      db.close();
    }
  }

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
  };
}

/** Human summary of an init run, without any secret values. */
export function describeInit(result: InitResult): string {
  const lines = [
    `${result.created ? "Created" : result.added.length ? "Updated" : "Kept"} ${result.file}` +
      (result.added.length ? ` (added ${result.added.filter((key) => !/SECRET|KEY/.test(key)).concat(
        result.added.some((key) => /SECRET|KEY/.test(key)) ? ["generated secrets"] : [],
      ).join(", ")})` : ""),
    `Data:      ${result.dataDir}${result.existingState ? " (existing instance reused)" : ""}`,
    `Workspace: ${result.workspaceDir}`,
    `Provider:  ${result.provider}`,
  ];
  for (const key of result.missing) lines.push(`Missing:   ${key}. Add it to ${result.file} or the environment before serving.`);
  lines.push(result.passwordConfigured
    ? `Dashboard: ${result.url}`
    : `Dashboard: ${result.url} after running: always-on auth setup`);
  lines.push("Start:     always-on serve");
  return lines.join("\n");
}
