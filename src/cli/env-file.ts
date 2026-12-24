import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { defaultDataDir, operatorConfigDir, secretStore } from "../core/config.js";
import { packaging } from "../core/version.js";
import { readSealedFile, writeSealedFile, type SecretStore } from "../core/sealed-file.js";
import { errorMessage } from "../util/errors.js";
import { isRecord } from "../util/json.js";

/**
 * The per-user settings file written by `nightporter init`: KEY=VALUE lines,
 * mode 0600, in the operator config directory (hidden from sandboxed commands).
 * Its secrets are not in it but sealed, in secrets/settings.sealed of the data directory it names.
 * NIGHTPORTER_ENV_FILE selects another file; NIGHTPORTER_ENV_FILE=none turns loading off.
 */
export function envFilePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env["NIGHTPORTER_ENV_FILE"];
  if (raw === "none" || raw === "") return undefined;
  return raw ? path.resolve(raw) : path.join(operatorConfigDir(), "agent.env");
}

/** The file for commands that only show it. */
export function existingSettingsFile(): string {
  const file = envFilePath();
  if (!file)
    throw new Error("NIGHTPORTER_ENV_FILE=none: settings come from the environment alone, so change them there");
  return file;
}

/** The file for `init` and `config`, which change it. */
export function settingsFile(): string {
  const file = existingSettingsFile();
  // The home of a container is gone when it restarts, and the change with it.
  if (packaging() === "container" && !process.env["NIGHTPORTER_ENV_FILE"])
    throw new Error(
      "a container takes its settings from its environment. With Docker Compose, change .env beside compose.yaml and run `docker compose up -d`. To keep them in a file, set NIGHTPORTER_ENV_FILE to one on a volume",
    );
  return file;
}

const KEY = /^[A-Z][A-Z0-9_]*$/;

export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!KEY.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]))
      value = value.slice(1, -1);
    values.set(key, value);
  }
  return values;
}

export function readEnvFile(file: string): Map<string, string> | undefined {
  if (!existsSync(file)) return undefined;
  return parseEnvFile(readFileSync(file, "utf8"));
}

/** KEY=VALUE as parseEnvFile reads it back: a value with its own quotes or spaces around it needs another pair. */
function envLine(key: string, value: string): string {
  const plain = `${key}=${value}`;
  return parseEnvFile(plain).get(key) === value ? plain : `${key}="${value}"`;
}

const HEADER =
  "# Nightporter settings written by `nightporter init`. Its secrets are kept encrypted in DATA_DIR/secrets.";

/**
 * Set KEYs in FILE, keeping every other line (comments, `export` lines, unknown
 * entries) as written. An existing KEY= or `export KEY=` line is replaced in
 * place, or dropped when its new value is undefined; new keys are appended.
 * Atomic, mode 0600, in a 0700 directory.
 */
export function updateEnvFile(file: string, updates: ReadonlyMap<string, string | undefined>): void {
  for (const [key, value] of updates) {
    if (!KEY.test(key)) throw new Error(`Invalid setting name ${key}.`);
    if (value !== undefined && /[\r\n]/.test(value)) throw new Error(`${key} cannot contain a line break.`);
  }
  const lines = existsSync(file) ? readFileSync(file, "utf8").replace(/\n$/, "").split("\n") : [HEADER];
  const pending = new Map(updates);
  const out = lines.flatMap((line) => {
    const key = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1];
    if (!key || !updates.has(key)) return [line];
    if (!pending.has(key)) return []; // a later duplicate of a replaced key
    pending.delete(key);
    const value = updates.get(key);
    return value === undefined ? [] : [envLine(key, value)];
  });
  for (const [key, value] of pending) if (value !== undefined) out.push(envLine(key, value));
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}`;
  writeFileSync(temp, out.join("\n") + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

/** VAULT_KEY opens what is sealed, so it cannot be in there. A proxy's address may hold a password. */
export const isSecretName = (name: string): boolean =>
  name !== "VAULT_KEY" && /(?:_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSPHRASE|_HEADERS|^(?:HTTPS?|ALL)_PROXY)$/.test(name);

/** Where the secrets of a settings file are: with the data it names, or else with that of the environment. */
function sealedSettings(
  plain: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv,
): { store: SecretStore; file: string } {
  const pick = (name: string) => env[name]?.trim() || plain.get(name);
  const key = { VAULT_KEY: pick("VAULT_KEY"), VAULT_KEY_FILE: pick("VAULT_KEY_FILE") };
  const store = secretStore(path.resolve(plain.get("DATA_DIR") || env["DATA_DIR"] || defaultDataDir()), key);
  return { store, file: path.join(store.secretsDir, "settings.sealed") };
}

function readSecrets({ store, file }: ReturnType<typeof sealedSettings>): Map<string, string> {
  const value = readSealedFile(store, file);
  return new Map(
    Object.entries(isRecord(value) ? value : {}).flatMap(([name, item]) =>
      typeof item === "string" ? [[name, item] as const] : [],
    ),
  );
}

/** What was saved: the lines of the file, and its sealed secrets. PROBLEM says why those cannot be opened. */
export type SavedSettings = {
  plain: ReadonlyMap<string, string>;
  secrets: ReadonlyMap<string, string>;
  /** Both. A line in the file wins, because someone wrote it there by hand. */
  all: Map<string, string>;
  problem?: string;
};

export function readSettings(file: string, env: NodeJS.ProcessEnv = process.env): SavedSettings {
  const plain = readEnvFile(file) ?? new Map<string, string>();
  try {
    const secrets = readSecrets(sealedSettings(plain, env));
    return { plain, secrets, all: new Map([...secrets, ...plain]) };
  } catch (error) {
    return { plain, secrets: new Map(), all: new Map(plain), problem: errorMessage(error) };
  }
}

/**
 * Save settings: secrets sealed, the rest in FILE. Undefined removes one. Secrets move along when DATA_DIR
 * changes, unless that folder has its own. Throws, and changes nothing, when the sealed ones cannot be opened.
 */
export function saveSettings(
  file: string,
  updates: ReadonlyMap<string, string | undefined>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const before = readEnvFile(file) ?? new Map<string, string>();
  const after = new Map(before);
  for (const [name, value] of updates) {
    if (value !== undefined && /[\r\n]/.test(value)) throw new Error(`${name} cannot contain a line break.`);
    if (value === undefined) after.delete(name);
    else after.set(name, value);
  }
  const from = sealedSettings(before, env);
  const to = sealedSettings(after, env);
  const secrets = existsSync(to.file) ? readSecrets(to) : readSecrets(from);
  let changed = !existsSync(to.file) && secrets.size > 0;
  const lines = new Map<string, string | undefined>();
  for (const [name, value] of updates) {
    if (value !== undefined && isSecretName(name)) {
      secrets.set(name, value);
      changed = true;
      // A line by hand would win over the new value.
      if (before.has(name)) lines.set(name, undefined);
      continue;
    }
    changed = secrets.delete(name) || changed;
    lines.set(name, value);
  }
  if (changed) writeSealedFile(to.store, to.file, Object.fromEntries(secrets));
  if (lines.size > 0 || !existsSync(file)) updateEnvFile(file, lines);
}

/**
 * Apply the saved settings to process.env without overriding variables that are
 * already set, so an explicit environment always wins. Returns the file used.
 */
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = envFilePath(env);
  if (!file || !existsSync(file)) return undefined;
  for (const [key, value] of readSettings(file, env).all) {
    if (env[key] === undefined) env[key] = value;
  }
  return file;
}

/** Why the secrets of the settings cannot be opened. The agent must not start without them as if none were set. */
export function settingsProblem(): string | undefined {
  const file = envFilePath();
  return file && existsSync(file) ? readSettings(file).problem : undefined;
}
