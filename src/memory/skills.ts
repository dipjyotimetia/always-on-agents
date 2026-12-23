import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "../util/frontmatter.js";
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
      const {
        meta: { description },
      } = parseFrontmatter(readFileSync(file, "utf8"));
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

/** The optional `schedule:` cron in a skill's frontmatter, used by `nightporter skill schedule`. */
export function skillSchedule(dir: string, name: string): string | undefined {
  const {
    meta: { schedule },
  } = parseFrontmatter(readSkill(dir, name));
  return schedule?.trim() || undefined;
}

/** In a pending skill's folder: the session that proposed it had read untrusted content. */
const UNTRUSTED_MARK = "UNTRUSTED";

/** True when a pending skill was proposed by a session that had read untrusted content. */
export function skillFromUntrusted(dir: string): boolean {
  return existsSync(path.join(dir, UNTRUSTED_MARK));
}

/**
 * Store a skill for review. A different proposal already waiting under this name is
 * never replaced: approval goes by name, so the operator could install text they did not read.
 */
export function proposeSkill(
  pendingDir: string,
  name: string,
  content: string,
  opts: { untrusted?: boolean } = {},
): string {
  if (!NAME.test(name)) throw new Error("skill name must be lowercase letters, digits and hyphens");
  if (content.length > 40_000) throw new Error("skill is larger than 40,000 characters");
  const {
    meta: { description },
  } = parseFrontmatter(content);
  if (!description) throw new Error("SKILL.md needs frontmatter with a description");
  const dir = path.join(pendingDir, name);
  const file = path.join(dir, "SKILL.md");
  if (existsSync(file) && readFileSync(file, "utf8") !== content) {
    throw new Error(
      `another version of ${name} is waiting for review; propose this under a new name, or wait until the operator decides`,
    );
  }
  mkdirSync(dir, { recursive: true });
  if (opts.untrusted) writeFileSync(path.join(dir, UNTRUSTED_MARK), "");
  writeFileSync(file, content, "utf8");
  return `proposed skill ${name}; an operator must approve it with: nightporter skill approve ${name}`;
}

export function approveSkill(skillsDir: string, pendingDir: string, name: string): void {
  if (!NAME.test(name)) throw new InputError("invalid skill name");
  const from = path.join(pendingDir, name);
  if (!existsSync(from)) throw new InputError(`no pending skill named ${name}`);
  mkdirSync(skillsDir, { recursive: true });
  rmSync(path.join(from, UNTRUSTED_MARK), { force: true });
  const to = path.join(skillsDir, name);
  rmSync(to, { recursive: true, force: true });
  renameSync(from, to);
}

export function rejectSkill(pendingDir: string, name: string): void {
  if (!NAME.test(name)) throw new InputError("invalid skill name");
  rmSync(path.join(pendingDir, name), { recursive: true, force: true });
}
