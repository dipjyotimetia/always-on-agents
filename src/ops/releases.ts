import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { buildReport } from "../core/version.js";
import type { ReleaseNotes, UpdateStatus } from "../http/ui/types.js";
import { enqueueOutbox } from "../outbox/store.js";
import { errorMessage } from "../util/errors.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { log } from "./log.js";
import { compareVersions, githubJson, isNewer, latestVersion, type Fetch } from "./update.js";

/**
 * Tells the operator about new releases: the running version, the newest one and what changed in
 * between. It only looks. Installing is `nightporter update`, or setup.sh for Docker.
 */

/** What the release workflow writes into a release's text (scripts/release.ts). */
export const NOTES_END = "<!-- nightporter:notes-end -->";
export const NEW_DATABASE = "<!-- nightporter:new-database -->";

const FIRST_CHECK_MS = 60_000;
const CHECK_EVERY_MS = 6 * 3_600_000;
/** GitHub's API allows 60 requests an hour from one address without an account, and a check takes one. */
const MIN_BETWEEN_MS = 60_000;
/** By then a nightly update has installed it, so only those who update by hand get the message. */
const TELL_AFTER_MS = 26 * 3_600_000;
const MAX_NOTES = 20_000;
const MAX_RELEASES = 20;

/** How to update each kind of installation. */
export const UPDATE_COMMANDS: Record<UpdateStatus["packaging"], string> = {
  executable: "nightporter update",
  container: "./scripts/setup.sh update",
  source: "git pull && bun install --frozen-lockfile && bun run build",
};

type Release = Omit<ReleaseNotes, "newer"> & { newDatabase: boolean };

function readRelease(value: unknown): Release | undefined {
  const row = recordOrEmpty(value);
  const tag = stringField(row, "tag_name") ?? "";
  if (row["draft"] !== false || row["prerelease"] !== false || !/^v\d+\.\d+\.\d+$/.test(tag)) return undefined;
  const body = stringField(row, "body") ?? "";
  const [notes = ""] = body.split(NOTES_END);
  return {
    version: tag.slice(1),
    publishedAt: stringField(row, "published_at") ?? null,
    url: `https://github.com/dipjyotimetia/nightporter/releases/tag/${tag}`,
    notes: notes.replaceAll(NEW_DATABASE, "").trim().slice(0, MAX_NOTES),
    newDatabase: body.includes(NEW_DATABASE),
  };
}

/** Published stable releases, newest version first. */
async function listReleases(fetcher: Fetch): Promise<Release[]> {
  const response = await githubJson("releases?per_page=50", fetcher);
  const rows = response === undefined ? [] : tryParseJson(response);
  if (!Array.isArray(rows)) throw new Error("GitHub sent an unexpected list of releases");
  return rows
    .map(readRelease)
    .filter((release) => release !== undefined)
    .sort((a, b) => compareVersions(b.version, a.version));
}

export class ReleaseWatcher {
  private latest: string | undefined;
  private releases: Release[] = [];
  private checkedAt: number | undefined;
  private error: string | null = null;
  private checking: Promise<void> | undefined;
  private triedAt = Number.NEGATIVE_INFINITY;
  private readonly db: Db;
  private readonly config: Config;
  private readonly fetcher: Fetch;
  private readonly build: Pick<UpdateStatus, "version" | "commit" | "packaging">;

  constructor(db: Db, config: Config, fetcher: Fetch = fetch, build = buildReport()) {
    this.db = db;
    this.config = config;
    this.fetcher = fetcher;
    this.build = { version: build.version, commit: build.commit, packaging: build.packaging };
  }

  view(): UpdateStatus {
    const { version } = this.build;
    const available = this.latest !== undefined && isNewer(this.latest, version);
    const releases = this.releases.map(({ newDatabase: _, ...release }) => ({
      ...release,
      newer: isNewer(release.version, version),
    }));
    return {
      ...this.build,
      automatic: this.config.updateCheck,
      checkedAt: this.checkedAt === undefined ? null : new Date(this.checkedAt).toISOString(),
      error: this.error,
      latest: this.latest ?? null,
      available,
      // Any one on the way is enough: a build opens only the database format it was made for.
      newDatabase:
        available && this.releases.some((release) => release.newDatabase && isNewer(release.version, version)),
      command: UPDATE_COMMANDS[this.build.packaging],
      releases: releases.slice(0, MAX_RELEASES),
    };
  }

  /** Ask GitHub now. A failure is kept for view() and leaves what was known. */
  async check(now = Date.now()): Promise<UpdateStatus> {
    if (!this.checking && now - this.triedAt >= MIN_BETWEEN_MS) {
      this.triedAt = now;
      this.checking = this.ask(now).finally(() => {
        this.checking = undefined;
      });
    }
    await this.checking;
    return this.view();
  }

  private async ask(now: number): Promise<void> {
    try {
      // "Latest" is set only after a release was downloaded and verified in public, so it decides.
      const latest = await latestVersion(this.fetcher);
      this.latest = latest;
      this.checkedAt = now;
      const releases = latest === undefined ? [] : await this.notes();
      this.releases = releases.filter(
        (release) => latest !== undefined && compareVersions(release.version, latest) <= 0,
      );
      this.error = null;
    } catch (error) {
      this.error = errorMessage(error).slice(0, 300);
      log.warn("update.check_failed", { error: this.error });
    }
  }

  /** The notes come from GitHub's API, which may refuse this address while the version itself is known. */
  private async notes(): Promise<Release[]> {
    try {
      return await listReleases(this.fetcher);
    } catch (error) {
      throw new Error(
        `the release notes could not be read, and they say whether a release opens your current data: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /** One message for each release, on the operator's own channels. */
  tell(now = Date.now()): void {
    const { available, latest, version, newDatabase, command, releases } = this.view();
    const release = releases.find((item) => item.version === latest);
    if (!available || !release?.publishedAt || now - Date.parse(release.publishedAt) < TELL_AFTER_MS) return;
    enqueueOutbox(this.db, {
      channel: "notification",
      body: newDatabase
        ? `Nightporter ${release.version} is out (you have ${version}). It cannot open your current data, so read its notes before you move: ${release.url}`
        : `Nightporter ${release.version} is out (you have ${version}). Install it with: ${command}\nWhat changed: ${release.url}`,
      idempotencyKey: `update-available:${release.version}`,
    });
  }

  /** The loop of `serve`. It never throws: a failed check must not stop the agent. */
  async watch(signal: AbortSignal): Promise<void> {
    if (!this.config.updateCheck) return;
    let wait = FIRST_CHECK_MS;
    while (!signal.aborted) {
      await delay(wait, undefined, { signal }).catch(() => undefined);
      if (signal.aborted) return;
      try {
        await this.check();
        this.tell();
      } catch (error) {
        log.warn("update.check_failed", { error: errorMessage(error) });
      }
      wait = CHECK_EVERY_MS;
    }
  }
}
