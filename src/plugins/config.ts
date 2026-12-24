import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";
import type { Config } from "../core/config.js";
import { errorMessage } from "../util/errors.js";
import { isRecord, parseJson, problemsOf, recordOrEmpty, textOf } from "../util/json.js";
import { builtinPlugins } from "./builtin/index.js";
import { loadBundle, type Bundle } from "./bundle/load.js";
import { isPluginName } from "./bundle/manifest.js";
import { PLUGIN_API_VERSION, type Plugin } from "./types.js";

/** DATA_DIR/plugins.json: which plugins run, with their settings. Read at startup. */

/** Of a plugin in code. An Agent Plugin has the longer names of its own standard. */
const NAME = /^[a-z][a-z0-9-]{0,29}$/;

const entrySchema = z.strictObject({
  enabled: z.boolean().default(true),
  /** Replaces the plugin's own instruction for the agent. */
  instruction: z.string().trim().min(1).max(4_000).optional(),
  settings: z.record(z.string(), z.unknown()).default({}),
});
export type PluginEntry = z.infer<typeof entrySchema>;

export type PluginConfig = {
  entries: Map<string, PluginEntry>;
  /** Entries that could not be read, by name. */
  problems: Map<string, string>;
};

/** Read plugins.json. A bad entry is a problem of its own; the others are used. Throws when the file is not usable at all. */
export function loadPluginConfig(file: string): PluginConfig {
  const entries = new Map<string, PluginEntry>();
  const problems = new Map<string, string>();
  if (!existsSync(file)) return { entries, problems };
  const raw = parseJson(readFileSync(file, "utf8"));
  const { plugins } = isRecord(raw) ? raw : {};
  if (!isRecord(plugins)) throw new Error(`${file} must have a "plugins" object`);
  for (const [name, value] of Object.entries(plugins)) {
    const parsed = entrySchema.safeParse(value);
    if (!NAME.test(name) && !isPluginName(name))
      problems.set(name, "a plugin name is lowercase letters, digits and hyphens");
    else if (parsed.success) entries.set(name, parsed.data);
    else problems.set(name, settingsProblem(parsed.error));
  }
  return { entries, problems };
}

/** A zod error in one line, or any other error's message. */
export function settingsProblem(error: unknown): string {
  if (!(error instanceof z.ZodError)) return errorMessage(error);
  return problemsOf(error);
}

function codeFile(config: Config, name: string): string | undefined {
  return [`${name}.ts`, `${name}.js`, path.join(name, "index.ts"), path.join(name, "index.js")]
    .map((item) => path.join(config.pluginsDir, item))
    .find((item) => existsSync(item));
}

/** The Agent Plugin in DATA_DIR/plugins/<name>, when there is one and no plugin in code has the name. */
export function findBundle(config: Config, name: string): Bundle | undefined {
  const folder = path.join(config.pluginsDir, name);
  const manifest = path.join(folder, "plugin.json");
  if (!isPluginName(name) || codeFile(config, name) !== undefined || !existsSync(manifest)) return undefined;
  assertOwnFile(config, manifest);
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() || entry.isDirectory()) assertOnlyOwner(path.join(entry.parentPath, entry.name));
  }
  return loadBundle(folder, path.join(config.pluginDataDir, name), name);
}

const requireFile = createRequire(import.meta.url);

/** For a file it cannot parse, Bun's message gives only the number of mistakes: say what the first one is, and where. */
function loadCode(file: string): unknown {
  try {
    return requireFile(file);
  } catch (error) {
    const first: unknown = error instanceof AggregateError ? error.errors[0] : error;
    const { position } = recordOrEmpty(first);
    const { line, column, file: at } = recordOrEmpty(position);
    if (line === undefined) throw error;
    throw new Error(`${textOf(at) || file}:${textOf(line)}:${textOf(column)}: ${errorMessage(first)}`, {
      cause: error,
    });
  }
}

/**
 * The operator's own plugin from DATA_DIR/plugins/<name>.ts, .js or <name>/index.ts, .js, or a built-in one.
 * Their own comes first, so a plugin that a later release adds never takes the place of a file with its name.
 */
export function findPlugin(config: Config, name: string): { plugin: Plugin; builtIn: boolean } {
  const file = codeFile(config, name);
  const known = builtinPlugins.find((item) => item.name === name);
  if (!file && known) return { plugin: known, builtIn: true };
  if (!file)
    throw new Error(
      `there is no plugin named ${name}: it is not built in, and ${config.pluginsDir} has no ${name}.ts or ${name}.js`,
    );
  if (!NAME.test(name)) throw new Error(`${name} is too long for a plugin in code, or has a dot in it`);
  assertOwnFile(config, file);
  const loaded = loadCode(file);
  const exported = isRecord(loaded) && "default" in loaded ? loaded["default"] : loaded;
  // First, since a plugin for another version may have another shape.
  const version = isRecord(exported) ? exported["apiVersion"] : undefined;
  if (typeof version === "number" && version !== PLUGIN_API_VERSION) {
    throw new Error(`${file} is written for plugin API ${version}; this build has ${PLUGIN_API_VERSION}`);
  }
  if (!isPlugin(exported)) throw new Error(`${file} must export a plugin as its default export (see docs/plugins.md)`);
  if (version === undefined) throw new Error(`${file} needs apiVersion: ${PLUGIN_API_VERSION}`);
  if (exported.name !== name) throw new Error(`${file} exports a plugin named ${exported.name}, not ${name}`);
  return { plugin: exported, builtIn: false };
}

/** Plugin code runs with the runtime's rights, so nothing the agent or another user can write is loaded. */
function assertOwnFile(config: Config, file: string): void {
  const real = realpathSync(file);
  const fromWorkspace = path.relative(realpathSync(config.workspaceDir), real);
  if (!fromWorkspace.startsWith("..") && !path.isAbsolute(fromWorkspace)) {
    throw new Error(
      `${file} points into the agent's workspace, which the agent can change; keep the file itself in ${config.pluginsDir}`,
    );
  }
  for (const item of [real, path.dirname(real)]) assertOnlyOwner(item);
}

function assertOnlyOwner(file: string): void {
  if ((statSync(file).mode & 0o022) !== 0)
    throw new Error(`${file} can be changed by other users; run chmod go-w on it`);
}

function isPlugin(value: unknown): value is Plugin {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    typeof value["description"] === "string" &&
    typeof value["setup"] === "function" &&
    isRecord(value["settings"]) &&
    typeof value["settings"]["parse"] === "function"
  );
}
