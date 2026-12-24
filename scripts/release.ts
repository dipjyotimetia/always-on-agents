#!/usr/bin/env bun
/**
 * Decides the next release: its version, and the notes people read in the control UI and on GitHub.
 * Run by .github/workflows/new-release.yml, which then makes the tag. Nothing is changed here but
 * package.json, and that only with --write.
 *
 *   bun scripts/release.ts --bump patch|minor|major [--prerelease] [--new-database] [--write] [--notes FILE]
 *
 * RELEASE_SUMMARY is text for the top of the notes. GITHUB_REPOSITORY and GH_TOKEN let it ask GitHub
 * for the pull requests since the last release.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { SCHEMA_VERSION } from "../src/core/schema-version.js";
import { NEW_DATABASE, NOTES_END } from "../src/ops/releases.js";
import { recordOrEmpty, stringField, tryParseJson } from "../src/util/json.js";
import { asError } from "../src/util/errors.js";

const BUMPS = ["patch", "minor", "major"] as const;
type Bump = (typeof BUMPS)[number];

const NUMBER = "(?:0|[1-9]\\d*)";
const TAG = new RegExp(`^v(${NUMBER}\\.${NUMBER}\\.${NUMBER})(?:-rc\\.(${NUMBER}))?$`);

type Tag = { name: string; base: string; candidate: number | undefined };

function parseTag(name: string): Tag | undefined {
  const match = TAG.exec(name);
  if (!match?.[1]) return undefined;
  return { name, base: match[1], candidate: match[2] === undefined ? undefined : Number(match[2]) };
}

/** The newest stable tag, such as v0.2.0. */
export function lastRelease(tags: readonly string[]): string | undefined {
  return tags
    .map(parseTag)
    .filter((tag) => tag !== undefined && tag.candidate === undefined)
    .sort((a, b) => Bun.semver.order(a?.base ?? "", b?.base ?? ""))
    .at(-1)?.name;
}

/** The version after TAGS. The first release takes the one in package.json. */
export function nextVersion(tags: readonly string[], bump: Bump, prerelease: boolean, inPackage: string): string {
  const last = lastRelease(tags);
  const [major = 0, minor = 0, patch = 0] = (last ?? "").replace(/^v/, "").split(".").map(Number);
  const base = !last
    ? inPackage.replace(/-.*$/, "")
    : bump === "major"
      ? `${major + 1}.0.0`
      : bump === "minor"
        ? `${major}.${minor + 1}.0`
        : `${major}.${minor}.${patch + 1}`;
  if (!prerelease) return base;
  const taken = tags.map(parseTag).flatMap((tag) => (tag?.base === base ? [tag.candidate ?? 0] : []));
  return `${base}-rc.${Math.max(0, ...taken) + 1}`;
}

/** Why a release may not be made this way, or undefined when it may. */
export function schemaProblem(before: number | undefined, now: number, bump: Bump, accepted: boolean) {
  if (before === undefined || before === now) return undefined;
  if (!accepted)
    return (
      `The database format changed from ${before} to ${now} since the last release. ` +
      "`nightporter update` refuses such a release, so nobody could move to it without losing their data. " +
      'Add a way to move the data first, or tick "People must start with an empty database" to release anyway.'
    );
  return bump === "patch" ? "A new database format is not a patch: choose minor or major." : undefined;
}

/** GitHub's generated list, as one line for each pull request. An @name in a title would notify a stranger. */
export function changeList(generated: string): string {
  const [changes = ""] = generated.split(/^## New Contributors/m);
  return [...changes.matchAll(/^[*-] (.+?) (?:by @\S+ )?in (https:\/\/github\.com\/\S+\/pull\/(\d+))\s*$/gm)]
    .map(
      ([, title = "", url = "", number = ""]) =>
        `- ${title.replace(/(?<![\w`])@[\w-]+/g, "`$&`")} ([#${number}](${url}))`,
    )
    .join("\n");
}

export function releaseNotes(input: {
  summary: string;
  changes: string;
  first: boolean;
  newDatabase: boolean;
}): string {
  const parts = [
    input.summary.trim().replaceAll("<!--", ""),
    input.newDatabase
      ? `${NEW_DATABASE}\n**This version cannot open your existing data.** \`nightporter update\` will not install it. Keep the version you have, or start with an empty \`DATA_DIR\`.`
      : "",
    input.first ? "The first release of Nightporter." : `### What changed\n\n${input.changes || "- Maintenance only."}`,
  ];
  return `${parts.filter(Boolean).join("\n\n")}\n\n${NOTES_END}\n`;
}

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args]);
  if (!result.success) throw new Error(`git ${args[0]}: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

const schemaAt = (tag: string) =>
  Number(/SCHEMA_VERSION = (\d+)/.exec(git("show", `${tag}:src/core/schema-version.ts`))?.[1]);

async function changesSince(last: string, version: string, commit: string): Promise<string> {
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token } = process.env;
  if (!repository || !token) throw new Error("GITHUB_REPOSITORY and GH_TOKEN are needed to list the changes");
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/generate-notes`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "nightporter" },
    body: JSON.stringify({ tag_name: `v${version}`, target_commitish: commit, previous_tag_name: last }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub could not list the changes: HTTP ${response.status}`);
  return changeList(stringField(recordOrEmpty(tryParseJson(await response.text())), "body") ?? "");
}

async function main(args: readonly string[]): Promise<void> {
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const bump = BUMPS.find((name) => name === option("--bump"));
  if (!bump) throw new Error(`--bump must be one of ${BUMPS.join(", ")}`);
  const accepted = args.includes("--new-database");
  const tags = git("tag", "--list", "v*").split("\n").filter(Boolean);
  const here = git("tag", "--points-at", "HEAD")
    .split("\n")
    .map(parseTag)
    .filter((tag) => tag !== undefined);
  const prerelease = args.includes("--prerelease");
  // A candidate that proved itself becomes the release from the same commit.
  const repeated = here.find((tag) => prerelease || tag.candidate === undefined);
  if (repeated)
    throw new Error(
      `Nothing has changed since ${repeated.name}. If its release did not finish, open that Release run and choose "Re-run failed jobs".`,
    );

  const last = lastRelease(tags);
  const text = readFileSync("package.json", "utf8");
  const current = stringField(recordOrEmpty(tryParseJson(text)), "version") ?? "";
  const version = nextVersion(tags, bump, prerelease, current);
  if (tags.includes(`v${version}`)) throw new Error(`v${version} exists already`);
  const before = last ? schemaAt(last) : undefined;
  const problem = schemaProblem(before, SCHEMA_VERSION, bump, accepted);
  if (problem) throw new Error(problem);

  const notes = releaseNotes({
    summary: process.env["RELEASE_SUMMARY"] ?? "",
    changes: last ? await changesSince(last, version, git("rev-parse", "HEAD")) : "",
    first: !last,
    newDatabase: before !== undefined && before !== SCHEMA_VERSION,
  });
  if (args.includes("--write") && version !== current)
    writeFileSync("package.json", text.replace(`"version": "${current}"`, `"version": "${version}"`));
  const file = option("--notes");
  if (file) writeFileSync(file, notes);
  const output = process.env["GITHUB_OUTPUT"];
  if (output) appendFileSync(output, `version=${version}\ntag=v${version}\n`);
  console.log(`${last ?? "no release"} -> v${version}\n\n${notes}`);
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    const { message } = asError(error);
    console.error(process.env["GITHUB_ACTIONS"] ? `::error::${message}` : `error: ${message}`);
    process.exitCode = 1;
  });
}
