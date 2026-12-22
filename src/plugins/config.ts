import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";
import type { Config } from "../core/config.js";
import { errorMessage } from "../util/errors.js";
import { isRecord, parseJson } from "../util/json.js";
import { builtinPlugins } from "./builtin/index.js";
import { PLUGIN_API_VERSION, type Plugin } from "./types.js";

/** DATA_DIR/plugins.json: which plugins run, with their settings. Read at startup. */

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
    if (!NAME.test(name)) problems.set(name, "a plugin name is lowercase letters, digits and hyphens");
    else if (parsed.success) entries.set(name, parsed.data);
    else problems.set(name, settingsProblem(parsed.error));
  }
  return { entries, problems };
}

/** A zod error in one line, or any other error's message. */
export function settingsProblem(error: unknown): string {
  if (!(error instanceof z.ZodError)) return errorMessage(error);
  return error.issues.slice(0, 3).map((issue) => `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`).join("; ");
}

const requireFile = createRequire(import.meta.url);

/**
 * The operator's own plugin from DATA_DIR/plugins/<name>.ts, .js or <name>/index.ts, .js, or a built-in one.
 * Their own comes first, so a plugin that a later release adds never takes the place of a file with its name.
 */
export function findPlugin(config: Config, name: string): { plugin: Plugin; builtIn: boolean } {
  const file = [`${name}.ts`, `${name}.js`, path.join(name, "index.ts"), path.join(name, "index.js")]
    .map((item) => path.join(config.pluginsDir, item)).find((item) => existsSync(item));
  const known = builtinPlugins.find((item) => item.name === name);
  if (!file && known) return { plugin: known, builtIn: true };
  if (!file) throw new Error(`there is no plugin named ${name}: it is not built in, and ${config.pluginsDir} has no ${name}.ts or ${name}.js`);
  assertOwnFile(config, file);
  const loaded: unknown = requireFile(file);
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
    throw new Error(`${file} points into the agent's workspace, which the agent can change; keep the file itself in ${config.pluginsDir}`);
  }
  for (const item of [real, path.dirname(real)]) {
    if ((statSync(item).mode & 0o022) !== 0) throw new Error(`${item} can be changed by other users; run chmod go-w on it`);
  }
}

function isPlugin(value: unknown): value is Plugin {
  return isRecord(value) && typeof value["name"] === "string" && typeof value["description"] === "string" &&
    typeof value["setup"] === "function" && isRecord(value["settings"]) && typeof value["settings"]["parse"] === "function";
}
