import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { executeTool } from "../src/agent/tool-registry.js";
import type { ToolResult } from "../src/agent/types.js";
import { listCatalog } from "../src/http/ui/api.js";
import { isSkillName, parseSkill } from "../src/memory/skill-format.js";
import {
  approveSkill,
  listSkillFiles,
  proposeSkill,
  readSkillFile,
  scanSkills,
  skillSchedule,
} from "../src/memory/skills.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";

/** The Agent Skills format, https://agentskills.io/specification. */

let root: string;
let runtime: Runtime | undefined;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-skills-"));
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  rmSync(root, { recursive: true, force: true });
});

const doc = (...lines: string[]) => ["---", ...lines, "---", "Do it."].join("\n");

function put(folder: string, files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(folder, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return folder;
}

describe("SKILL.md", () => {
  it("reads every field of the format", () => {
    const text = doc(
      "name: pdf-tools",
      "description: Fill in PDF forms. Use it when a PDF is named.",
      "license: Apache-2.0",
      "compatibility: Needs qpdf and network access",
      "metadata:",
      "  author: example-org",
      '  version: "1.0"',
      "  stable: true",
      "allowed-tools: Bash(git add *) Read Bash(jq:*)",
    );
    expect(parseSkill(text, "pdf-tools")).toEqual({
      name: "pdf-tools",
      description: "Fill in PDF forms. Use it when a PDF is named.",
      license: "Apache-2.0",
      compatibility: "Needs qpdf and network access",
      metadata: { author: "example-org", version: "1.0", stable: "true" },
      allowedTools: ["Bash(git add *)", "Read", "Bash(jq:*)"],
      body: "Do it.",
    });
  });

  it("reads long and quoted YAML text, Windows line ends and a byte order mark", () => {
    const text = `\uFEFF${doc("name: a", "description: >-", "  One line", "  and more.")}`.replaceAll("\n", "\r\n");
    expect(parseSkill(text, "a").description).toBe("One line and more.");
    expect(parseSkill(doc("name: a", 'description: "x: y"'), "a").description).toBe("x: y");
  });

  it("accepts a description with a colon that has no quotes, as many published skills have", () => {
    expect(parseSkill(doc("name: a", "description: Use when: always"), "a").description).toBe("Use when: always");
  });

  it.each([
    ["a", true],
    ["pdf-processing", true],
    ["x".repeat(64), true],
    ["x".repeat(65), false],
    ["", false],
    ["PDF", false],
    ["-pdf", false],
    ["pdf-", false],
    ["pdf--tools", false],
    ["pdf_tools", false],
    ["../up", false],
  ])("name %p allowed: %p", (name, allowed) => {
    expect(isSkillName(name)).toBe(allowed);
  });

  it.each([
    ["no frontmatter", "Do it.", /frontmatter/],
    ["no name", doc("description: d"), /name must be/],
    ["another name than the folder's", doc("name: b", "description: d"), /must be the same/],
    ["no description", doc("name: a"), /description is missing/],
    ["an empty description", doc("name: a", 'description: " "'), /description is missing/],
    ["a description over 1,024 characters", doc("name: a", `description: ${"x".repeat(1025)}`), /1,024/],
    ["compatibility over 500", doc("name: a", "description: d", `compatibility: ${"x".repeat(501)}`), /500/],
    ["metadata that is a list", doc("name: a", "description: d", "metadata: [x]"), /metadata/],
    ["nested metadata", doc("name: a", "description: d", "metadata:", "  x:", "    y: z"), /metadata\.x/],
    ["a list of allowed tools", doc("name: a", "description: d", "allowed-tools: [Read]"), /allowed-tools/],
  ])("refuses %s", (_what, text, problem) => {
    expect(() => parseSkill(text, "a")).toThrow(problem);
  });

  it("takes a schedule from metadata, and from the line older skills have", () => {
    const at = (name: string, ...lines: string[]) =>
      put(root, { [`${name}/SKILL.md`]: doc(`name: ${name}`, "description: d", ...lines) });
    at("new", "metadata:", '  schedule: "0 7 * * *"');
    at("old", "schedule: 0 8 * * *");
    at("none");
    expect(["new", "old", "none"].map((name) => skillSchedule(root, name))).toEqual([
      "0 7 * * *",
      "0 8 * * *",
      undefined,
    ]);
  });
});

describe("skill folders", () => {
  it("uses the good ones and says what is wrong with the others", () => {
    put(root, {
      "good/SKILL.md": doc("name: good", "description: d"),
      "bad/SKILL.md": doc("name: other", "description: d"),
      "no-skill/README.md": "x",
    });
    const { skills, problems } = scanSkills(root);
    expect(skills.map((skill) => skill.name)).toEqual(["good"]);
    expect(problems.map((item) => item.name)).toEqual(["bad"]);
  });

  it("reads the files next to SKILL.md and nothing outside the folder", () => {
    const skill = put(path.join(root, "s"), {
      "SKILL.md": doc("name: s", "description: d"),
      "references/REFERENCE.md": "details",
      "scripts/run.py": "print(1)",
      "assets/logo.bin": "x",
    });
    writeFileSync(path.join(skill, "assets/logo.bin"), Buffer.from([0xff, 0xfe, 0x00]));
    put(root, { "secret.txt": "secret" });
    symlinkSync(path.join(root, "secret.txt"), path.join(skill, "link.txt"));
    expect(listSkillFiles(skill)).toEqual(["assets/logo.bin", "references/REFERENCE.md", "scripts/run.py"]);
    expect(readSkillFile(skill, "references/REFERENCE.md")).toBe("details");
    expect(() => readSkillFile(skill, "../secret.txt")).toThrow(/outside/);
    expect(() => readSkillFile(skill, path.join(root, "secret.txt"))).toThrow(/outside/);
    expect(() => readSkillFile(skill, "link.txt")).toThrow(/outside/);
    expect(() => readSkillFile(skill, "scripts")).toThrow(/not a file/);
    expect(() => readSkillFile(skill, "assets/logo.bin")).toThrow(/not a text file/);
    expect(() => readSkillFile(skill, "gone.md")).toThrow(/no file/);
  });

  it("keeps the files of an installed skill when a better version of its text is approved", () => {
    const [skills, pending] = [path.join(root, "skills"), path.join(root, "pending")];
    const installed = put(path.join(skills, "report"), {
      "SKILL.md": doc("name: report", "description: Old"),
      "references/style.md": "plain words",
    });
    proposeSkill(pending, "report", doc("name: report", "description: New"));
    approveSkill(skills, pending, "report");
    expect(scanSkills(skills).skills.map((item) => item.description)).toEqual(["New"]);
    expect(readSkillFile(installed, "references/style.md")).toBe("plain words");
    expect(scanSkills(pending).skills).toEqual([]);
  });

  it("does not store a proposal that breaks the format", () => {
    expect(() => proposeSkill(root, "a", doc("description: d"))).toThrow(/name must be/);
    expect(scanSkills(root)).toEqual({ skills: [], problems: [] });
  });
});

describe("read_skill", () => {
  it("loads the instructions first and the other files on demand, and shows broken skills to the operator", () => {
    runtime = createRuntime({
      config: { dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), brain: "mock" },
    });
    const { config, db } = runtime;
    put(config.skillsDir, {
      "s/SKILL.md": doc("name: s", "description: d"),
      "s/references/more.md": "more",
      "bad/SKILL.md": "nothing",
    });
    const read = (args: Record<string, string>): ToolResult =>
      executeTool(
        { db, config, inboxId: "default", sessionKey: "s" },
        { id: "1", name: "read_skill", arguments: args },
      );
    expect(read({ name: "s" }).content).toMatch(/Do it\.[\s\S]*- references\/more\.md$/);
    expect(read({ name: "s", file: "references/more.md" }).content).toBe("more");
    expect(read({ name: "bad" })).toMatchObject({ ok: false, content: "unknown skill: bad" });
    expect(listCatalog(config).problems).toEqual([expect.stringContaining("skill bad")]);
  });
});
