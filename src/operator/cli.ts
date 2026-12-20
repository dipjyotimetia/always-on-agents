import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { loadConfig, operatorConfigDir } from "../core/config.js";
import { openDb } from "../core/db.js";
import { isRecord, parseJsonObject } from "../util/json.js";
import { revoke, setPassword, verifier } from "./sessions.js";

async function prompt(label: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("Use --password-stdin for non-interactive input.");
  const output = new Writable({ write(_data, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const abort = new AbortController();
  rl.once("SIGINT", () => abort.abort());
  rl.once("close", () => abort.abort());
  process.stderr.write(label);
  try {
    return await rl.question("", { signal: abort.signal });
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

async function passwords(stdin: boolean, action: string) {
  const change = action === "change-password";
  if (stdin) {
    if (process.stdin.isTTY) throw new Error("Pipe a password into stdin or omit --password-stdin.");
    const lines = (await Bun.stdin.text()).replace(/\r?\n$/, "").split(/\r?\n/);
    if (lines.length !== (change ? 2 : 1)) throw new Error("Expected one line per password.");
    return { current: change ? lines[0] : undefined, password: lines.at(-1) ?? "" };
  }
  const current = change ? await prompt("Current password: ") : undefined;
  const password = await prompt(action === "login" ? "Password: " : "New password: ");
  if (action !== "login" && password !== await prompt("Confirm password: ")) throw new Error("Passwords do not match.");
  return { current, password };
}

async function admin(args: string[], stdin: boolean) {
  const [action] = args;
  if (args.length !== 1) throw new Error("Expected one auth subcommand.");
  const config = loadConfig();
  if (action === "status") {
    console.log(JSON.stringify({ passwordConfigured: Boolean(verifier(config)), controlApi: config.enableUi }));
    return;
  }
  if (action !== "setup" && action !== "change-password" && action !== "reset-password" && action !== "revoke-all") {
    throw new Error("Use auth setup|status|change-password|reset-password|revoke-all.");
  }
  if (action === "setup" && verifier(config)) throw new Error("Password already configured. Use auth change-password.");
  const db = openDb(config.dbPath);
  try {
    if (action === "revoke-all") return revoke(db);
    const { current, password } = await passwords(stdin, action);
    await setPassword(db, config, action, password, current);
    console.log("Password configured. Previous login sessions revoked.");
  } finally {
    db.close();
  }
}

export function serverOrigin(raw: string): string {
  const url = URL.parse(raw);
  if (!url) throw new Error("Invalid server origin.");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new Error("Expected an HTTPS origin or loopback HTTP URL.");
  }
  return url.origin;
}

function save(file: string, value: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

function credentials(origin: string) {
  const dir = operatorConfigDir();
  const file = path.join(dir, createHash("sha256").update(origin).digest("hex") + ".json");
  const key = { service: "always-on-agents", name: origin };
  const stored = existsSync(file) ? parseJsonObject(readFileSync(file, "utf8")) : {};
  return {
    async put(token: string) {
      const keyring = process.env["AOA_CREDENTIAL_STORE"] !== "file" &&
        await Bun.secrets.set({ ...key, value: token }).then(() => true, () => false);
      if (!keyring) console.error("Using owner-only session file.");
      save(file, JSON.stringify(keyring ? { origin, keyring } : { origin, token }));
    },
    async get() {
      if (stored["origin"] !== origin) throw new Error("Run always-on login for this server first.");
      const token = stored["keyring"] ? await Bun.secrets.get(key) : stored["token"];
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Run always-on login again.");
      return token;
    },
    async clear() {
      if (stored["keyring"]) await Bun.secrets.delete(key);
      unlinkSync(file);
    },
  };
}

export async function operatorCommand(cmd: string, args: string[]) {
  const stdin = args.includes("--password-stdin");
  if (stdin) args.splice(args.indexOf("--password-stdin"), 1);
  if (cmd === "auth") return admin(args, stdin);
  const index = args.indexOf("--server");
  const raw = index < 0 ? process.env["AOA_SERVER"] ?? "http://localhost:8787" : args.splice(index, 2)[1];
  if (!raw || (cmd !== "remote" && args.length)) throw new Error("Expected --server <origin>.");
  const origin = serverOrigin(raw);
  const store = credentials(origin);
  async function request(route: string, token?: string, data?: object) {
    const response = await fetch(origin + route, {
      method: data ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "x-aoa-csrf": "1", "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    if (response.status === 401) throw new Error("Authentication failed. Check your password or log in again.");
    if (response.status === 429) throw new Error("Too many attempts. Retry in a minute.");
    if (!response.ok) throw new Error(`Control API returned HTTP ${response.status}.`);
    const result: unknown = await response.json();
    if (!isRecord(result)) throw new Error("Unexpected control API response.");
    return result;
  }
  if (cmd === "login") {
    if (!stdin) console.error(`Signing in to ${origin}`);
    const { password } = await passwords(stdin, cmd);
    const result = await request("/api/auth/login", undefined, { password, client: "cli" });
    const token = result["token"];
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid session response.");
    await store.put(token);
    console.log(`Signed in to ${origin} for 24 hours.`);
    return;
  }
  const token = await store.get();
  if (cmd === "logout") {
    try {
      await request("/api/auth/logout", token, {});
    } finally {
      await store.clear();
    }
    console.log("Signed out.");
    return;
  }
  const [section, action, id] = args;
  let result: Record<string, unknown>;
  if (cmd === "whoami") {
    result = await request("/api/whoami", token);
    if (!result["operator"]) throw new Error("Session expired. Run always-on login again.");
  } else if (section === "status" && args.length === 1) {
    result = await request("/api/dashboard", token);
  } else if (section === "approval" && action === "list" && args.length === 2) {
    result = await request("/api/approvals?pending=1", token);
  } else if (section === "approval" && (action === "approve" || action === "deny") && id && /^[\w-]+$/.test(id) && args.length === 3) {
    result = await request("/api/approvals/" + id, token, { decision: action === "approve" ? "approved" : "denied" });
  } else throw new Error("Use remote status or remote approval list|approve <id>|deny <id>.");
  console.log(JSON.stringify(result, null, 2));
}
