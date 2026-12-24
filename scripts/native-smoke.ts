#!/usr/bin/env bun
/**
 * Release check for a standalone executable (docs/release-and-distribution.md).
 *
 *   bun scripts/native-smoke.ts <executable> [--expect-version 0.1.0] [--expect-commit <sha>]
 *
 * Copies the executable into an empty directory and runs it with a minimal
 * environment (no repository, package.json, node_modules or Bun on PATH):
 * version, first run, repeat init, password setup, serve, health and readiness,
 * the embedded dashboard and its assets, sign-in, an offline mock interaction,
 * graceful shutdown, and a restart from another directory with the same state.
 * Bun runs only this script; the executable never sees it.
 */
import { copyFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { readSettings } from "../src/cli/env-file.js";
import { recordOrEmpty, stringField, tryParseJson } from "../src/util/json.js";
import { freePort } from "./lib/free-port.js";
import { tmpdir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const source = args[0];
if (!source || source.startsWith("--")) {
  console.error("usage: bun scripts/native-smoke.ts <executable> [--expect-version X] [--expect-commit SHA]");
  process.exit(2);
}
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const expectVersion = option("--expect-version");
const expectCommit = option("--expect-commit");
const PASSWORD = "native-smoke-password-0123456789";

const root = mkdtempSync(path.join(tmpdir(), "nightporter-native-"));
const home = path.join(root, "home");
const bin = path.join(root, "bin");
mkdirSync(home, { recursive: true });
mkdirSync(bin, { recursive: true });
const exe = path.join(bin, "nightporter");
copyFileSync(path.resolve(source), exe);
chmodSync(exe, 0o755);

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

const port = await freePort();
// Minimal environment: only system directories on PATH, no Bun or Node.js.
const env: Record<string, string> = {
  HOME: home,
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "C",
};

async function run(cmd: string[], cwd: string, input?: string) {
  const proc = Bun.spawn([exe, ...cmd], {
    cwd,
    env,
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
  return { code, stdout, stderr };
}

async function waitFor(url: string, seconds: number): Promise<Response | undefined> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return res;
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(250);
  }
  return undefined;
}

async function serve(cwd: string) {
  const proc = Bun.spawn([exe, "serve"], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const logs = Promise.all([proc.stdout.text(), proc.stderr.text()]).then(([out, err]) => out + err);
  return { proc, logs };
}

const base = `http://127.0.0.1:${port}`;
const workA = path.join(root, "work-a");
const workB = path.join(root, "work-b");
mkdirSync(workA);
mkdirSync(workB);

try {
  const size = statSync(exe).size;
  console.log(`executable ${source} (${(size / 1024 / 1024).toFixed(1)} MiB), state in ${root}`);

  const version = await run(["--version"], workA);
  check("--version", version.code === 0 && /^\d+\.\d+\.\d+/.test(version.stdout.trim()), version.stdout.trim());
  if (expectVersion)
    check("version matches the release", version.stdout.trim() === expectVersion, `expected ${expectVersion}`);
  const info = await run(["version"], workA);
  const parsed = recordOrEmpty(tryParseJson(info.stdout));
  const field = (key: string) => stringField(parsed, key) ?? "";
  check("version reports a standalone executable", field("packaging") === "executable", field("packaging"));
  if (expectCommit) check("commit matches the release", field("commit") === expectCommit, field("commit"));

  const unconfigured = await run([], workA);
  check(
    "bare start without settings fails clearly",
    unconfigured.code !== 0 && unconfigured.stderr.includes("nightporter init"),
  );

  const init = await run(["init", "--non-interactive", "--provider", "mock", "--port", String(port), "--json"], workA);
  check("init", init.code === 0, init.stderr.trim());
  const envFile = path.join(home, ".nightporter", "config", "agent.env");
  const first = readFileSync(envFile, "utf8");
  check("settings file is private", (statSync(envFile).mode & 0o077) === 0);
  check("settings file has no secrets", !/[0-9a-f]{64}/.test(first));
  check("init output has no secrets", !/[0-9a-f]{64}/.test(init.stdout + init.stderr));
  const again = await run(["init", "--non-interactive", "--json"], workB);
  check("repeat init keeps settings", again.code === 0 && readFileSync(envFile, "utf8") === first);

  const auth = await run(["auth", "setup", "--password-stdin"], workB, `${PASSWORD}\n`);
  check("auth setup", auth.code === 0, auth.stderr.trim());
  const doctor = await run(["doctor", "--json"], workB);
  check(
    "doctor",
    doctor.code === 0 && doctor.stdout.includes('"source": "embedded"'),
    doctor.stderr.trim().slice(0, 200),
  );

  // Without a browser on this machine, but with everything in the executable that starts one.
  env["BROWSER"] = "true";
  const browser = await run(["doctor", "--json"], workB);
  delete env["BROWSER"];
  check("browser support is complete", browser.stdout !== "" && !browser.stdout.includes("Cannot find module"));

  const approval = readSettings(envFile, env).secrets.get("APPROVAL_SECRET") ?? "";
  for (const [label, cwd, fresh] of [
    ["first start", workA, true],
    ["restart from another directory", workB, false],
  ] as const) {
    const { proc, logs } = await serve(cwd);
    const ready = await waitFor(`${base}/ready`, 30);
    check(`${label}: /ready`, Boolean(ready));
    check(`${label}: /health`, (await fetch(`${base}/health`)).ok);

    const page = await fetch(`${base}/ui`);
    const html = await page.text();
    const assets = [...html.matchAll(/\/ui\/assets\/([\w.-]+)/g)].map((match) => match[1] ?? "");
    check(`${label}: /ui is the built dashboard`, page.ok && assets.length > 0 && !html.includes("not built"));
    for (const name of new Set(assets)) {
      const res = await fetch(`${base}/ui/assets/${name}`);
      check(`${label}: asset ${name}`, res.ok && (await res.arrayBuffer()).byteLength > 0);
    }
    check(`${label}: unknown asset is 404`, (await fetch(`${base}/ui/assets/missing-0000.js`)).status === 404);

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-nightporter-csrf": "1" },
      body: JSON.stringify({ password: PASSWORD, client: "cli" }),
    });
    const token = login.ok ? String(Reflect.get(Object(await login.json()), "token")) : "";
    check(`${label}: sign in`, /^[0-9a-f]{64}$/.test(token), String(login.status));
    const bearer = { authorization: `Bearer ${token}` };

    if (fresh) {
      const event = await fetch(`${base}/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-approval-secret": approval },
        body: JSON.stringify({
          sourceId: "native-smoke",
          sessionKey: "native-smoke",
          payload: { text: "Hello from the release check" },
        }),
      });
      check("mock event accepted", event.ok, String(event.status));
    }
    let status = "";
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const res = await fetch(`${base}/api/events`, { headers: bearer });
      const body: unknown = res.ok ? await res.json() : {};
      const events: unknown = Reflect.get(Object(body), "events");
      const found: unknown = Array.isArray(events)
        ? events.find((item: unknown) => Reflect.get(Object(item), "source") === "webhook")
        : undefined;
      status = found ? String(Reflect.get(Object(found), "status")) : "";
      if (status === "done" || status === "dead") break;
      await Bun.sleep(500);
    }
    check(`${label}: mock interaction ${fresh ? "completed" : "persisted"}`, status === "done", status || "missing");

    proc.kill("SIGTERM");
    const code = await Promise.race([proc.exited, Bun.sleep(15_000).then(() => "timeout" as const)]);
    if (code === "timeout") proc.kill("SIGKILL");
    check(`${label}: graceful shutdown`, code === 0 || code === 143, String(code));
    const output = await logs;
    check(`${label}: logs have no secrets`, !output.includes(approval) && !output.includes(PASSWORD));
  }
} finally {
  if (failures === 0) rmSync(root, { recursive: true, force: true });
  else console.log(`state kept for inspection: ${root}`);
}

console.log(failures === 0 ? "native smoke test passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
