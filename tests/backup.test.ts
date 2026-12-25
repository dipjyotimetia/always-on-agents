import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { loadConfig, type Config } from "../src/core/config.js";
import { openDb } from "../src/core/db.js";
import { inspectSchema, SCHEMA_VERSION, SchemaMismatchError, storedSchemaVersion } from "../src/core/schema-version.js";
import { databaseSummary } from "../src/cli/data.js";
import { databaseCheck } from "../src/cli/doctor.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { claimPendingBatch, insertEvent } from "../src/inbox/store.js";
import { readPassphrase } from "../src/ops/backup/crypto.js";
import { restoreBackup } from "../src/ops/backup/restore.js";
import { verifyBackup } from "../src/ops/backup/read.js";
import { listArchives } from "../src/ops/backup/files.js";
import { assertSafeEntryPath, BackupError } from "../src/ops/backup/format.js";
import { createBackup } from "../src/ops/backup/create.js";
import { claimPendingOutbox, enqueueOutbox, resolveDelivery } from "../src/outbox/store.js";
import { createDeferredCall } from "../src/permissions/defer.js";
import { createFollowup } from "../src/timers/store.js";
import { resolveForRead } from "../src/tools/fs.js";
import { putVault, revealVault } from "../src/vault/store.js";
import { fundAccount, inboxAccount, placeHold, walletTotals } from "../src/wallet/ledger.js";
import { acquireLease } from "../src/worker/lease.js";

const PASSPHRASE = "correct horse battery staple";
const FAST = 2 ** 14;

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-backup-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function configFor(name: string, overrides: Partial<Config> = {}): Config {
  return loadConfig({
    dataDir: path.join(root, name, "data"),
    workspaceDir: path.join(root, name, "workspace"),
    brain: "mock",
    vaultKey: undefined,
    ...overrides,
  });
}

/** A source instance with one of everything a restore must bring back or reconcile. */
async function seed(
  name = "src",
): Promise<{ config: Config; ids: { sending: number; queued: number; approval: string } }> {
  const runtime = createRuntime({ config: { ...configFor(name), minFollowupSeconds: 0 } });
  const { db, config } = runtime;
  insertEvent(db, { source: "webhook", sourceId: "pending-1", payload: { hello: 1 } });
  insertEvent(db, { source: "webhook", sourceId: "running-1", payload: { hello: 2 } });
  expect(claimPendingBatch(db, "default", 1)).toHaveLength(1);
  createFollowup(db, {
    dueAt: new Date(Date.now() + 3_600_000),
    note: "later",
    minFollowupSeconds: 0,
    maxActiveFollowups: 10,
  });
  const sending = enqueueOutbox(db, { body: "in flight", idempotencyKey: "a" });
  expect(claimPendingOutbox(db).map((row) => row.id)).toEqual([sending.id]);
  const queued = enqueueOutbox(db, { body: "queued", idempotencyKey: "b" });
  const approval = createDeferredCall(db, {
    sessionKey: "s1",
    toolName: "send_external",
    args: { to: ["x@example.com"] },
  });
  createDeferredCall(db, { sessionKey: "s1", toolName: "send_external", args: {}, ttlMs: -1000 });
  putVault(db, config, { name: "github", kind: "secret", label: "GitHub", secret: "ghp_secret_value" });
  fundAccount(db, {
    accountId: inboxAccount("default"),
    amount: 5_000_000,
    idempotencyKey: "f1",
    reason: "",
    actor: "operator",
  });
  placeHold(db, {
    accountId: inboxAccount("default"),
    amount: 1_000_000,
    idempotencyKey: "h1",
    reason: "run",
    actor: "runtime",
    ttlMs: 3_600_000,
  });
  writeFileSync(path.join(config.memoryDir, "notes.md"), "remember the milk\n");
  writeFileSync(config.policyPath, JSON.stringify({ rules: [] }));
  mkdirSync(config.agentsDir, { recursive: true });
  writeFileSync(path.join(config.agentsDir, "helper.md"), "---\nname: helper\n---\nhelp\n");
  writeFileSync(path.join(config.workspaceDir, "work.txt"), "workspace file\n");
  mkdirSync(config.browserProfileDir, { recursive: true });
  writeFileSync(path.join(config.browserProfileDir, "Cookies"), "cookie");
  writeFileSync(config.stopPath, "stopped\n");
  await runtime.close();
  return { config, ids: { sending: sending.id, queued: queued.id, approval: approval.id } };
}

/** An unencrypted archive built by hand, for entries a real backup would never write. */
function handMade(
  entries: Array<{ path: string; data: Buffer }>,
  manifestFiles?: Array<{ path: string; size: number; sha256: string }>,
): Buffer {
  const parts: Buffer[] = [];
  const head = (type: string, name: string, size: number) => {
    const bytes = Buffer.from(name);
    const buffer = Buffer.alloc(1 + 2 + bytes.length + 4 + 8);
    let at = buffer.writeUInt8(type.charCodeAt(0), 0);
    at = buffer.writeUInt16BE(bytes.length, at);
    at += bytes.copy(buffer, at);
    at = buffer.writeUInt32BE(0o600, at);
    buffer.writeBigUInt64BE(BigInt(size), at);
    return buffer;
  };
  for (const entry of entries) parts.push(head("F", entry.path, entry.data.length), entry.data);
  const manifest = Buffer.from(
    JSON.stringify({
      format: 1,
      createdAt: new Date().toISOString(),
      appVersion: "test",
      schemaVersion: SCHEMA_VERSION,
      instanceId: null,
      encrypted: false,
      vaultKey: "none",
      workspace: false,
      excluded: [],
      counts: {},
      files:
        manifestFiles ??
        entries.map((entry) => ({
          path: entry.path,
          size: entry.data.length,
          sha256: createHash("sha256").update(entry.data).digest("hex"),
        })),
    }),
  );
  parts.push(head("F", "manifest.json", manifest.length), manifest, Buffer.from("E"));
  const header = Buffer.from(JSON.stringify({ format: 1, compression: "gzip", encrypted: false }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length, 0);
  return Buffer.concat([Buffer.from("NPBACK1\n"), length, header, gzipSync(Buffer.concat(parts))]);
}

function validDbBytes(): Buffer {
  const file = path.join(root, "valid.db");
  openDb(file).close();
  return readFileSync(file);
}

describe("backup and restore", () => {
  it("round-trips an encrypted backup into a fresh instance and reconciles unsafe state", async () => {
    const { config: source, ids } = await seed();
    const out = path.join(root, "backup.npbak");
    const backup = await createBackup({ config: source, out, passphrase: PASSPHRASE, scryptN: FAST });
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(backup.manifest.encrypted).toBe(true);
    expect(backup.manifest.vaultKey).toBe("included");
    const paths = backup.manifest.files.map((file) => file.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "data/runtime.db",
        "data/secrets/vault.key",
        "data/memory/notes.md",
        "data/policy.json",
        "data/agents/helper.md",
      ]),
    );
    expect(
      paths.some((file) => file.startsWith("workspace/") || file.includes("browser-profile") || file.endsWith("STOP")),
    ).toBe(false);
    expect(backup.manifest.excluded.map((item) => item.path)).toEqual(
      expect.arrayContaining(["data/STOP", "data/browser-profile", "workspace"]),
    );
    expect(backup.manifest.counts).toMatchObject({
      pendingEvents: 1,
      runningEvents: 1,
      sendingOutbox: 1,
      queuedOutbox: 1,
      activeTimers: 1,
    });
    expect(readFileSync(out).includes(Buffer.from("remember the milk"))).toBe(false);

    const verified = await verifyBackup({ input: out, passphrase: PASSPHRASE, tmpDir: path.join(root, "tmp") });
    expect(verified.integrity).toBe("ok");
    expect(verified.schema.restorable).toBe(true);

    const target = configFor("dst");
    const restored = await restoreBackup({ config: target, input: out, passphrase: PASSPHRASE });
    expect(restored.stopped).toBe(true);
    expect(existsSync(target.stopPath)).toBe(true);
    expect(restored.reconciled).toMatchObject({
      eventsRequeued: 1,
      outboxUncertain: 1,
      approvalsExpired: 1,
      holdsReleased: 1,
    });
    expect(restored.state).toMatchObject({
      pendingEvents: 3,
      pendingApprovals: 1,
      queuedOutbox: 1,
      uncertainOutbox: 1,
      activeTimers: 1,
    });
    expect(restored.vault).toMatchObject({ source: "DATA_DIR/secrets/vault.key", active: 1, openable: 1 });
    expect(readFileSync(path.join(target.memoryDir, "notes.md"), "utf8")).toBe("remember the milk\n");
    expect(statSync(path.join(target.secretsDir, "vault.key")).mode & 0o777).toBe(0o600);

    const runtime = createRuntime({ config: target });
    try {
      expect(revealVault(runtime.db, runtime.config, "github")).toBe("ghp_secret_value");
      expect(walletTotals(runtime.db, inboxAccount("default")).heldMicros).toBe(0);
      // The row that was mid-send is not picked up again on its own...
      expect(claimPendingOutbox(runtime.db).map((row) => row.id)).toEqual([ids.queued]);
      const uncertain = runtime.db
        .query<{ status: string; meta: string }, [number]>("SELECT status, meta FROM outbox WHERE id = ?")
        .get(ids.sending);
      expect(uncertain?.status).toBe("failed");
      expect(uncertain?.meta).toContain('"uncertain":true');
      // ...until the operator queues it again.
      expect(resolveDelivery(runtime.db, ids.sending, "retry")).toBe(false);
      expect(resolveDelivery(runtime.db, ids.sending, "missing")).toBe(true);
      expect(claimPendingOutbox(runtime.db).map((row) => row.id)).toEqual([ids.sending]);
      const lease = runtime.db
        .query<{ n: number }, [string]>("SELECT count(*) AS n FROM leases WHERE expires_at > ?")
        .get(new Date().toISOString());
      expect(lease?.n).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("refuses a wrong passphrase and a tampered archive", async () => {
    const { config } = await seed();
    const out = path.join(root, "backup.npbak");
    await createBackup({ config, out, passphrase: PASSPHRASE, scryptN: FAST });
    const tmpDir = path.join(root, "tmp");
    await expect(verifyBackup({ input: out, passphrase: "not the right passphrase", tmpDir })).rejects.toThrow(
      /wrong passphrase/,
    );
    await expect(verifyBackup({ input: out, tmpDir })).rejects.toThrow(/encrypted/);

    const bytes = readFileSync(out);
    const flipped = Buffer.from(bytes);
    const at = bytes.length - 40;
    flipped.writeUInt8((flipped.readUInt8(at) ^ 0xff) & 0xff, at);
    writeFileSync(path.join(root, "flipped.npbak"), flipped);
    await expect(
      verifyBackup({ input: path.join(root, "flipped.npbak"), passphrase: PASSPHRASE, tmpDir }),
    ).rejects.toThrow(/authentication/);

    writeFileSync(path.join(root, "short.npbak"), bytes.subarray(0, bytes.length - 100));
    await expect(
      verifyBackup({ input: path.join(root, "short.npbak"), passphrase: PASSPHRASE, tmpDir }),
    ).rejects.toThrow(BackupError);

    // Editing the plaintext header (here: the scrypt cost) breaks every frame's authentication.
    const text = bytes.toString("latin1").replace(`"N":${FAST}`, `"N":${FAST * 2}`);
    writeFileSync(path.join(root, "header.npbak"), Buffer.from(text, "latin1"));
    await expect(
      verifyBackup({ input: path.join(root, "header.npbak"), passphrase: PASSPHRASE, tmpDir }),
    ).rejects.toThrow(/wrong passphrase|authentication/);
  });

  it("detects a checksum mismatch in an unencrypted archive", async () => {
    const db = validDbBytes();
    const file = path.join(root, "bad-sum.npbak");
    writeFileSync(
      file,
      handMade(
        [{ path: "data/runtime.db", data: db }],
        [{ path: "data/runtime.db", size: db.length, sha256: "0".repeat(64) }],
      ),
    );
    await expect(verifyBackup({ input: file, tmpDir: path.join(root, "tmp") })).rejects.toThrow(/checksum mismatch/);
    const extra = path.join(root, "extra.npbak");
    writeFileSync(
      extra,
      handMade(
        [
          { path: "data/runtime.db", data: db },
          { path: "data/memory/x.md", data: Buffer.from("x") },
        ],
        [{ path: "data/runtime.db", size: db.length, sha256: createHash("sha256").update(db).digest("hex") }],
      ),
    );
    await expect(verifyBackup({ input: extra, tmpDir: path.join(root, "tmp") })).rejects.toThrow(/does not list/);
  });

  it("leaves the vault key out of an unencrypted archive unless asked", async () => {
    const { config } = await seed();
    const plain = await createBackup({ config, out: path.join(root, "plain.npbak") });
    expect(plain.manifest.vaultKey).toBe("excluded");
    expect(plain.manifest.files.some((file) => file.path === "data/secrets/vault.key")).toBe(false);
    expect(plain.warnings.join()).toContain("vault key is not in this unencrypted archive");
    expect(plain.manifest.excluded.map((item) => item.path)).toContain("data/secrets/vault.key");
    const key = readFileSync(path.join(config.secretsDir, "vault.key"), "utf8").trim();
    expect(readFileSync(path.join(root, "plain.npbak")).includes(Buffer.from(key))).toBe(false);

    const forced = await createBackup({ config, out: path.join(root, "forced.npbak"), includeVaultKey: true });
    expect(forced.manifest.vaultKey).toBe("included");
    expect(forced.warnings.join()).toContain("UNENCRYPTED");

    const fromEnv = await createBackup({
      config: { ...config, vaultKey: "a".repeat(64) },
      out: path.join(root, "env.npbak"),
      passphrase: PASSPHRASE,
      scryptN: FAST,
    });
    expect(fromEnv.manifest.vaultKey).toBe("env");
    expect(fromEnv.manifest.files.some((file) => file.path === "data/secrets/vault.key")).toBe(false);
  });

  it("restores files with the date of their last change, which recalled notes carry", async () => {
    const { config: source } = await seed();
    const changed = new Date("2026-03-04T05:06:07.000Z");
    const note = (config: Config) => path.join(config.memoryDir, "notes", "car.md");
    writeFileSync(note(source), "# Car\nSkoda");
    utimesSync(note(source), changed, changed);
    const out = path.join(root, "dated.npbak");
    await createBackup({ config: source, out });
    const target = configFor("dated");
    await restoreBackup({ config: target, input: out });
    expect(statSync(note(target)).mtime).toEqual(changed);
  });

  it("includes the workspace only when asked and restores it", async () => {
    const { config } = await seed();
    const out = path.join(root, "ws.npbak");
    const backup = await createBackup({ config, out, includeWorkspace: true });
    expect(backup.manifest.files.map((file) => file.path)).toContain("workspace/work.txt");
    const target = configFor("dst");
    writeFileSync(path.join(target.workspaceDir, "old.txt"), "old\n");
    await restoreBackup({ config: target, input: out, force: true });
    expect(readFileSync(path.join(target.workspaceDir, "work.txt"), "utf8")).toBe("workspace file\n");
    expect(existsSync(path.join(target.workspaceDir, "old.txt"))).toBe(false);
  });

  it("does not let the agent do again what was written on Discord since the backup", async () => {
    const { config } = await seed();
    const seen = "SELECT count(*) AS n FROM schema_meta WHERE key LIKE 'discord_seen:%'";
    const db = openDb(config.dbPath);
    db.run("INSERT INTO schema_meta (key, value) VALUES ('discord_seen:5', '1')");
    db.close();
    const { out } = await createBackup({ config });
    const target = configFor("dst");
    await restoreBackup({ config: target, input: out, force: true });
    const restored = openDb(target.dbPath);
    expect(restored.query<{ n: number }, []>(seen).get()?.n).toBe(0);
    restored.close();
  });

  it("replaces a damaged database, which doctor explains", async () => {
    const { config } = await seed();
    const { out } = await createBackup({ config });
    for (const suffix of ["-wal", "-shm"]) rmSync(`${config.dbPath}${suffix}`, { force: true });
    writeFileSync(config.dbPath, "this is not a database, whatever its name says".repeat(200));
    expect(() => openDb(config.dbPath)).toThrow("is damaged");
    const check = databaseCheck(databaseSummary(config));
    expect(check).toMatchObject({ status: "fail", name: "Database" });
    expect(check.fix).toContain(`nightporter restore ${out} --force`);
    const restored = await restoreBackup({ config, input: out, force: true });
    expect(restored.stopped).toBe(true);
    expect(inspectSchema(config.dbPath, { integrity: true })).toMatchObject({ state: "current", integrity: ["ok"] });
  });

  it("does not send someone back to a backup when the database only cannot be opened", async () => {
    const { config } = await seed();
    await createBackup({ config });
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${config.dbPath}${suffix}`, { force: true });
    mkdirSync(config.dbPath);
    expect(() => openDb(config.dbPath)).toThrow(`cannot open the database ${config.dbPath}`);
    const check = databaseCheck(databaseSummary(config));
    expect(check.detail).toStartWith("cannot be opened: ");
    expect(check.fix).toContain(`owns ${config.dbPath}`);
    expect(check.fix).not.toContain("restore");
  });

  it("rejects unsafe entry paths and writes nothing outside the target", async () => {
    for (const bad of [
      "/etc/passwd",
      "data/../../evil",
      "workspace/../x",
      "../x",
      "data/backups/x",
      "data/STOP",
      "other/x",
      "data\\x",
      "data//x",
    ]) {
      expect(() => assertSafeEntryPath(bad)).toThrow(BackupError);
    }
    expect(() => assertSafeEntryPath("data/memory/notes.md")).not.toThrow();
    const file = path.join(root, "evil.npbak");
    writeFileSync(
      file,
      handMade([
        { path: "data/runtime.db", data: validDbBytes() },
        { path: "data/../../escaped", data: Buffer.from("x") },
      ]),
    );
    const target = configFor("dst");
    await expect(restoreBackup({ config: target, input: file })).rejects.toThrow(/path traversal/);
    expect(existsSync(path.join(root, "escaped"))).toBe(false);
    expect(existsSync(path.join(root, "dst", "escaped"))).toBe(false);
    expect(readdirSync(target.dataDir).some((name) => name.startsWith(".restore-"))).toBe(false);
  });

  it("refuses while a lease is live, over existing data without --force, and other schemas", async () => {
    const { config } = await seed();
    const out = path.join(root, "backup.npbak");
    await createBackup({ config, out });

    const target = configFor("dst");
    const db = openDb(target.dbPath);
    acquireLease(db, "default", { ttlMs: 60_000 });
    db.close();
    await expect(restoreBackup({ config: target, input: out, force: true })).rejects.toThrow(/runtime is using/);

    const db2 = openDb(target.dbPath);
    db2.prepare("UPDATE leases SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    db2.close();
    await expect(restoreBackup({ config: target, input: out })).rejects.toThrow(/already holds data/);
    const result = await restoreBackup({ config: target, input: out, force: true, stop: false });
    expect(result.stopped).toBe(false);
    expect(existsSync(target.stopPath)).toBe(false);
    expect(result.previousData).not.toBeNull();
    expect(existsSync(path.join(result.previousData ?? "", "runtime.db"))).toBe(true);

    // A backup with another schema version is refused before anything moves.
    const newer = path.join(root, "newer.db");
    const raw = new Database(newer);
    raw.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    raw.run("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    raw.close();
    const file = path.join(root, "newer.npbak");
    writeFileSync(file, handMade([{ path: "data/runtime.db", data: readFileSync(newer) }]));
    const fresh = configFor("fresh");
    await expect(restoreBackup({ config: fresh, input: file })).rejects.toThrow(/does not match this build/);
    expect(existsSync(fresh.dbPath)).toBe(false);
  });

  it("backs up while the runtime is running, to stdout, and prunes with --keep", async () => {
    const runtime = createRuntime({ config: configFor("live") });
    try {
      insertEvent(runtime.db, { source: "webhook", sourceId: "live-1", payload: {} });
      const chunks: Buffer[] = [];
      const { Writable } = await import("node:stream");
      const sink = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
      });
      const result = await createBackup({ config: runtime.config, out: "-", stdout: sink });
      expect(result.out).toBe("-");
      const file = path.join(root, "stdout.npbak");
      writeFileSync(file, Buffer.concat(chunks));
      const verified = await verifyBackup({ input: file, tmpDir: path.join(root, "tmp") });
      expect(verified.manifest.counts.pendingEvents).toBe(1);

      for (let i = 0; i < 3; i += 1) {
        await createBackup({ config: runtime.config, keep: 2, now: new Date(Date.UTC(2026, 0, 1 + i)) });
      }
      const archives = listArchives(runtime.config);
      expect(archives).toHaveLength(2);
      expect(archives[0]).toContain("2026-01-03");
      expect(statSync(runtime.config.backupsDir).mode & 0o777).toBe(0o700);
    } finally {
      await runtime.close();
    }
  });

  it("reads the passphrase from a file or the environment, never argv", () => {
    const file = path.join(root, "pass");
    writeFileSync(file, `${PASSPHRASE}\n`);
    expect(readPassphrase(file, {})).toBe(PASSPHRASE);
    expect(readPassphrase(undefined, { BACKUP_PASSPHRASE_FILE: file })).toBe(PASSPHRASE);
    expect(readPassphrase(undefined, { BACKUP_PASSPHRASE: "from-env-123" })).toBe("from-env-123");
    expect(readPassphrase(undefined, {})).toBeUndefined();
  });

  it("keeps DATA_DIR/backups out of the agent's file tools", async () => {
    const { config } = await seed();
    await createBackup({ config });
    const [archive] = listArchives(config);
    expect(archive).toBeDefined();
    expect(() => resolveForRead(config, archive ?? "")).toThrow();
    expect(() => resolveForRead(config, config.backupsDir)).toThrow();
  });
});

describe("schema versioning", () => {
  it("creates the schema once in an empty database and opens it again unchanged", () => {
    const dir = path.join(root, "fresh");
    mkdirSync(dir);
    const file = path.join(dir, "runtime.db");
    const instance = () => {
      const db = openDb(file);
      try {
        expect(storedSchemaVersion(db)).toBe(SCHEMA_VERSION);
        return db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key = 'instance_id'").get()?.value;
      } finally {
        db.close();
      }
    };
    const first = instance();
    expect(first).toBeTruthy();
    expect(instance()).toBe(first);
    expect(inspectSchema(file, { integrity: true })).toMatchObject({
      state: "current",
      stored: SCHEMA_VERSION,
      integrity: ["ok"],
    });
    openDb(":memory:").close();
  });

  it("refuses a database with another schema version, or none, and leaves it untouched", () => {
    for (const version of [SCHEMA_VERSION + 1, 0]) {
      const dir = path.join(root, `other-${version}`);
      mkdirSync(dir);
      const file = path.join(dir, "runtime.db");
      const raw = new Database(file);
      raw.run("CREATE TABLE something (id INTEGER)");
      raw.run(`PRAGMA user_version = ${version}`);
      raw.close();
      const digest = () => createHash("sha256").update(readFileSync(file)).digest("hex");
      const before = digest();
      expect(() => openDb(file)).toThrow(SchemaMismatchError);
      expect(() => openDb(file)).toThrow(`database schema ${version} does not match this build (${SCHEMA_VERSION})`);
      expect(digest()).toBe(before);
      expect(readdirSync(dir)).toEqual(["runtime.db"]);
      expect(inspectSchema(file).state).toBe("does not match this build");
    }
  });
});
