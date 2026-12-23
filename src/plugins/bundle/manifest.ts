import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { errorMessage } from "../../util/errors.js";
import { isRecord, parseJson, problemsOf, type JsonObject } from "../../util/json.js";

/**
 * plugin.json of an Agent Plugin (https://agent-plugins.org/specification), and what its
 * other files share: JSON that is read strictly, and paths that stay inside the plugin.
 */

const SCHEMAS = "https://agent-plugins.org/schemas";
/** The version of the specification this build reads. The addresses are names; nothing is fetched. */
const VERSION = "1.1.0";

export const schemaUrl = (file: "plugin" | "mcp" | "hooks") => `${SCHEMAS}/${VERSION}/${file}.schema.json`;

/** Also the plugin's folder and its key in plugins.json. */
export function isPluginName(name: string): boolean {
  return name.length <= 64 && /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(name);
}

const text = z.string();
/** Namespaces of other products: kept valid, never read. */
export const extensionsSchema = z.record(z.string(), z.record(z.string(), z.unknown()));

const manifestShape = {
  $schema: text,
  name: text.refine(isPluginName, "1 to 64 lowercase letters and digits, with single hyphens or dots between them"),
  displayName: text.optional(),
  version: text.optional(),
  description: text.optional(),
  author: z.strictObject({ name: text.optional(), email: text.optional(), url: text.optional() }).optional(),
  homepage: text.optional(),
  repository: text.optional(),
  license: text.optional(),
  privacyPolicyUrl: text.optional(),
  termsOfServiceUrl: text.optional(),
  keywords: z.array(text).optional(),
  extensions: extensionsSchema.optional(),
};
const manifestSchema = z.object(manifestShape);

export type Manifest = z.infer<typeof manifestSchema>;

/** Reads plugin.json. Unknown fields are noted and ignored; anything else wrong is an error. */
export function readManifest(root: string): { manifest: Manifest; notes: string[] } {
  const raw = readObject(root, "plugin.json");
  const { $schema } = raw;
  if ($schema !== schemaUrl("plugin"))
    throw new Error(
      `plugin.json: this build reads Agent Plugins ${VERSION}, and $schema is ${JSON.stringify($schema) ?? "missing"}`,
    );
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`plugin.json: ${problemsOf(parsed.error)}`);
  const unknown = Object.keys(raw).filter((key) => !Object.hasOwn(manifestShape, key));
  return { manifest: parsed.data, notes: unknown.map((key) => `plugin.json: ${key} is not a known field`) };
}

/** A JSON object from a file of the plugin. */
export function readObject(root: string, file: string): JsonObject {
  const at = insidePlugin(root, `./${file}`);
  let raw: unknown;
  try {
    raw = parseJson(readFileSync(at, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${errorMessage(error)}`);
  }
  if (!isRecord(raw)) throw new Error(`${file} must hold a JSON object`);
  return raw;
}

/** The real path behind a `./` path of the plugin. One that leaves the plugin, also through a link, is refused. */
export function insidePlugin(root: string, relative: string, base = root): string {
  const target = path.resolve(base, relative);
  if (!existsSync(target)) throw new Error(`${relative} does not exist`);
  const real = realpathSync(target);
  if (!contains(realpathSync(base), real)) throw new Error(`${relative} is outside the plugin`);
  return real;
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Where a plugin is and where it keeps its data. */
export type PluginFolders = { root: string; data: string };

/** Replaces the two placeholders once. Anything else that looks like one stays as it is. */
export function expandFolders(value: string, { root, data }: PluginFolders): string {
  return value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/g, (_, which: string) => (which === "ROOT" ? root : data));
}

/** The program a `command` names: one on the PATH, or a file of the plugin. It is never a line for a shell. */
export function commandPath(root: string, command: string): string {
  if (command.startsWith("./")) return insidePlugin(root, command);
  if (!/^[^\s/\\]+$/.test(command)) throw new Error("command must be one program name, or a path that begins with ./");
  return command;
}
