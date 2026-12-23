import type { Config } from "../core/config.js";
import { listSkillFiles, listSkills, readSkillAt, readSkillFile, type Skill } from "../memory/skills.js";
import type { PluginHost } from "../plugins/host.js";
import { InputError } from "../util/errors.js";

/** The skills the agent can load: the operator's approved ones, and those of Agent Plugins as `<plugin>:<skill>`. */
export function installedSkills(config: Config, plugins: PluginHost | undefined): Skill[] {
  return [...listSkills(config.skillsDir), ...(plugins?.bundles.skills() ?? [])];
}

/** A skill's instructions with the names of its other files, or one of those files. */
export function loadSkill(config: Config, plugins: PluginHost | undefined, name: string, file: string): string {
  const skill = installedSkills(config, plugins).find((item) => item.name === name);
  if (!skill) throw new InputError(`unknown skill: ${name}`);
  if (file) return readSkillFile(skill.dir, file);
  const text = readSkillAt(skill.dir);
  const files = listSkillFiles(skill.dir);
  if (files.length === 0) return text;
  return [
    text.trimEnd(),
    "",
    "---",
    "Other files of this skill. Load one with read_skill and its path as file, when the instructions refer to it. To run a script, load it, write it to the workspace and run it there.",
    ...files.map((item) => `- ${item}`),
  ].join("\n");
}
