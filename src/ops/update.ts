import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "../util/errors.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";

/**
 * Self-update of the standalone executable from GitHub Releases. The new file
 * is downloaded next to the old one, checked against SHA256SUMS, and asked to
 * open the current settings and database before it replaces anything. The old
 * file stays as `<executable>.previous` for `update --rollback`.
 */
const REPO = "dipjyotimetia/nightporter";
const MAX_BYTES = 500 * 1024 * 1024;

export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateError";
  }
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

type Semver = [number, number, number];

/** A stable X.Y.Z version; anything else, prereleases included, is undefined. */
function parseVersion(text: string): Semver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `candidate` is a newer stable version. A running prerelease X.Y.Z-rc is older than X.Y.Z. */
export function isNewer(candidate: string, current: string): boolean {
  const next = parseVersion(candidate);
  const [base = "", suffix] = current.split(/-(.*)/s);
  const now = parseVersion(base);
  if (!next || !now) return false;
  for (let i = 0; i < 3; i++) {
    const difference = (next[i] ?? 0) - (now[i] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return Boolean(suffix);
}

export function assetName(version: string, platform: string = process.platform, arch: string = process.arch): string {
  const os = platform === "linux" || platform === "darwin" ? platform : undefined;
  const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (!os || !cpu) throw new UpdateError(`there is no release for ${platform}/${arch}`);
  return `nightporter-${version}-${os}-${cpu}`;
}

/** The latest stable version, or undefined when nothing has been released. */
export async function latestVersion(fetcher: Fetch = fetch): Promise<string | undefined> {
  const response = await fetcher(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "nightporter" },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 404) return undefined;
  if (response.status === 403 || response.status === 429)
    throw new UpdateError("GitHub is limiting requests from this address; try again in an hour");
  if (!response.ok) throw new UpdateError(`GitHub answered HTTP ${response.status}`);
  const tag = stringField(recordOrEmpty(tryParseJson(await response.text())), "tag_name") ?? "";
  if (!parseVersion(tag))
    throw new UpdateError(`the latest release has an unexpected tag: ${tag.slice(0, 40) || "none"}`);
  return tag.replace(/^v/, "");
}

/** The checksum of ASSET in a sha256sum listing. */
export function checksumFor(sums: string, asset: string): string | undefined {
  for (const line of sums.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (match?.[2] === asset) return match[1];
  }
  return undefined;
}

/** Download the release for this machine to TARGET (mode 0755) and check its checksum. */
export async function downloadRelease(version: string, target: string, fetcher: Fetch = fetch): Promise<void> {
  const asset = assetName(version);
  const base = `https://github.com/${REPO}/releases/download/v${version}`;
  const sums = await fetcher(`${base}/SHA256SUMS`, { signal: AbortSignal.timeout(30_000) });
  if (!sums.ok) throw new UpdateError(`could not download SHA256SUMS of ${version}: HTTP ${sums.status}`);
  const expected = checksumFor(await sums.text(), asset);
  if (!expected) throw new UpdateError(`release ${version} has no checksum for ${asset}`);
  const response = await fetcher(`${base}/${asset}`, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!response.ok || !response.body) throw new UpdateError(`could not download ${asset}: HTTP ${response.status}`);
  const hash = createHash("sha256");
  const body: AsyncIterable<Uint8Array> = response.body;
  const file = await open(target, "wx", 0o600);
  let bytes = 0;
  try {
    for await (const chunk of body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) throw new UpdateError(`${asset} is larger than expected`);
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    await file.sync();
  } finally {
    await file.close();
  }
  if (hash.digest("hex") !== expected)
    throw new UpdateError(`${asset} does not match its checksum; nothing was changed`);
  chmodSync(target, 0o755);
}

/**
 * Run the new build against the current settings and database, read-only. A
 * release that needs another schema or rejects a setting is refused here, while
 * the old one still runs.
 */
export function checkCandidate(file: string, version: string): void {
  const run = (args: string[]) => spawnSync(file, args, { encoding: "utf8", timeout: 120_000 });
  const reported = run(["--version"]);
  if (reported.status !== 0 || reported.stdout.trim() !== version) {
    throw new UpdateError(
      `the downloaded build does not run here: ${(reported.error?.message ?? reported.stderr).trim().slice(0, 300) || `it reports version ${reported.stdout.trim()}`}`,
    );
  }
  const status = run(["db", "status"]);
  const state = stringField(recordOrEmpty(tryParseJson(status.stdout)), "state");
  if (state === "does not match this build") {
    throw new UpdateError(
      `${version} uses another database format and cannot open your data, so it was not installed. See its release notes`,
    );
  }
  if (status.status !== 0) {
    throw new UpdateError(
      `${version} does not accept the current setup, so it was not installed: ${status.stderr.trim().slice(0, 300) || state || "unknown error"}`,
    );
  }
}

export const previousPath = (executable: string): string => `${executable}.previous`;

/** The file to replace, through symlinks; its folder must be writable. */
export function installedExecutable(execPath: string = process.execPath): string {
  // Run as nightporter.previous, it still updates or rolls back the installed one.
  const file = realpathSync(execPath).replace(/\.previous$/, "");
  try {
    accessSync(path.dirname(file), constants.W_OK);
  } catch {
    throw new UpdateError(
      `cannot write to ${path.dirname(file)}; run the update as the user who installed Nightporter`,
    );
  }
  return file;
}

/** Put NEXT in place of EXECUTABLE. The rename is atomic, and a running process keeps its old file. */
export function swapIn(executable: string, next: string): void {
  const keep = `${previousPath(executable)}.tmp`;
  copyFileSync(executable, keep);
  chmodSync(keep, 0o755);
  renameSync(keep, previousPath(executable));
  renameSync(next, executable);
}

/** Undo swapIn after a failed start: the broken build is discarded. */
export function restorePrevious(executable: string): void {
  renameSync(previousPath(executable), executable);
}

/** Exchange the executable with the previous one, so a second rollback undoes the first. */
export function swapBack(executable: string): void {
  const previous = previousPath(executable);
  if (!existsSync(previous)) throw new UpdateError("there is no previous version to go back to");
  const next = `${executable}.rollback`;
  copyFileSync(previous, next);
  chmodSync(next, 0o755);
  swapIn(executable, next);
}

const LOCK_STALE_MS = 2 * 3_600_000;

/** One update at a time. A lock left by a process that is gone is taken over. */
export async function withUpdateLock<T>(executable: string, work: () => Promise<T>): Promise<T> {
  const lock = `${executable}.update-lock`;
  const take = () => {
    const fd = openSync(lock, "wx", 0o600);
    writeSync(fd, String(process.pid));
    closeSync(fd);
  };
  try {
    take();
  } catch (error) {
    if (!existsSync(lock)) throw new UpdateError(`cannot create ${lock}: ${errorMessage(error)}`);
    const pid = Number(readFileSync(lock, "utf8"));
    // After a power cut another program can have the same pid, and no update takes this long.
    const stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
    if (!stale && Number.isInteger(pid) && pid > 0 && alive(pid)) throw new UpdateError("another update is running");
    rmSync(lock, { force: true });
    take();
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}
