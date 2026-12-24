import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { errorMessage, InputError } from "../util/errors.js";
import { isSkillName, parseSkill, type SkillDocument } from "./skill-format.js";

/**
 * Skills are folders holding a SKILL.md in the Agent Skills format, and any other files
 * it refers to. Approved skills live in DATA_DIR/skills. The agent can only propose new
 * ones into DATA_DIR/skills-pending; an operator approves them with the CLI.
 */
export type Skill = Omit<SkillDocument, "body"> & { dir: string };

export type SkillProblem = { name: string; problem: string };

/** The skills in a folder, and the folders in it whose SKILL.md is not used because it breaks the format. */
export function scanSkills(dir: string): { skills: Skill[]; problems: SkillProblem[] } {
  const skills: Skill[] = [];
  const problems: SkillProblem[] = [];
  if (!existsSync(dir)) return { skills, problems };
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const at = path.join(dir, entry.name);
    if (!entry.isDirectory() || !existsSync(path.join(at, "SKILL.md"))) continue;
    try {
      const { body: _body, ...skill } = parseSkill(readFileSync(within(at, "SKILL.md"), "utf8"), entry.name);
      skills.push({ ...skill, dir: at });
    } catch (error) {
      problems.push({ name: entry.name, problem: errorMessage(error) });
    }
  }
  return { skills, problems };
}

export const listSkills = (dir: string): Skill[] => scanSkills(dir).skills;

/** The text of the SKILL.md in a skill's own folder. */
export function readSkillAt(skillDir: string): string {
  return readFileSync(within(skillDir, "SKILL.md"), "utf8");
}

export function readSkill(dir: string, name: string): string {
  if (!isSkillName(name)) throw new InputError("invalid skill name");
  if (!skillExists(dir, name)) throw new InputError(`unknown skill: ${name}`);
  return readSkillAt(path.join(dir, name));
}

/** The real path of a file in a skill's folder. A link or a `..` that leaves the folder is refused. */
function within(skillDir: string, file: string): string {
  const target = path.resolve(skillDir, file);
  if (!existsSync(target)) throw new InputError(`the skill has no file ${file}`);
  const relative = path.relative(realpathSync(skillDir), realpathSync(target));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative))
    throw new InputError(`${file} is outside the skill's folder`);
  return realpathSync(target);
}

const MAX_FILE_BYTES = 100_000;
const MAX_LISTED = 100;

/** One of the files a skill refers to, by its path from the skill's folder. */
export function readSkillFile(skillDir: string, file: string): string {
  const target = within(skillDir, file);
  const stat = statSync(target);
  if (!stat.isFile()) throw new InputError(`${file} is not a file`);
  if (stat.size > MAX_FILE_BYTES) throw new InputError(`${file} is larger than ${MAX_FILE_BYTES} bytes`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(target));
  } catch {
    throw new InputError(`${file} is not a text file`);
  }
}

/** The files next to SKILL.md, by their paths from the skill's folder. */
export function listSkillFiles(skillDir: string): string[] {
  return readdirSync(skillDir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(skillDir, path.join(entry.parentPath, entry.name)))
    .filter((file) => file !== "SKILL.md" && file !== UNTRUSTED_MARK)
    .sort()
    .slice(0, MAX_LISTED);
}

/** True when an approved skill with this name is installed. */
export function skillExists(dir: string, name: string): boolean {
  return isSkillName(name) && existsSync(path.join(dir, name, "SKILL.md"));
}

/** The optional cron in a skill's frontmatter, used by `nightporter skill schedule`. */
export function skillSchedule(dir: string, name: string): string | undefined {
  return parseSkill(readSkill(dir, name), name).schedule;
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
  if (!isSkillName(name)) throw new Error("skill name must be lowercase letters, digits and hyphens");
  if (content.length > 40_000) throw new Error("skill is larger than 40,000 characters");
  parseSkill(content, name);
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
  if (!isSkillName(name)) throw new InputError("invalid skill name");
  const from = path.join(pendingDir, name);
  if (!existsSync(from)) throw new InputError(`no pending skill named ${name}`);
  mkdirSync(skillsDir, { recursive: true });
  rmSync(path.join(from, UNTRUSTED_MARK), { force: true });
  const to = path.join(skillsDir, name);
  // A proposal is a SKILL.md alone: the files that the installed version brought stay with the new one.
  if (existsSync(to)) cpSync(to, from, { recursive: true, force: false, verbatimSymlinks: true });
  rmSync(to, { recursive: true, force: true });
  renameSync(from, to);
}

export function rejectSkill(pendingDir: string, name: string): void {
  if (!isSkillName(name)) throw new InputError("invalid skill name");
  const dir = path.join(pendingDir, name);
  if (!existsSync(dir)) throw new InputError(`no pending skill named ${name}`);
  rmSync(dir, { recursive: true, force: true });
}
