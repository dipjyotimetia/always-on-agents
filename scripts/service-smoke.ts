#!/usr/bin/env bun
/**
 * Checks `nightporter service` against the real systemd or launchd of this machine.
 *
 *   bun scripts/service-smoke.ts <executable>
 *
 * It installs the service for the current user, so it refuses to run where one exists.
 * Settings and data are in a temporary NIGHTPORTER_HOME, and the service is removed at the end.
 */
import { chmodSync, copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { serviceInstalled } from "../src/cli/service-state.js";
import { freePort } from "./lib/free-port.js";

const source = process.argv[2];
if (!source) {
  console.error("usage: bun scripts/service-smoke.ts <executable>");
  process.exit(2);
}
if (serviceInstalled()) {
  console.error("the service is already installed for this user; this check would replace it");
  process.exit(2);
}

// Without links, which the temporary folder of macOS is behind: the service runs under its true path.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "nightporter-service-")));
const exe = path.join(root, "nightporter");
copyFileSync(path.resolve(source), exe);
chmodSync(exe, 0o755);
const port = await freePort();
const env = { ...process.env, NIGHTPORTER_HOME: path.join(root, "home") };

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` (${detail})`}`);
  if (!ok) failures++;
}

async function run(cmd: string[]) {
  const proc = Bun.spawn(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
  return { code, out: (stdout + stderr).trim() };
}
const nightporter = (...args: string[]) => run([exe, ...args]);
const serverPid = async () => (await run(["pgrep", "-f", `^${exe} serve`])).out;

async function answers(): Promise<boolean> {
  return await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(2_000) }).then(
    (res) => res.ok,
    () => false,
  );
}
async function until(wanted: () => Promise<boolean>, seconds: number): Promise<boolean> {
  for (const deadline = Date.now() + seconds * 1_000; Date.now() < deadline; await Bun.sleep(250))
    if (await wanted()) return true;
  return false;
}

try {
  const init = await nightporter("init", "--non-interactive", "--provider", "mock", "--port", String(port));
  check("init", init.code === 0, init.out);

  const install = await nightporter("service", "install", "--auto-update");
  check("install", install.code === 0 && install.out.includes("updates itself every night"), install.out);
  check("answers", await answers());
  const status = await nightporter("service", "status");
  check("status says it runs and updates", /^Running\nAutomatic updates: on$/.test(status.out), status.out);
  const first = await serverPid();
  check("one server", /^\d+$/.test(first), first);

  await run(["kill", "-9", first]);
  const replaced = async () => (await serverPid()) !== first && (await answers());
  check("starts again after a crash", await until(replaced, 45));

  const second = await serverPid();
  const restart = await nightporter("service", "restart");
  check("restart", restart.code === 0 && (await serverPid()) !== second && (await answers()), restart.out);

  const again = await nightporter("service", "install", "--no-auto-update");
  check("installing again refreshes it", again.code === 0 && (await answers()), again.out);
  check("nightly updates are off", (await nightporter("service", "status")).out.endsWith("Automatic updates: off"));

  const logs = await nightporter("service", "logs", "-n", "50");
  check("logs", logs.code === 0 && logs.out.includes('"type"'), logs.out.slice(-300));

  const stop = await nightporter("service", "stop");
  check("stop", stop.code === 0 && !(await answers()), stop.out);
  check("status after stop", (await nightporter("service", "status")).code === 3);
  check("stays stopped", !(await until(answers, 12)));
  const start = await nightporter("service", "start");
  check("start", start.code === 0 && (await answers()), start.out);
} finally {
  const uninstall = await nightporter("service", "uninstall");
  check("uninstall", uninstall.code === 0 && !(await answers()) && !serviceInstalled(), uninstall.out);
  if (failures === 0) rmSync(root, { recursive: true, force: true });
  else console.log(`state kept for inspection: ${root}`);
}

console.log(failures === 0 ? "service smoke test passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
