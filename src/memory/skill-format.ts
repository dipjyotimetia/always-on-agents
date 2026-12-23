import { errorMessage } from "../util/errors.js";
import { isRecord } from "../util/json.js";

/** A SKILL.md as the Agent Skills format defines it (https://agentskills.io/specification). */

export type SkillDocument = {
  name: string;
  description: string;
  license?: string;
  /** What it needs from the machine or the product, in words. */
  compatibility?: string;
  metadata: Record<string, string>;
  /** Tools the author expects it to use. The policy decides on each call all the same: this allows nothing. */
  allowedTools: string[];
  /** This runtime's own: a cron expression, from `metadata.schedule` or a `schedule` line. */
  schedule?: string;
  body: string;
};

/** A name the format allows: also the name of the skill's folder. */
export function isSkillName(name: string): boolean {
  return name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

/** Reads a SKILL.md and throws with the first thing in it that the format does not allow. */
export function parseSkill(raw: string, folder: string): SkillDocument {
  const [, header, body = ""] = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(raw) ?? [];
  if (header === undefined) throw new Error("SKILL.md must begin with frontmatter between two --- lines");
  const { name, description, license, compatibility, metadata, schedule, ...rest } = readYaml(header);
  if (typeof name !== "string" || !isSkillName(name))
    throw new Error("name must be 1 to 64 lowercase letters, digits and single hyphens between them");
  if (name !== folder) throw new Error(`name is ${name}, but its folder is ${folder}: they must be the same`);
  if (typeof description !== "string" || !description.trim()) throw new Error("description is missing");
  if (description.length > 1024) throw new Error("description is longer than 1,024 characters");
  if (license !== undefined && typeof license !== "string") throw new Error("license must be text");
  if (compatibility !== undefined && (typeof compatibility !== "string" || !compatibility.trim()))
    throw new Error("compatibility must be text");
  if (compatibility !== undefined && compatibility.length > 500)
    throw new Error("compatibility is longer than 500 characters");
  const extra = metadataOf(metadata);
  const cron = extra["schedule"] ?? (typeof schedule === "string" ? schedule : "");
  return {
    name,
    description: description.trim(),
    ...(license !== undefined ? { license } : {}),
    ...(compatibility !== undefined ? { compatibility } : {}),
    metadata: extra,
    allowedTools: toolsOf(rest["allowed-tools"]),
    ...(cron.trim() ? { schedule: cron.trim() } : {}),
    body: body.trim(),
  };
}

function metadataOf(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error("metadata must be a map of names to text");
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      // YAML reads 1.0 and true as a number and a boolean; authors mean the text.
      if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") return [key, String(item)];
      throw new Error(`metadata.${key} must be text`);
    }),
  );
}

/** Separated by spaces, but not inside brackets: `Bash(git add *) Read`. */
function toolsOf(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value !== "string") throw new Error("allowed-tools must be text, with a space between the tools");
  return value.match(/[^\s(]+(?:\([^)]*\))?/g) ?? [];
}

/**
 * Many published skills leave a description with a colon, or a cron line, without quotes,
 * which YAML refuses. Such a line is read again as plain text.
 */
function readYaml(header: string): Record<string, unknown> {
  const read = (text: string) => {
    const parsed: unknown = Bun.YAML.parse(text);
    if (!isRecord(parsed)) throw new Error("it must hold names and values");
    return parsed;
  };
  try {
    return read(header);
  } catch (error) {
    const quoted = header.replace(
      /^([A-Za-z][\w-]*):[ \t]+(?![|>"'[{])(\S.*?)[ \t]*$/gm,
      (_line, key: string, value: string) => `${key}: ${JSON.stringify(value)}`,
    );
    try {
      return read(quoted);
    } catch {
      throw new Error(`the frontmatter is not valid YAML: ${errorMessage(error)}`);
    }
  }
}
