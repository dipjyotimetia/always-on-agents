import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveBrainKind } from "../agent/brains/label.js";
import { loadConfig, resolveDirs, secretStore, type Config } from "../core/config.js";
import { fromAnyFolder, knownSettings, type Setting } from "../core/env.js";
import { CHOICE_SETTINGS } from "../core/model-choice.js";
import { asGiven } from "../core/proxy.js";
import { loadVaultKey } from "../core/sealed-file.js";
import { forgetReplacedKeys } from "../core/stored-keys.js";
import { passphraseProblem } from "../ops/backup/crypto.js";
import { prompt } from "./remote.js";
import { errorMessage } from "../util/errors.js";
import {
  envFilePath,
  existingSettingsFile,
  isSecretName,
  readSettings,
  saveSettings,
  settingsFile,
} from "./env-file.js";
import { serviceActive } from "./service-state.js";
import { ask, interactiveTerminal, tell } from "./terminal.js";

/** `nightporter config`: read and change the settings file, checking a change before it is saved. */

/** Run WORK with some variables replaced (undefined removes one), then put the environment back. */
function withEnv<T>(values: ReadonlyMap<string, string | undefined>, work: () => T): T {
  const before = new Map([...values.keys()].map((name) => [name, process.env[name]] as const));
  const apply = (entries: ReadonlyMap<string, string | undefined>) => {
    for (const [name, value] of entries) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(values);
  try {
    return work();
  } finally {
    apply(before);
  }
}

/** Every setting this build reads. Collected on defaults alone, so a mistake in the current settings hides none. */
export function settingNames(): ReadonlyMap<string, Setting> {
  const scratch = mkdtempSync(path.join(tmpdir(), "nightporter-config-"));
  try {
    const keep = new Set(["HOME", "PATH", "NIGHTPORTER_HOME", "TMPDIR"]);
    const cleared = new Map<string, string | undefined>(
      Object.keys(process.env)
        .filter((name) => !keep.has(name))
        .map((name) => [name, undefined]),
    );
    withEnv(
      cleared.set("DATA_DIR", path.join(scratch, "data")).set("WORKSPACE_DIR", path.join(scratch, "workspace")),
      () => loadConfig(),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return knownSettings();
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(
        Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

function closest(name: string, names: Iterable<string>): string | undefined {
  let best: { name: string; score: number } | undefined;
  for (const item of names) {
    const score = distance(name, item);
    if (score <= Math.max(2, Math.floor(name.length / 5)) && (!best || score < best.score))
      best = { name: item, score };
  }
  return best?.name;
}

/** Read by the operating system, Bun or the provider SDKs rather than by this runtime. */
const PLATFORM = /^(NODE_|BUN_|SSL_CERT_|XDG_|LANG$|LC_|PATH$|HOME$|TMPDIR$|NIGHTPORTER_)/;

export type UnknownSetting = { name: string; suggestion: string | undefined };

/** Names in the settings file that nothing reads: usually a typo or a setting that no longer exists. */
export function unknownSettings(
  config: Pick<Config, "mcpConfigPath" | "secretsPath" | "pluginsConfigPath" | "webhooksConfigPath">,
): UnknownSetting[] {
  const file = envFilePath();
  if (!file) return [];
  const { all: values } = readSettings(file);
  const known = settingNames();
  // MCP servers, plugins, webhooks and the secret catalog may refer to any variable by name.
  const references = [config.mcpConfigPath, config.secretsPath, config.pluginsConfigPath, config.webhooksConfigPath]
    .map((item) => (existsSync(item) ? readFileSync(item, "utf8") : ""))
    .join("\n");
  return [...values.keys()]
    .filter((name) => !known.has(name) && !PLATFORM.test(name) && !references.includes(name))
    .map((name) => ({ name, suggestion: closest(name, known.keys()) }));
}

/** Settings that only this shell has, so a background service would start without them. */
export function shellOnlySettings(): string[] {
  const file = envFilePath();
  const values = file ? readSettings(file).all : new Map<string, string>();
  return [...settingNames().keys()].filter(
    (name) =>
      asGiven(name) && asGiven(name) !== values.get(name) && !["TZ", "BROWSER"].includes(name) && !PLATFORM.test(name),
  );
}

function setting(name: string): Setting {
  const known = settingNames();
  const found = known.get(name);
  if (found) return found;
  const suggestion = closest(name, known.keys());
  throw new Error(
    `${name} is not a setting.${suggestion ? ` Did you mean ${suggestion}?` : " See `nightporter config list --all`."}`,
  );
}

export function configPathCommand(): void {
  console.log(existingSettingsFile());
}

export function configGetCommand(name: string, options: { reveal?: boolean } = {}): void {
  const { secret } = setting(name);
  const value = process.env[name];
  if (value === undefined || value === "") {
    console.log("not set (the default applies)");
    return;
  }
  console.log(secret && !options.reveal ? "set (hidden; --reveal prints it)" : value);
}

export function configListCommand(options: { all?: boolean }): void {
  const file = existingSettingsFile();
  const { plain, all: values, problem } = readSettings(file);
  const known = settingNames();
  const names = options.all ? [...new Set([...known.keys(), ...values.keys()])].sort() : [...values.keys()];
  for (const name of names) {
    const value = values.get(name);
    const info = known.get(name);
    const shown =
      value === undefined || value === ""
        ? ""
        : info && !info.secret
          ? value
          : plain.has(name)
            ? "(hidden)   # not encrypted"
            : "(encrypted)";
    const overridden = value !== undefined && asGiven(name) !== undefined && asGiven(name) !== value;
    console.log(
      `${name}=${shown}${info || PLATFORM.test(name) ? "" : "   # not a setting of Nightporter"}${overridden ? "   # the environment uses another value" : ""}`,
    );
  }
  if (problem) console.error(`\nwarning: the secrets are not listed: ${problem}`);
  tell(
    `\n${file}${options.all ? "\nEmpty means the default applies. Every setting is explained in docs/configuration.md." : ""}`,
  );
}

function loadError(changes: ReadonlyMap<string, string | undefined>): string | undefined {
  return withEnv(changes, () => {
    try {
      // A provider without its key stops the agent as surely as a bad value does.
      resolveBrainKind(loadConfig());
      return undefined;
    } catch (error) {
      return errorMessage(error);
    }
  });
}

/** The later change wins: a key, provider or model set in the control UI ends when its settings are set here. */
function dropOlderChoice(changes: ReadonlyMap<string, string | undefined>): void {
  if (forgetReplacedKeys(secretStore(resolveDirs({}).dataDir), changes.keys()))
    console.log("This replaces the key entered on the control UI's Models screen.");
  if (![...changes.keys()].some((name) => CHOICE_SETTINGS.has(name))) return;
  const file = path.join(resolveDirs({}).dataDir, "model.json");
  if (!existsSync(file)) return;
  rmSync(file);
  console.log("This replaces the model chosen on the control UI's Models screen.");
}

/** Another key would leave every stored secret closed. Moving the same key elsewhere is fine. */
function assertSameKey(changes: ReadonlyMap<string, string | undefined>): void {
  if (!changes.has("VAULT_KEY") && !changes.has("VAULT_KEY_FILE")) return;
  const keyId = () => {
    try {
      return loadVaultKey(secretStore(resolveDirs({}).dataDir), false).keyId;
    } catch {
      return undefined;
    }
  };
  const now = keyId();
  if (now !== undefined && withEnv(changes, keyId) !== now)
    throw new Error(
      "not saved: that is another vault key, and the secrets stored here open only with the one in use. To keep the key elsewhere, move DATA_DIR/secrets/vault.key there and set VAULT_KEY_FILE to its new place",
    );
}

/** What a new DATA_DIR leaves behind. Undefined when there is nothing, or the new place has data already. */
function leavesData(changes: ReadonlyMap<string, string | undefined>): string | undefined {
  if (!changes.has("DATA_DIR")) return undefined;
  const from = resolveDirs({}).dataDir;
  const to = withEnv(changes, () => resolveDirs({}).dataDir);
  if (!existsSync(path.join(from, "runtime.db")) || existsSync(path.join(to, "runtime.db"))) return undefined;
  return `note: the agent starts empty in ${to}. Its conversations, memory, password and other data stay in ${from}. To take them along, set DATA_DIR back, stop the agent, delete ${to} if it is there and empty, move the folder to that place, and then set DATA_DIR again.`;
}

/** Two settings that need each other cannot be saved one after the other, whichever comes first. */
function otherHalf(problem: string, changes: ReadonlyMap<string, string | undefined>): string {
  const [, missing] = /^(?:Set )?([A-Z][A-Z0-9_]+) (?:is required when|\(or [A-Z_]+\) with) /.exec(problem) ?? [];
  if (missing === undefined || changes.has(missing)) return "";
  return `. Give both at once: nightporter config set ${[...changes.keys(), missing].join(" ")}`;
}

/** Save CHANGES only if the runtime can start with them, so a typo is caught here and not at the next restart. */
export async function applySettings(changes: ReadonlyMap<string, string | undefined>): Promise<void> {
  const file = settingsFile();
  const problem = loadError(changes);
  // A setting that was already wrong must not block fixing another one.
  if (problem && problem !== loadError(new Map()))
    throw new Error(`not saved: ${problem}${otherHalf(problem, changes)}`);
  assertSameKey(changes);
  // The runtime starts with one that does not work, and then every backup fails.
  const unusable =
    changes.has("BACKUP_PASSPHRASE") || changes.has("BACKUP_PASSPHRASE_FILE")
      ? withEnv(changes, passphraseProblem)
      : undefined;
  if (unusable) throw new Error(`not saved: ${unusable}`);
  const moved = leavesData(changes);
  saveSettings(file, changes);
  const sealed = [...changes].filter(([name, value]) => value !== undefined && isSecretName(name)).length;
  if (sealed < changes.size) console.log(`Saved to ${file}.`);
  if (sealed > 0) console.log("Saved encrypted in DATA_DIR/secrets.");
  dropOlderChoice(changes);
  if (moved) console.error(moved);
  // DATA_DIR can bring the secrets that were missing before.
  const left = problem && loadError(new Map([...readSettings(file).secrets, ...changes]));
  if (left) console.error(`warning: another setting still needs fixing: ${left}`);
  console.log(
    serviceActive() ? "Apply it with: nightporter service restart" : "It applies the next time the agent starts.",
  );
}

/** One line for each setting named without a value: some are only valid together, such as an API key and its inbox. */
async function readStdinValues(assignments: string[]): Promise<string[]> {
  const names = assignments.filter((item) => !item.includes("="));
  if (names.length === 0) throw new Error("--stdin needs a setting without =VALUE to read");
  const lines = (await Bun.stdin.text()).replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length !== names.length || lines.includes(""))
    throw new Error(names.length === 1 ? "expected one line on stdin" : `expected ${names.length} lines on stdin`);
  return lines;
}

export async function configSetCommand(assignments: string[], options: { stdin?: boolean }): Promise<void> {
  const changes = new Map<string, string | undefined>();
  const given = options.stdin ? await readStdinValues(assignments) : [];
  for (const assignment of assignments) {
    const eq = assignment.indexOf("=");
    const name = eq < 0 ? assignment : assignment.slice(0, eq);
    const info = setting(name);
    const { secret } = info;
    if (eq >= 0) {
      if (secret) {
        throw new Error(
          `${name} is a secret, and a command line is visible to other programs. Run \`nightporter config set ${name}\` to be asked for it, or pipe it in with --stdin`,
        );
      }
      changes.set(name, fromAnyFolder(assignment.slice(eq + 1), info));
      continue;
    }
    let value: string;
    if (options.stdin) value = given.shift() ?? "";
    else if (!interactiveTerminal())
      throw new Error(`give a value: ${secret ? `--stdin for ${name}` : `${name}=VALUE`}`);
    else value = secret ? await prompt(`${name} (input hidden): `) : await ask(`${name}: `);
    if (!value.trim())
      throw new Error(`${name}: no value given. Use \`nightporter config unset ${name}\` to remove it`);
    changes.set(name, fromAnyFolder(value.trim(), info));
  }
  await applySettings(changes);
}

export async function configUnsetCommand(names: string[]): Promise<void> {
  const { all: present } = readSettings(settingsFile());
  for (const name of names) if (!present.has(name)) throw new Error(`${name} is not in the settings file`);
  await applySettings(new Map(names.map((name) => [name, undefined])));
}

/** Secrets that someone wrote into the settings file by hand. */
export function plainSecrets(): Map<string, string> {
  const file = envFilePath();
  const plain = file ? readSettings(file).plain : new Map<string, string>();
  return new Map(
    [...plain].filter(
      ([name, value]) => value !== "" && isSecretName(name) && (!name.endsWith("_PROXY") || value.includes("@")),
    ),
  );
}

export function configSealCommand(): void {
  const file = settingsFile();
  const found = plainSecrets();
  if (found.size === 0) {
    console.log("Nothing to do: the settings file holds no secret.");
    return;
  }
  saveSettings(file, found);
  console.log(`Encrypted in DATA_DIR/secrets and taken out of ${file}: ${[...found.keys()].join(", ")}.`);
}
