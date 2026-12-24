import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Brain } from "../src/agent/types.js";
import { insertEvent } from "../src/inbox/store.js";
import { log, redactLogs } from "../src/ops/log.js";
import type { DeliverFn } from "../src/outbox/dispatcher.js";
import { enqueueOutbox } from "../src/outbox/store.js";
import { createRuntime } from "../src/runtime/runtime.js";

let root: string;
let lines: Record<string, unknown>[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-logging-"));
  lines = [];
  for (const method of ["log", "warn", "error"] as const)
    spyOn(console, method).mockImplementation((line: unknown) => {
      lines.push(JSON.parse(String(line)));
    });
});
afterEach(() => {
  for (const method of ["log", "warn", "error"] as const) spyOn(console, method).mockRestore();
  redactLogs((fields) => fields);
  rmSync(root, { recursive: true, force: true });
});

const runtimeWith = (parts: { brain?: Brain; deliver?: DeliverFn } = {}) =>
  createRuntime({
    config: { dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), brain: "mock" },
    ...parts,
  });
const ofType = (type: string) => lines.filter((line) => line["type"] === type);

describe("log lines", () => {
  it("say when and how serious, and no field can pass for that", () => {
    const fields: Record<string, unknown> = { type: "github", level: "info", time: "never", webhook: "w" };
    // As a caller could pass it without the types in the way.
    Reflect.apply(log.warn, log, ["webhook.refused", fields]);
    expect(lines[0]).toMatchObject({ level: "warn", type: "webhook.refused", webhook: "w" });
    expect(Object.keys(lines[0] ?? {})).toEqual(["time", "level", "type", "webhook"]);
    expect(Math.abs(Date.now() - Date.parse(String(lines[0]?.["time"])))).toBeLessThan(5_000);
  });

  it("do not hold the value of a secret", async () => {
    const runtime = runtimeWith();
    runtime.secrets.remember("github", "ghp-value-of-a-secret");
    log.info("mcp.server_log", { text: "using ghp-value-of-a-secret" });
    await runtime.close();
    expect(ofType("mcp.server_log")[0]?.["text"]).toBe("using [secret:github]");
  });

  it("tell of each run, without what was said in it", async () => {
    const runtime = runtimeWith();
    const { event } = insertEvent(runtime.db, { source: "cli", sourceId: "1", payload: { text: "a private thing" } });
    await runtime.runOnce();
    await runtime.close();
    expect(ofType("run.finished")[0]).toMatchObject({ level: "info", events: [event!.id], sources: ["cli"] });
    expect(JSON.stringify(lines)).not.toContain("a private thing");
  });

  it("tell why a run failed, was given up on, or a message did not arrive", async () => {
    const runtime = runtimeWith({
      brain: { complete: () => Promise.reject(new Error("the model broke")) },
      deliver: () => Promise.reject(new Error("socket closed halfway")),
    });
    const { event } = insertEvent(runtime.db, { source: "cli", sourceId: "1", payload: { text: "x" } });
    runtime.db.query("UPDATE events SET max_attempts = 1 WHERE id = ?").run(event!.id);
    enqueueOutbox(runtime.db, { channel: "notification", body: "hello", idempotencyKey: "k" });
    await runtime.runOnce();
    await runtime.close();
    expect(ofType("run.failed")[0]).toMatchObject({ level: "warn", error: "the model broke" });
    expect(ofType("event.dead")[0]).toMatchObject({ level: "error", event: event!.id, error: "the model broke" });
    expect(ofType("delivery.uncertain")[0]).toMatchObject({ channel: "notification", error: "socket closed halfway" });
  });
});

describe("a service that cannot start", () => {
  it("says so in the log, and names the way out of a damaged database", () => {
    const data = path.join(root, "data");
    const env = {
      PATH: process.env["PATH"] ?? "",
      HOME: root,
      NIGHTPORTER_ENV_FILE: "none",
      BRAIN: "mock",
      DATA_DIR: data,
      WORKSPACE_DIR: path.join(root, "workspace"),
      PORT: "0",
    };
    const cli = (...args: string[]) =>
      Bun.spawnSync([process.execPath, "--no-env-file", path.resolve("src/cli.ts"), ...args], { env });
    cli("db", "status");
    Bun.spawnSync(["mkdir", "-p", data]);
    writeFileSync(path.join(data, "runtime.db"), "not a database ".repeat(500));
    const serve = cli("serve");
    expect(serve.exitCode).toBe(1);
    const line: unknown = JSON.parse(serve.stderr.toString().trim().split("\n").at(-1) ?? "");
    expect(line).toMatchObject({
      level: "error",
      type: "process.failed",
      error: expect.stringContaining("is damaged"),
    });
    const doctor = cli("doctor");
    expect(doctor.exitCode).toBe(1);
    expect(doctor.stdout.toString()).toContain("nightporter restore");
  });
});
