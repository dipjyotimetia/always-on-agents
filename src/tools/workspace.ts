import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Config } from "../core/config.js";
import { realResolve } from "./fs.js";

// Only relative, ordinary files and directories cross the executor boundary.
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 8192;
export const treeSchema = z.array(z.object({
  name: z.string().min(1).max(1024),
  mode: z.number().int().min(0).max(0o777),
  data: z.string().nullable(),
}).strict()).max(MAX_ENTRIES);
export type Tree = z.infer<typeof treeSchema>;

export function validateName(name: string) {
  const parts = name.split("/");
  if (name.length > 1024 || parts.length > 64 || /[\\\r\n\0]/.test(name) ||
      parts.some((p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git")) {
    throw new Error("Unsupported snapshot path");
  }
}

export function snapshot(root: string, omitGit = false): Tree {
  const entries: Tree = [];
  let bytes = 0;
  function visit(dir: string) {
    for (const item of readdirSync(path.join(root, dir)).sort()) {
      if (!dir && omitGit && item === ".git") continue;
      const name = dir ? dir + "/" + item : item;
      validateName(name);
      const file = path.join(root, name);
      const stat = lstatSync(file);
      if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Snapshots reject links and special files");
      if (stat.isFile()) bytes += stat.size;
      if (bytes > MAX_BYTES || entries.length >= MAX_ENTRIES) throw new Error("Workspace snapshot exceeds limits");
      entries.push({ name, mode: stat.mode & 0o777, data: stat.isDirectory() ? null : readFileSync(file).toString("base64") });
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

export function captureWorkspace(config: Config) {
  const root = realpathSync(config.workspaceDir);
  for (const target of [config.dataDir, ...config.sandboxHidePaths]) {
    const hidden = realResolve(path.resolve(target));
    if (root === "/" || root === hidden || hidden.startsWith(root + "/") || root.startsWith(hidden + "/")) {
      throw new Error("Workspace overlaps a protected path");
    }
  }
  return snapshot(config.workspaceDir, true);
}

function same(a: Tree, b: Tree) {
  return a.length === b.length && a.every((item, i) => {
    const other = b[i];
    return item.name === other?.name && item.mode === other.mode && item.data === other.data;
  });
}

/** Called synchronously while holding the runtime workspace lock. Stage every byte before changing the base. */
export function promote(config: Config, before: Tree, after: Tree) {
  if (same(before, after)) return;
  const root = config.workspaceDir;
  const work = mkdtempSync(path.join(path.dirname(root), ".aoa-promote-"));
  const staged = path.join(work, "new");
  const saved = path.join(work, "old");
  const undo: Array<() => void> = [];
  let keep = false;
  try {
    mkdirSync(staged);
    mkdirSync(saved);
    unpack(staged, after);
    if (!same(before, captureWorkspace(config))) throw new Error("Workspace changed during job. No changes applied.");
    const byRoot = (tree: Tree) => Object.groupBy(tree, entry => entry.name.split("/")[0] ?? "");
    const oldNames = byRoot(before);
    const newNames = byRoot(after);
    const move = (from: string, to: string) => {
      renameSync(from, to);
      undo.push(() => renameSync(to, from));
    };
    for (const name of new Set([...Object.keys(oldNames), ...Object.keys(newNames)])) {
      if (same(oldNames[name] ?? [], newNames[name] ?? [])) continue;
      if (oldNames[name]) move(path.join(root, name), path.join(saved, name));
      if (newNames[name]) move(path.join(staged, name), path.join(root, name));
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
  const before = captureWorkspace(config);
  const work = mkdtempSync(path.join(path.dirname(config.workspaceDir), ".aoa-job-"));
  const workspaceDir = path.join(work, "workspace");
  const close = () => rmSync(work, { recursive: true, force: true });
  try {
    mkdirSync(workspaceDir);
    unpack(workspaceDir, before);
    const child: Config = {
      ...config, workspaceDir, checkpointsDir: path.join(work, "checkpoints"),
      readRoots: [workspaceDir, ...config.readRoots.filter(root => root !== config.workspaceDir)],
      sandboxHidePaths: [...config.sandboxHidePaths, config.workspaceDir],
    };
    return { config: child, close, promote: () => promote(config, before, snapshot(workspaceDir)) };
  } catch (error) {
    close();
    throw error;
  }
}
