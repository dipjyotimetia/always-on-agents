/** Choosing the next version, writing its notes, and telling the operator about a new release. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { changeList, lastRelease, nextVersion, releaseNotes, schemaProblem } from "../scripts/release.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { openDb, type Db } from "../src/core/db.js";
import { ReleaseWatcher } from "../src/ops/releases.js";
import type { UpdateStatus } from "../src/http/ui/types.js";

describe("next version", () => {
  it("counts up from the newest stable tag, in number order", () => {
    const tags = ["v0.9.0", "v0.10.1", "v0.11.0-rc.1", "v0.2.0", "vnext", "v01.0.0"];
    expect(lastRelease(tags)).toBe("v0.10.1");
    expect(nextVersion(tags, "patch", false, "x")).toBe("0.10.2");
    expect(nextVersion(tags, "minor", false, "x")).toBe("0.11.0");
    expect(nextVersion(tags, "major", false, "x")).toBe("1.0.0");
    expect(nextVersion(tags, "minor", true, "x")).toBe("0.11.0-rc.2");
    expect(nextVersion(tags, "major", true, "x")).toBe("1.0.0-rc.1");
  });

  it("starts with the version in package.json", () => {
    expect(nextVersion([], "major", false, "0.1.0")).toBe("0.1.0");
    expect(nextVersion([], "minor", true, "0.1.0")).toBe("0.1.0-rc.1");
    expect(nextVersion(["v0.1.0-rc.1"], "minor", false, "0.1.0-rc.1")).toBe("0.1.0");
  });

  it("refuses a release that nobody could update to", () => {
    expect(schemaProblem(undefined, 6, "patch", false)).toBeUndefined();
    expect(schemaProblem(6, 6, "patch", false)).toBeUndefined();
    expect(schemaProblem(6, 7, "minor", false)).toContain("changed from 6 to 7");
    expect(schemaProblem(6, 7, "patch", true)).toContain("not a patch");
    expect(schemaProblem(6, 7, "minor", true)).toBeUndefined();
  });
});

const GENERATED = `## What's Changed
* Answer @claude in \`@x\` by @me in https://github.com/a/b/pull/61
* Fix a thing in the UI by @renovate[bot] in https://github.com/a/b/pull/62

## New Contributors
* @me made their first contribution in https://github.com/a/b/pull/61

**Full Changelog**: https://github.com/a/b/compare/v1...v2`;

describe("release notes", () => {
  it("lists each pull request once, and notifies nobody", () => {
    expect(changeList(GENERATED)).toBe(
      "- Answer `@claude` in `@x` ([#61](https://github.com/a/b/pull/61))\n" +
        "- Fix a thing in the UI ([#62](https://github.com/a/b/pull/62))",
    );
  });
});

describe("release watcher", () => {
  const DAY = 24 * 3_600_000;
  const now = Date.parse("2027-01-10T00:00:00Z");
  let root: string;
  let config: Config;
  let db: Db;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "nightporter-releases-"));
    config = loadConfig({ dataDir: root, dbPath: path.join(root, "runtime.db") });
    db = openDb(config.dbPath);
  });
  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const release = (version: string, { newDatabase = false, days = 3, ...rest } = {}) => ({
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: new Date(now - days * DAY).toISOString(),
    body: `${releaseNotes({ summary: `About ${version}`, changes: "- x", first: false, newDatabase })}\n## Downloads\ntable`,
    ...rest,
  });
  const github = (latest: string | undefined, releases: object[]) => (url: string) => {
    if (!url.endsWith("/latest")) return Promise.resolve(Response.json(releases));
    const page = new Response(null);
    Object.defineProperty(page, "url", {
      value: url.replace("/latest", latest === undefined ? "" : `/tag/v${latest}`),
    });
    return Promise.resolve(page);
  };
  const watcher = (version: string, fetcher: ReturnType<typeof github>, packaging: UpdateStatus["packaging"]) =>
    new ReleaseWatcher(db, config, fetcher, {
      version,
      commit: null,
      packaging,
      bun: "",
      platform: "linux",
      arch: "x64",
    });
  const told = () =>
    db
      .query<{ body: string }, []>("SELECT body FROM outbox ORDER BY id")
      .all()
      .map((row) => row.body);

  it("shows what is new, without drafts, candidates and releases that are not verified yet", async () => {
    const list = [
      release("0.10.0"),
      release("0.9.0"),
      release("0.11.0"),
      { ...release("0.12.0"), draft: true },
      { ...release("0.10.0"), tag_name: "v0.10.1-rc.1", prerelease: true },
      release("0.2.0"),
    ];
    const status = await watcher("0.9.0", github("0.10.0", list), "executable").check(now);
    expect(status).toMatchObject({ latest: "0.10.0", available: true, newDatabase: false, error: null });
    expect(status.releases.map((item) => [item.version, item.newer])).toEqual([
      ["0.10.0", true],
      ["0.9.0", false],
      ["0.2.0", false],
    ]);
    expect(status.releases[0]?.notes).toBe("About 0.10.0\n\n### What changed\n\n- x");
  });

  it("says that a release on the way cannot open the data", async () => {
    const list = [release("0.3.0"), release("0.2.0", { newDatabase: true }), release("0.1.0")];
    const fetcher = github("0.3.0", list);
    const old = watcher("0.1.0", fetcher, "executable");
    expect((await old.check(now)).newDatabase).toBe(true);
    old.tell(now);
    expect(told()[0]).toContain("cannot open your current data");
    expect((await watcher("0.2.0", fetcher, "executable").check(now)).newDatabase).toBe(false);
  });

  it("tells the operator once for each release, after nightly updates had their turn", async () => {
    const fresh = watcher("0.1.0", github("0.2.0", [release("0.2.0", { days: 1 })]), "container");
    await fresh.check(now);
    fresh.tell(now);
    expect(told()).toEqual([]);
    fresh.tell(now + DAY);
    fresh.tell(now + 2 * DAY);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain("./scripts/setup.sh update");
  });

  it("keeps what it knew when GitHub does not answer, and does not ask again at once", async () => {
    let calls = 0;
    let up = true;
    const good = github("0.2.0", [release("0.2.0")]);
    const flaky = watcher(
      "0.1.0",
      (url) => {
        calls++;
        return up ? good(url) : Promise.resolve(new Response("", { status: 403 }));
      },
      "source",
    );
    await flaky.check(now);
    await flaky.check(now + 1_000);
    expect(calls).toBe(2);
    up = false;
    const status = await flaky.check(now + DAY);
    expect(status).toMatchObject({ latest: "0.2.0", available: true, checkedAt: new Date(now).toISOString() });
    expect(status.error).toContain("HTTP 403");
  });

  it("knows of a new release also while GitHub's API refuses this address", async () => {
    const page = github("0.2.0", []);
    const limited = (url: string) =>
      url.includes("api.github.com") ? Promise.resolve(new Response("", { status: 403 })) : page(url);
    const status = await watcher("0.1.0", limited, "executable").check(now);
    expect(status).toMatchObject({ latest: "0.2.0", available: true, checkedAt: new Date(now).toISOString() });
    expect(status.error).toContain(
      "release notes could not be read, and they say whether a release opens your current data: GitHub is limiting",
    );
  });

  it("says that nothing has been released", async () => {
    const status = await watcher("0.1.0", github(undefined, []), "source").check(now);
    expect(status).toMatchObject({ latest: null, available: false, error: null, releases: [] });
  });
});
