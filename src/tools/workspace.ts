import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Config } from "../core/config.js";
import { realResolve } from "../util/paths.js";

// Only relative, ordinary files and directories cross the executor boundary.
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 8192;
const TOO_LARGE =
  `the workspace is too large to copy for a job of its own: it may hold ${MAX_BYTES / 1024 / 1024} MiB in ${MAX_ENTRIES} files and folders, ` +
  "without .git and node_modules. Move what the job does not need out of it, or do the work in the conversation itself";
export const treeSchema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(1024),
        mode: z.number().int().min(0).max(0o777),
        data: z.string().nullable(),
      })
      .strict(),
  )
  .max(MAX_ENTRIES);
export type Tree = z.infer<typeof treeSchema>;

export function validateName(name: string) {
  const parts = name.split("/");
  if (
    name.length > 1024 ||
    parts.length > 64 ||
    /[\\\r\n\0]/.test(name) ||
    parts.some((p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git")
  ) {
    throw new Error("Unsupported snapshot path");
  }
}

/** Whether this is the copy that a job works in. Only what it publishes reaches the workspace. */
export const isJobCopy = (config: Config): boolean =>
  path.basename(path.dirname(config.workspaceDir)).startsWith(JOB_PREFIX);

/** Installed dependencies: large, full of links, and rebuilt from a lockfile. Never copied or published. */
const DEPENDENCIES = "node_modules";

function readable(file: string, stat: Stats): boolean {
  try {
    accessSync(file, stat.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a folder into a tree. A job's result is read strictly: a link or special
 * file in it is refused. The original workspace is read with `skipped`, which
 * collects what a copy cannot hold (links, special files, nested repositories'
 * .git, dependencies, what this account may not read) and leaves those paths alone instead of failing the job.
 */
export function snapshot(root: string, skipped?: string[]): Tree {
  const entries: Tree = [];
  let bytes = 0;
  function visit(dir: string) {
    for (const item of readdirSync(path.join(root, dir)).sort()) {
      const name = dir ? dir + "/" + item : item;
      const file = path.join(root, name);
      const stat = lstatSync(file);
      const ordinary = stat.isDirectory() || (stat.isFile() && stat.nlink === 1);
      if (item === DEPENDENCIES || (skipped && (!ordinary || item.toLowerCase() === ".git" || !readable(file, stat)))) {
        skipped?.push(name);
        continue;
      }
      validateName(name);
      if (!ordinary)
        throw new Error(
          `${name} is a link or a special file, which a job of its own cannot hand over, so none of its changes were kept. ` +
            "Do the work without it, or in the conversation itself",
        );
      if (stat.isFile()) bytes += stat.size;
      if (bytes > MAX_BYTES || entries.length >= MAX_ENTRIES) throw new Error(TOO_LARGE);
      entries.push({
        name,
        mode: stat.mode & 0o777,
        data: stat.isDirectory() ? null : readFileSync(file).toString("base64"),
      });
      if (stat.isDirectory()) visit(name);
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error("Invalid snapshot root");
  visit("");
  return entries;
}

/** Only called with a fresh private directory. No overwrite and no implicit parents. */
export function unpack(root: string, tree: Tree) {
  let bytes = 0;
  for (const { name, mode, data } of tree) {
    validateName(name);
    const file = path.join(root, name);
    if (data === null) mkdirSync(file, { mode: 0o700 });
    else {
      const content = Buffer.from(data, "base64");
      bytes += content.length;
      if (bytes > MAX_BYTES || content.toString("base64") !== data) throw new Error("Invalid snapshot content");
      writeFileSync(file, content, { flag: "wx", mode: 0o600 });
      chmodSync(file, mode);
    }
  }
  for (const { name, mode, data } of tree.toReversed()) {
    if (data === null) chmodSync(path.join(root, name), mode);
  }
}

export function captureWorkspace(config: Config, skipped: string[] = []): Tree {
  const root = realpathSync(config.workspaceDir);
  for (const target of [config.dataDir, ...config.sandboxHidePaths]) {
    const hidden = realResolve(path.resolve(target));
    if (root === "/" || root === hidden || hidden.startsWith(root + "/") || root.startsWith(hidden + "/")) {
      throw new Error("Workspace overlaps a protected path");
    }
  }
  return snapshot(config.workspaceDir, skipped);
}

const JOB_PREFIX = ".nightporter-job-";
const PROMOTE_PREFIX = ".nightporter-promote-";
/** Far longer than a run may last; the folder beside the workspace may hold another instance's jobs. */
const ABANDONED_MS = 24 * 3_600_000;

/**
 * What a killed runtime left beside the workspace: copies jobs worked in, deleted here, and
 * publications cut off half way, returned because they hold the only copy of files moved aside.
 */
export function sweepAbandonedJobs(config: Config, now = Date.now()): string[] {
  const parent = path.dirname(config.workspaceDir);
  const age = (name: string) => now - (statSync(path.join(parent, name), { throwIfNoEntry: false })?.mtimeMs ?? now);
  const names = readdirSync(parent).filter((name) => name.startsWith(JOB_PREFIX) || name.startsWith(PROMOTE_PREFIX));
  for (const name of names) {
    if (name.startsWith(JOB_PREFIX) && age(name) > ABANDONED_MS)
      rmSync(path.join(parent, name), { recursive: true, force: true });
  }
  // Publishing never yields to anything else, so one older than a minute has ended.
  return names
    .filter((name) => name.startsWith(PROMOTE_PREFIX) && age(name) > 60_000)
    .map((name) => path.join(parent, name));
}

type Entry = Tree[number];

function sameEntry(a: Entry | undefined, b: Entry | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.mode === b.mode && a.data === b.data);
}

const byName = (tree: Tree) => new Map(tree.map((entry) => [entry.name, entry]));
const depth = (name: string) => name.split("/").length;

/**
 * Publish a job's result into the workspace it was copied from. Called
 * synchronously while holding the runtime workspace lock.
 *
 * Only the paths the job changed are touched, so jobs that ran side by side can
 * each publish. A path that also changed in the workspace meanwhile, to
 * something else, is a conflict: nothing is applied. Every byte is staged
 * before the workspace changes, and an I/O error rolls back.
 */
export function promote(config: Config, before: Tree, after: Tree) {
  const old = byName(before);
  const next = byName(after);
  const changed = [...new Set([...old.keys(), ...next.keys()])].filter(
    (name) => !sameEntry(old.get(name), next.get(name)),
  );
  if (changed.length === 0) return;
  const root = config.workspaceDir;
  const work = mkdtempSync(path.join(path.dirname(root), PROMOTE_PREFIX));
  const staged = path.join(work, "new");
  const saved = path.join(work, "old");
  const undo: Array<() => void> = [];
  let keep = false;
  try {
    mkdirSync(staged);
    mkdirSync(saved);
    // Also validates names, order and limits of a tree that came from the executor.
    unpack(staged, after);
    const skipped: string[] = [];
    const current = byName(captureWorkspace(config, skipped));
    const conflict = (name: string) => new Error(`Workspace changed during job (${name}). No changes applied.`);
    const apply = changed.filter((name) => {
      const now = current.get(name);
      if (sameEntry(now, next.get(name)) && !skipped.includes(name)) return false;
      if (!sameEntry(now, old.get(name)) || skipped.includes(name)) throw conflict(name);
      return true;
    });

    const inBase = (name: string) => path.join(root, name);
    // Children before parents: files move aside, then folders that are left empty go.
    const removed = apply
      .filter((name) => {
        const was = old.get(name);
        return was && (!next.has(name) || was.data !== null || next.get(name)?.data !== null);
      })
      .sort((a, b) => depth(b) - depth(a));
    for (const [index, name] of removed.entries()) {
      if (old.get(name)?.data !== null) {
        // In a folder of its own, under its own name, for whoever has to put it back.
        const aside = path.join(saved, String(index), path.basename(name));
        mkdirSync(path.dirname(aside));
        renameSync(inBase(name), aside);
        undo.push(() => renameSync(aside, inBase(name)));
      } else if (readdirSync(inBase(name)).length === 0) {
        const mode = old.get(name)?.mode ?? 0o700;
        rmdirSync(inBase(name));
        undo.push(() => {
          mkdirSync(inBase(name));
          chmodSync(inBase(name), mode);
        });
      } else if (next.has(name)) {
        throw conflict(name); // a file would replace a folder that still holds something
      }
      // Otherwise the folder holds files the job never saw, so it stays.
    }
    const added = apply.filter((name) => next.has(name)).sort((a, b) => depth(a) - depth(b));
    const modes: Array<{ name: string; from: number; to: number }> = [];
    for (const name of added) {
      const entry = next.get(name);
      if (!entry) continue;
      const parent = path.dirname(name);
      if (parent !== "." && !lstatSync(inBase(parent), { throwIfNoEntry: false })?.isDirectory()) throw conflict(name);
      if (entry.data !== null) {
        const source = path.join(staged, name);
        chmodSync(path.dirname(source), 0o700);
        renameSync(source, inBase(name));
        undo.push(() => rmSync(inBase(name)));
      } else {
        const existed = old.get(name)?.data === null;
        if (!existed) {
          mkdirSync(inBase(name), { mode: 0o700 });
          undo.push(() => rmdirSync(inBase(name)));
        }
        modes.push({ name, from: existed ? (old.get(name)?.mode ?? 0o700) : 0o700, to: entry.mode });
      }
    }
    // Last and deepest first, so a folder made read-only does not block its own contents.
    for (const { name, from, to } of modes.toReversed()) {
      chmodSync(inBase(name), to);
      undo.push(() => chmodSync(inBase(name), from));
    }
  } catch (error) {
    try {
      for (const restore of undo.reverse()) restore();
    } catch {
      keep = true;
      throw new Error(`Workspace rollback incomplete. Recover originals from ${saved}`);
    }
    throw error;
  } finally {
    if (!keep) rmSync(work, { recursive: true, force: true });
  }
}

export function stageWorkspace(config: Config) {
  const skipped: string[] = [];
  const before = captureWorkspace(config, skipped);
  const work = mkdtempSync(path.join(path.dirname(config.workspaceDir), JOB_PREFIX));
  const workspaceDir = path.join(work, "workspace");
  const close = () => rmSync(work, { recursive: true, force: true });
  try {
    mkdirSync(workspaceDir);
    unpack(workspaceDir, before);
    const child: Config = {
      ...config,
      workspaceDir,
      checkpointsDir: path.join(work, "checkpoints"),
      readRoots: [workspaceDir, ...config.readRoots.filter((root) => root !== config.workspaceDir)],
      sandboxHidePaths: [...config.sandboxHidePaths, config.workspaceDir],
    };
    return {
      config: child,
      skipped: skipped.filter((name) => name !== ".git"),
      close,
      promote: () => promote(config, before, snapshot(workspaceDir)),
    };
  } catch (error) {
    close();
    throw error;
  }
}
