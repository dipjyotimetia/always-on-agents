import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, type Config } from "../core/config.js";
import { openDb } from "../core/db.js";
import { SchemaMismatchError } from "../core/schema-version.js";
import { appVersion, packaging } from "../core/version.js";
import { enqueueOutbox } from "../outbox/store.js";
import { managedBackup } from "../ops/auto-backup.js";
import { readPassphrase } from "../ops/backup/crypto.js";
import { liveLeases } from "../ops/backup/restore.js";
import {
  checkCandidate,
  copyDatabase,
  downloadRelease,
  installedExecutable,
  isNewer,
  latestVersion,
  olderPath,
  previousPath,
  putDatabaseBack,
  restorePrevious,
  swapBack,
  swapIn,
  UpdateError,
  withUpdateLock,
} from "../ops/update.js";
import { UPDATE_COMMANDS } from "../ops/releases.js";
import { errorMessage } from "../util/errors.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { restartAndWait } from "./service.js";
import { serviceActive } from "./service-state.js";

export interface UpdateOptions {
  check?: boolean;
  rollback?: boolean;
  /** Run by the nightly timer: skip a version that failed before, and report through the agent's own messages. */
  scheduled?: boolean;
  /** Run by the version before, only to report the update: see tellUpdated. */
  updatedFrom?: string;
}

/** Everything that touches the network, the service or the executable, so tests can replace it. */
export interface UpdateDeps {
  executable: () => string;
  latest: () => Promise<string | undefined>;
  download: (version: string, target: string) => Promise<void>;
  checkCandidate: (file: string, version: string) => boolean;
  backup: (config: Config) => Promise<{ out: string }>;
  serviceActive: () => boolean;
  restart: (config: Config) => Promise<boolean>;
}

const defaults: UpdateDeps = {
  executable: () => installedExecutable(),
  latest: () => latestVersion(),
  download: (version, target) => downloadRelease(version, target),
  checkCandidate,
  backup: (config) => managedBackup(config, readPassphrase(undefined)),
  serviceActive,
  restart: (config) => restartAndWait(config),
};

const IDLE_WAIT_MS = 15 * 60_000;

const statePath = (config: Config) => path.join(config.dataDir, "update.json");

/** The version that failed to start here, so the nightly update does not install it again. */
function failedVersion(config: Config): string | undefined {
  const file = statePath(config);
  return existsSync(file) ? stringField(recordOrEmpty(tryParseJson(readFileSync(file, "utf8"))), "failed") : undefined;
}

/** Let running work finish. A run interrupted by the restart is retried, so after the wait we go on. */
async function waitForIdle(config: Config): Promise<void> {
  const db = openDb(config.dbPath);
  try {
    const running = () =>
      db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE status = 'running'").get()?.n ?? 0;
    const deadline = Date.now() + IDLE_WAIT_MS;
    if (running() > 0) console.log("Waiting for the current work to finish...");
    while (running() > 0 && Date.now() < deadline) await delay(2_000);
  } finally {
    db.close();
  }
}

function tellOperator(config: Config, body: string, key: string): void {
  const db = openDb(config.dbPath);
  try {
    enqueueOutbox(db, { channel: "notification", body, idempotencyKey: key });
  } finally {
    db.close();
  }
}

const updatedMessage = (from: string, to: string): [body: string, key: string] => [
  `I updated from ${from} to ${to}.`,
  `updated:${from}:${to}`,
];

/** This build cannot write to a database that the new one has moved to another format, so then the new one says it. */
function tellUpdated(config: Config, executable: string, from: string, to: string): void {
  try {
    tellOperator(config, ...updatedMessage(from, to));
  } catch (error) {
    if (!(error instanceof SchemaMismatchError)) throw error;
    const { exitCode } = Bun.spawnSync([executable, "update", "--updated-from", from], { stdout: "ignore" });
    if (exitCode !== 0) console.error("The update went through, but the message about it could not be sent.");
  }
}

export async function updateCommand(options: UpdateOptions, overrides: Partial<UpdateDeps> = {}): Promise<void> {
  const deps = { ...defaults, ...overrides };
  const current = appVersion();
  if (options.rollback) return rollbackCommand(deps);
  if (options.updatedFrom) return tellOperator(loadConfig(), ...updatedMessage(options.updatedFrom, current));

  const latest = await deps.latest();
  if (!latest) {
    console.log(`You have ${current}. No release has been published yet.`);
    return;
  }
  if (!isNewer(latest, current)) {
    console.log(`You have the latest version (${current}).`);
    return;
  }
  if (options.check) {
    console.log(
      `Version ${latest} is available (you have ${current}). Install it with: ${UPDATE_COMMANDS[packaging()]}`,
    );
    return;
  }
  if (!overrides.executable && packaging() !== "executable") {
    throw new UpdateError(
      packaging() === "container"
        ? `version ${latest} is available. This runs in a container: update it on the host with ${UPDATE_COMMANDS.container}`
        : `version ${latest} is available. This is a source checkout: update it with ${UPDATE_COMMANDS.source}`,
    );
  }
  const config = loadConfig();
  if (options.scheduled && failedVersion(config) === latest) {
    console.log(
      `Skipping ${latest}: it did not start here, or you went back from it. Run \`nightporter update\` to try again.`,
    );
    return;
  }
  const executable = deps.executable();
  try {
    await withUpdateLock(executable, () => install(deps, config, executable, current, latest));
  } catch (error) {
    if (options.scheduled) {
      tellOperator(
        config,
        `The update to ${latest} did not go through, and ${current} keeps running: ${errorMessage(error).slice(0, 300)}`,
        `update-failed:${latest}`,
      );
    }
    throw error;
  }
  if (options.scheduled) tellUpdated(config, executable, current, latest);
}

/** Downloads and copies that an interrupted update left behind. Call with the update lock held. */
function removeLeftovers(executable: string): void {
  const dir = path.dirname(executable);
  const program = path.basename(executable);
  for (const name of readdirSync(dir)) {
    if (
      name.startsWith(`${program}.new-`) ||
      [`${program}.previous.tmp`, `${program}.previous.older`, `${program}.rollback`].includes(name)
    )
      rmSync(path.join(dir, name), { force: true });
  }
}

/** The version EXECUTABLE reports; undefined when it does not run. */
function reportedVersion(executable: string): string | undefined {
  try {
    return Bun.spawnSync([executable, "--version"]).stdout.toString().trim() || undefined;
  } catch {
    return undefined;
  }
}

async function install(
  deps: UpdateDeps,
  config: Config,
  executable: string,
  current: string,
  latest: string,
): Promise<void> {
  removeLeftovers(executable);
  const next = `${executable}.new-${randomBytes(4).toString("hex")}`;
  try {
    console.log(`Downloading ${latest}...`);
    await deps.download(latest, next);
    const movesData = deps.checkCandidate(next, latest);
    if (existsSync(config.dbPath)) {
      const { out } = await deps.backup(config);
      console.log(`Backed up to ${out}`);
    }
    const managed = deps.serviceActive();
    if (managed) await waitForIdle(config);
    const copy = managed && movesData ? copyDatabase(config.dbPath) : undefined;
    swapIn(executable, next);
    if (managed && !(await deps.restart(config))) {
      restorePrevious(executable);
      // First, so that whatever goes wrong next, the nightly update does not try this version again.
      writeFileSync(statePath(config), `${JSON.stringify({ failed: latest, at: new Date().toISOString() })}\n`, {
        mode: 0o600,
      });
      const dataBack = copy !== undefined && putDatabaseBack(config.dbPath, copy);
      const recovered = await deps.restart(config);
      throw new UpdateError(
        `${latest} did not start, so ${current} was put back${dataBack ? " with the data from just before the update" : ""}${recovered ? " and is running" : ", but it is not running either; see `nightporter service logs`"}`,
      );
    }
    rmSync(statePath(config), { force: true });
    console.log(`Updated from ${current} to ${latest}. Undo with: nightporter update --rollback`);
    if (!managed && liveLeases(config.dbPath).length > 0)
      console.log("The running agent still uses the old version; restart it to finish.");
  } finally {
    rmSync(next, { force: true });
    rmSync(olderPath(executable), { force: true });
    rmSync(`${config.dbPath}.before-update`, { force: true });
  }
}

async function rollbackCommand(deps: UpdateDeps): Promise<void> {
  if (deps.executable === defaults.executable && packaging() !== "executable")
    throw new UpdateError("rollback is for the standalone executable");
  const config = loadConfig();
  const executable = deps.executable();
  await withUpdateLock(executable, async () => {
    const previous = previousPath(executable);
    if (!existsSync(previous)) throw new UpdateError("there is no previous version to go back to");
    const version = reportedVersion(previous) ?? "";
    // Not appVersion(): with a broken update, it is nightporter.previous that runs this.
    const left = reportedVersion(executable) ?? (await deps.latest().catch(() => undefined)) ?? appVersion();
    try {
      deps.checkCandidate(previous, version);
    } catch (error) {
      throw new UpdateError(
        `cannot go back to ${version || "the previous version"}: ${errorMessage(error)}. To return to the time before an update, see docs/backup-and-restore.md`,
      );
    }
    const managed = deps.serviceActive();
    if (managed) await waitForIdle(config);
    swapBack(executable);
    // The nightly update would otherwise bring the version you just left straight back.
    writeFileSync(statePath(config), `${JSON.stringify({ failed: left, at: new Date().toISOString() })}\n`, {
      mode: 0o600,
    });
    if (managed && !(await deps.restart(config)))
      throw new UpdateError(`went back to ${version}, but it did not start; see \`nightporter service logs\``);
    console.log(
      `Went back to ${version}.${!managed && liveLeases(config.dbPath).length > 0 ? " Restart the running agent to use it." : ""}`,
    );
  });
}
