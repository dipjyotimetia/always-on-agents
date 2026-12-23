import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, operatorConfigDir, type Config } from "../src/core/config.js";
import { openDb, type Db } from "../src/core/db.js";
import { createIngressServer } from "../src/http/server.js";
import { serverOrigin } from "../src/cli/remote.js";
import { login, PASSWORD_FILE, session, setPassword, verifier } from "../src/operator/sessions.js";
import { LiveBus } from "../src/ops/live.js";
import { restoreBackup } from "../src/ops/backup/restore.js";
import { assertSafeEntryPath } from "../src/ops/backup/format.js";
import { createBackup } from "../src/ops/backup/create.js";
import { createDeferredCall, getDeferredCall } from "../src/permissions/defer.js";
import { parseJsonObject } from "../src/util/json.js";

let root: string;
let config: Config;
let db: Db;
let base: string;
let live: LiveBus;
let server: ReturnType<typeof createIngressServer>;
const password = "test operator password";
const headers = { "content-type": "application/json", "x-nightporter-csrf": "1" };

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-operator-"));
  config = loadConfig({
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    approvalSecret: "mock-operator-integration-secret",
    rateLimitPerMinute: 10,
  });
  db = openDb(config.dbPath);
  live = new LiveBus();
  server = createIngressServer({ db, config, live });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No port");
  base = "http://127.0.0.1:" + addr.port;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function post(route: string, data: object, extra: Record<string, string> = {}) {
  return fetch(base + route, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(data) });
}

it("exchanges the approval secret for a browser session until setup, then requires the password", async () => {
  expect(config.sandboxHidePaths).toContain(operatorConfigDir());
  expect((await fetch(base + "/metrics")).status).toBe(401);
  expect((await fetch(base + "/metrics", { headers: { "x-approval-secret": config.approvalSecret } })).status).toBe(
    200,
  );
  const first = await post("/api/auth/login", { password: config.approvalSecret });
  expect(first.status).toBe(200);
  const old = first.headers.get("set-cookie")?.split(";")[0] ?? "";
  await setPassword(db, config, "setup", password);
  expect((await fetch(base + "/api/dashboard", { headers: { cookie: old } })).status).toBe(401);
  expect((await post("/api/auth/login", { password: config.approvalSecret })).status).toBe(401);
  expect((await post("/api/auth/login", { password }, { origin: "https://example.org" })).status).toBe(403);
  expect((await post("/api/auth/login", { password }, { "x-nightporter-csrf": "" })).status).toBe(403);
  const res = await post("/api/auth/login", { password });
  expect(res.status).toBe(200);
  const raw = res.headers.get("set-cookie") ?? "";
  expect(raw).toMatch(/HttpOnly/i);
  expect(raw).toMatch(/SameSite=Strict/i);
  expect(await res.text()).not.toContain("token");
  const cookie = raw.split(";")[0] ?? "";
  const read = () => fetch(base + "/api/dashboard", { headers: { cookie } });
  expect((await read()).status).toBe(200);
  expect((await post("/api/control/stop", {}, { cookie, "x-nightporter-csrf": "" })).status).toBe(403);
  const stream = await fetch(base + "/api/stream", { headers: { cookie }, signal: AbortSignal.timeout(3000) });
  const reader = stream.body?.getReader();
  expect((await reader?.read())?.done).toBe(false);
  expect((await post("/api/auth/logout", {}, { cookie })).status).toBe(200);
  live.begin({ sessionKey: "after-revocation", events: [] });
  expect((await reader?.read())?.done).toBe(true);
  expect((await read()).status).toBe(401);
});

it("issues Secure cookies through the private Serve listener and refuses Funnel", async () => {
  const proxy = createIngressServer({ db, config, serveListener: true });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const addr = proxy.address();
  if (!addr || typeof addr === "string") throw new Error("No port");
  const url = `http://127.0.0.1:${addr.port}/api/auth/login`;
  const options = { method: "POST", headers, body: JSON.stringify({ password: config.approvalSecret }) };
  try {
    const blocked = await fetch(url, { ...options, headers: { ...headers, "tailscale-funnel-request": "1" } });
    expect(blocked.status).toBe(403);
    expect((await fetch(url, options)).headers.get("set-cookie")).toContain("Secure");
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});

it("limits attempts before password verification and rejects insecure remote URLs", async () => {
  config.rateLimitPerMinute = 2;
  for (const status of [401, 401, 429])
    expect((await post("/api/auth/login", { password: "wrong" })).status).toBe(status);
  expect(() => serverOrigin("http://agent.example")).toThrow();
  expect(() => serverOrigin("https://user@example.org")).toThrow();
  expect(serverOrigin("https://agent.example/")).toBe("https://agent.example");
});

it("rotates credentials, expires sessions, and restores without rolling back the password", async () => {
  await expect(setPassword(db, config, "setup", "short")).rejects.toThrow();
  await setPassword(db, config, "setup", password);
  await expect(setPassword(db, config, "setup", password)).rejects.toThrow();
  expect(statSync(path.join(config.secretsDir, PASSWORD_FILE)).mode & 0o777).toBe(0o600);
  expect(verifier(config)).toStartWith("$argon2id$");
  const first = await login(db, config, password, true);
  if (!first) throw new Error("login failed");
  expect(session(db, config, first.token, false)).toBeUndefined();
  expect(JSON.stringify(db.query("SELECT * FROM operator_sessions").all())).not.toContain(first.token);
  db.run("UPDATE operator_sessions SET expires_at = 0");
  expect(session(db, config, first.token, true)).toBeUndefined();
  const second = await login(db, config, password, true);
  if (!second) throw new Error("login failed");
  const out = path.join(root, "snapshot.npbak");
  await createBackup({ config, out });
  expect(() => assertSafeEntryPath("data/secrets/operator.argon2")).toThrow();
  expect(session(db, config, second.token, true)).toBeDefined();
  await expect(setPassword(db, config, "change-password", password, "wrong")).rejects.toThrow();
  await setPassword(db, config, "change-password", password + " updated", password);
  expect(session(db, config, second.token, true)).toBeUndefined();
  const updated = verifier(config);
  db.close();
  await restoreBackup({ config, input: out, force: true });
  db = openDb(config.dbPath);
  expect(verifier(config)).toBe(updated);
  expect(db.query("SELECT * FROM operator_sessions").all()).toHaveLength(0);
  expect(await login(db, config, password, true)).toBeUndefined();
});

it("runs CLI setup and remote approvals without a local runtime, then revokes sessions", async () => {
  const localData = path.join(root, "client-data");
  async function cli(args: string[], input?: string, success = true) {
    const local = args[0] === "auth";
    const proc = Bun.spawn(
      [
        process.execPath,
        path.resolve("src/cli.ts"),
        ...args,
        ...(local ? [] : ["--server", base]),
        ...(input ? ["--password-stdin"] : []),
      ],
      {
        cwd: root,
        env: {
          DATA_DIR: local ? config.dataDir : localData,
          WORKSPACE_DIR: config.workspaceDir,
          BRAIN: "mock",
          NIGHTPORTER_HOME: root,
          NIGHTPORTER_CREDENTIAL_STORE: "file",
        },
        stdin: input ? new Blob([input + "\n"]) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, out, err] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
    expect(out + err).not.toContain(password);
    if (success && code !== 0) throw new Error(err);
    expect(code === 0).toBe(success);
    return out;
  }
  await cli(["auth", "setup"], password);
  await cli(["login"], password);
  expect(await cli(["whoami"])).toContain('"via": "password"');
  expect(parseJsonObject(await cli(["remote", "status"]))["metrics"]).toBeDefined();
  for (const action of ["approve", "deny"]) {
    const row = createDeferredCall(db, { sessionKey: "ui:test", toolName: "send_external", args: { text: "test" } });
    expect(await cli(["remote", "approval", "list"])).toContain(row.id);
    await cli(["remote", "approval", action, row.id]);
    expect(getDeferredCall(db, row.id)?.status).toBe(action === "approve" ? "approved" : "denied");
  }
  await cli(["logout"]);
  await cli(["whoami"], undefined, false);
  await cli(["login"], password);
  await cli(["auth", "revoke-all"]);
  await cli(["remote", "status"], undefined, false);
  await cli(["auth", "reset-password"], password + " new");
  await cli(["login"], password, false);
  expect(existsSync(localData)).toBe(false);
}, 30000);
