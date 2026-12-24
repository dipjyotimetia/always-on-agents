import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type Config } from "../src/core/config.js";
import { openDb, type Db } from "../src/core/db.js";
import { runDispatcher } from "../src/outbox/dispatcher.js";
import {
  claimPendingOutbox,
  enqueueOutbox,
  finishOutboxAttempt,
  reclaimStaleSending,
  resolveDelivery,
} from "../src/outbox/store.js";
import { captureWorkspace, stageWorkspace } from "../src/tools/workspace.js";

let root: string;
let config: Config;
let db: Db;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-job-"));
  config = loadConfig({ dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), brain: "mock" });
  db = openDb(config.dbPath);
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

it("holds stale sends for reconciliation without reclaiming a healthy job or accepting a late acknowledgement", () => {
  const row = enqueueOutbox(db, { body: "stale" });
  enqueueOutbox(db, { body: "active" });
  const [previous] = claimPendingOutbox(db);
  if (!previous) throw new Error("No row");
  db.run("UPDATE outbox SET updated_at='2000-01-01' WHERE id=?", [row.id]);
  expect(reclaimStaleSending(db)).toBe(1);
  expect(claimPendingOutbox(db)).toHaveLength(0);
  expect(resolveDelivery(db, row.id, "retry")).toBe(false);
  expect(resolveDelivery(db, row.id, "sent")).toBe(true);
  expect(resolveDelivery(db, row.id, "missing")).toBe(false);
  expect(finishOutboxAttempt(db, previous, { type: "failed", reason: "late", retry: true, refusals: 1 })).toBe(false);
  expect(db.query("SELECT status FROM outbox ORDER BY id").all()).toEqual([{ status: "sent" }, { status: "sending" }]);
});

it("does not repeat an ambiguous send before a confirmed missing decision and preserves the delivery key", async () => {
  const row = enqueueOutbox(db, { body: "outgoing" });
  const keys: string[] = [];
  const dispatch = () =>
    runDispatcher({
      db,
      config,
      once: true,
      deliver(message) {
        keys.push(message.idempotencyKey);
        if (keys.length === 1) throw new Error("Connection lost before response");
      },
    });
  expect(await dispatch()).toBe(0);
  expect(await dispatch()).toBe(0);
  expect(keys).toHaveLength(1);
  expect(resolveDelivery(db, row.id, "missing")).toBe(true);
  expect(await dispatch()).toBe(1);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

it("rejects stale workspace promotion without disturbing newer work", () => {
  const file = path.join(config.workspaceDir, "shared");
  writeFileSync(file, "base");
  const first = stageWorkspace(config);
  const second = stageWorkspace(config);
  try {
    writeFileSync(path.join(first.config.workspaceDir, "shared"), "one");
    writeFileSync(path.join(second.config.workspaceDir, "shared"), "two");
    writeFileSync(path.join(second.config.workspaceDir, "new"), "conflict");
    expect(readFileSync(file, "utf8")).toBe("base");
    first.promote();
    expect(second.promote).toThrow("Workspace changed");
    expect(readFileSync(file, "utf8")).toBe("one");
    expect(existsSync(path.join(config.workspaceDir, "new"))).toBe(false);
  } finally {
    first.close();
    second.close();
  }
});

it("rejects links and oversized job results before touching the original", () => {
  const job = stageWorkspace(config);
  try {
    const file = path.join(job.config.workspaceDir, "large");
    writeFileSync(file, "");
    truncateSync(file, 17 * 1024 * 1024);
    expect(job.promote).toThrow("too large");
    expect(captureWorkspace(config)).toHaveLength(0);
    truncateSync(file, 0);
    symlinkSync(config.dataDir, path.join(job.config.workspaceDir, "link"));
    expect(job.promote).toThrow("link is a link");
    expect(captureWorkspace(config)).toHaveLength(0);
  } finally {
    job.close();
  }
});
