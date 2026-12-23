import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { scanSkills, type Skill } from "../../memory/skills.js";
import type { McpServerSpec } from "../../tools/mcp.js";
import { errorMessage } from "../../util/errors.js";
import { readHooks, type HookHandler } from "./hooks.js";
import { insidePlugin, readManifest, type PluginFolders } from "./manifest.js";
import { readServers } from "./mcp.js";

/** An Agent Plugin: a folder with a plugin.json that brings skills, MCP servers and hooks. */
export type Bundle = PluginFolders & {
  name: string;
  title: string;
  version: string | undefined;
  description: string;
  skills: Skill[];
  /** By the names their tools carry. */
  servers: Map<string, McpServerSpec>;
  handlers: HookHandler[];
  /** Fields that were passed over; nothing is wrong. */
  notes: string[];
  /** What was left out, and why. The rest of the plugin works. */
  problems: string[];
};

/** Reads a plugin's folder and makes the one for its data. Throws when plugin.json is unusable; a part that is broken only leaves that part out. */
export function loadBundle(folder: string, data: string, name: string): Bundle {
  const folders = { root: realpathSync(folder), data };
  const { manifest, notes } = readManifest(folders.root);
  if (manifest.name !== name) throw new Error(`plugin.json names ${manifest.name}, not ${name}`);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const problems: string[] = [];
  const part = <T>(file: string, fallback: T, read: () => T): T => {
    if (!existsSync(path.join(folders.root, file))) return fallback;
    try {
      return read();
    } catch (error) {
      problems.push(errorMessage(error));
      return fallback;
    }
  };
  const skills = part("skills", [], () => readSkills(folders.root, problems));
  const mcp = part("mcp.json", { servers: new Map<string, McpServerSpec>(), problems: [] }, () => readServers(folders));
  const hooks = part("hooks.json", { handlers: [], problems: [] }, () => readHooks(folders));
  problems.push(...mcp.problems, ...hooks.problems);
  return {
    ...folders,
    name,
    title: manifest.displayName?.trim() || name,
    version: manifest.version,
    description: manifest.description ?? "",
    skills,
    servers: new Map([...mcp.servers].map(([server, spec]) => [serverName(name, server), spec])),
    handlers: hooks.handlers,
    notes,
    problems,
  };
}

function readSkills(root: string, problems: string[]): Skill[] {
  const dir = insidePlugin(root, "./skills");
  if (!statSync(dir).isDirectory()) throw new Error("skills is not a folder");
  const found = scanSkills(dir);
  problems.push(...found.problems.map((item) => `skill ${item.name}: ${item.problem}`));
  // A linked folder is not a plain one, so the scan passes over it; say so rather than lose it without a word.
  const linked = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink());
  problems.push(...linked.map((entry) => `skill ${entry.name}: it is a link; copy the folder instead`));
  return found.skills;
}

/** `<plugin>-<server>` in the letters and the length a server name may have, with a hash when that changes it. */
function serverName(plugin: string, server: string): string {
  const plain = `${plugin}-${server}`;
  const name = plain.replace(/[^A-Za-z0-9-]/g, "-");
  if (name === plain && name.length <= 32) return name;
  return `${name.slice(0, 25)}-${createHash("sha256").update(plain).digest("hex").slice(0, 6)}`;
}
