import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "../agent/custom-agents.js";
import { InputError } from "../util/errors.js";

/**
 * Skills are folders holding a SKILL.md with name and description frontmatter.
 * Approved skills live in DATA_DIR/skills. The agent can only propose new ones
 * into DATA_DIR/skills-pending; an operator approves them with the CLI.
 */
export type Skill = { name: string; description: string; dir: string };

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function listSkills(dir: string): Skill[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && NAME.test(entry.name))
    .flatMap((entry) => {
      const file = path.join(dir, entry.name, "SKILL.md");
      if (!existsSync(file)) return [];
      const { meta: { description } } = parseFrontmatter(readFileSync(file, "utf8"));
      return [{ name: entry.name, description: description ?? "", dir: path.join(dir, entry.name) }];
    });
}

export function readSkill(dir: string, name: string): string {
  if (!NAME.test(name)) throw new InputError("invalid skill name");
  const file = path.join(dir, name, "SKILL.md");
  if (!existsSync(file)) throw new InputError(`unknown skill: ${name}`);
  return readFileSync(file, "utf8");
}

/** True when an approved skill with this name is installed. */
export function skillExists(dir: string, name: string): boolean {
  return NAME.test(name) && existsSync(path.join(dir, name, "SKILL.md"));
}

/** The optional `schedule:` cron in a skill's frontmatter, used by `always-on skill schedule`. */
export function skillSchedule(dir: string, name: string): string | undefined {
  const { meta: { schedule } } = parseFrontmatter(readSkill(dir, name));
  return schedule?.trim() || undefined;
}

export function proposeSkill(pendingDir: string, name: string, content: string): string {
  if (!NAME.test(name)) throw new Error("skill name must be lowercase letters, digits and hyphens");
  if (content.length > 40_000) throw new Error("skill is larger than 40,000 characters");
  const { meta: { description } } = parseFrontmatter(content);
  if (!description) throw new Error("SKILL.md needs frontmatter with a description");
  const dir = path.join(pendingDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
  return `proposed skill ${name}; an operator must approve it with: always-on skill approve ${name}`;
}

export function approveSkill(skillsDir: string, pendingDir: string, name: string): void {
  if (!NAME.test(name)) throw new InputError("invalid skill name");
  const from = path.join(pendingDir, name);
  if (!existsSync(from)) throw new InputError(`no pending skill named ${name}`);
  mkdirSync(skillsDir, { recursive: true });
  const to = path.join(skillsDir, name);
  rmSync(to, { recursive: true, force: true });
  renameSync(from, to);
}

export function rejectSkill(pendingDir: string, name: string): void {
  if (!NAME.test(name)) throw new InputError("invalid skill name");
  rmSync(path.join(pendingDir, name), { recursive: true, force: true });
}
