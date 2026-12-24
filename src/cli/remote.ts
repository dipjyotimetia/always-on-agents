import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { loadConfig, operatorConfigDir } from "../core/config.js";
import { openDb } from "../core/db.js";
import { errorMessage } from "../util/errors.js";
import { isRecord, parseJsonObject, stringField } from "../util/json.js";
import { cell, print, printRows, when, type OutputOptions } from "./output.js";
import { recordAudit } from "../ops/audit.js";
import { revoke, setPassword, verifier } from "../operator/sessions.js";
import * as z from "zod/mini";
import { api, issueText, routeUrl, type CallArgs, type Route } from "../http/ui/contract.js";
import { tell } from "./terminal.js";

/** Ctrl-C or Ctrl-D at a hidden question. */
export class PromptCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "PromptCancelled";
  }
}

export async function prompt(label: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("Use --password-stdin for non-interactive input.");
  const output = new Writable({
    write(_data, _encoding, done) {
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const abort = new AbortController();
  rl.once("SIGINT", () => abort.abort());
  rl.once("close", () => abort.abort());
  process.stderr.write(label);
  try {
    return await rl.question("", { signal: abort.signal });
  } catch {
    throw new PromptCancelled();
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

export async function passwords(stdin: boolean, action: string) {
  const change = action === "change-password";
  if (stdin) {
    if (process.stdin.isTTY) throw new Error("Pipe a password into stdin or omit --password-stdin.");
    const lines = (await Bun.stdin.text()).replace(/\r?\n$/, "").split(/\r?\n/);
    if (lines.length !== (change ? 2 : 1)) throw new Error("Expected one line per password.");
    return { current: change ? lines[0] : undefined, password: lines.at(-1) ?? "" };
  }
  const current = change ? await prompt("Current password: ") : undefined;
  const password = await prompt(action === "login" ? "Password: " : "New password: ");
  if (action !== "login" && password !== (await prompt("Confirm password: ")))
    throw new Error("Passwords do not match.");
  return { current, password };
}

export type AuthAction = "setup" | "status" | "change-password" | "reset-password" | "revoke-all";

/** nightporter auth <action>: local password administration on DATA_DIR. */
export async function authCommand(action: AuthAction, options: { passwordStdin?: boolean }): Promise<void> {
  const config = loadConfig();
  if (action === "status") {
    console.log(JSON.stringify({ passwordConfigured: Boolean(verifier(config)), controlApi: config.enableUi }));
    return;
  }
  if (action === "setup" && verifier(config)) throw new Error("Password already configured. Use auth change-password.");
  const db = openDb(config.dbPath);
  try {
    if (action === "revoke-all") {
      revoke(db);
      recordAudit(db, { actor: "cli", action: "operator.sign_out_all" });
      console.log("Every browser and command line is signed out.");
      return;
    }
    const { current, password } = await passwords(options.passwordStdin === true, action);
    await setPassword(db, config, action, password, current);
    recordAudit(db, { actor: "cli", action: "operator.password_set" });
    console.log("Password configured. Previous login sessions revoked.");
  } finally {
    db.close();
  }
}

export function serverOrigin(raw: string): string {
  const url = URL.parse(raw);
  if (!url) throw new Error("Invalid server origin.");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))
  ) {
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
  const key = { service: "nightporter", name: origin };
  const stored = existsSync(file) ? parseJsonObject(readFileSync(file, "utf8")) : {};
  return {
    async put(token: string) {
      const keyring =
        process.env["NIGHTPORTER_CREDENTIAL_STORE"] !== "file" &&
        (await Bun.secrets.set({ ...key, value: token }).then(
          () => true,
          () => false,
        ));
      if (!keyring) tell("Using owner-only session file.");
      save(file, JSON.stringify(keyring ? { origin, keyring } : { origin, token }));
    },
    async get() {
      if (stored["origin"] !== origin) throw new Error("Run nightporter login for this server first.");
      const token = stored["keyring"] ? await Bun.secrets.get(key) : stored["token"];
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Run nightporter login again.");
      return token;
    },
    async clear() {
      if (stored["keyring"]) await Bun.secrets.delete(key);
      unlinkSync(file);
    },
  };
}

/** Say which server did not answer and what to do, not only "unable to connect". */
async function reach(origin: string, send: () => Promise<Response>): Promise<Response> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError")
      throw new Error(`${origin} did not answer within 15 seconds.`);
    throw new Error(
      `Cannot reach ${origin} (${errorMessage(error)}). Start the agent there with \`nightporter serve\`, or name another server with --server.`,
    );
  }
}

/** Requests to a running server's control API with the stored session token. */
function remoteClient(server: string | undefined) {
  const { NIGHTPORTER_SERVER: configured, PORT: port } = process.env;
  // Without a name it is the agent on this machine, on the port its settings give it.
  const origin = serverOrigin(server ?? configured ?? `http://localhost:${port?.trim() || "8787"}`);
  const store = credentials(origin);
  async function request<R extends Route>(route: R, args: CallArgs<R>, token?: string) {
    const parts: { params?: unknown; query?: unknown; body?: unknown } = isRecord(args) ? args : {};
    const checked = z.safeParse(route.body, parts.body ?? {});
    if (!checked.success) throw new Error(issueText(checked.error));
    const post = route.method === "POST";
    const response = await reach(origin, () =>
      fetch(origin + routeUrl(route, parts), {
        method: route.method,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          "x-nightporter-csrf": "1",
          "content-type": "application/json",
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        ...(post ? { body: JSON.stringify(parts.body ?? {}) } : {}),
      }),
    );
    if (response.status === 401) throw new Error("Authentication failed. Check your password or log in again.");
    if (response.status === 429) throw new Error("Too many attempts. Retry in a minute.");
    const result: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const reason = isRecord(result) ? stringField(result, "error") : undefined;
      throw new Error(
        reason ? `${cell(reason)} (HTTP ${response.status})` : `Control API returned HTTP ${response.status}.`,
      );
    }
    if (!isRecord(result)) throw new Error("Unexpected control API response.");
    return result;
  }
  return { origin, store, request };
}

export interface ServerOptions {
  server?: string;
}

export async function loginCommand(options: ServerOptions & { passwordStdin?: boolean }): Promise<void> {
  const { origin, store, request } = remoteClient(options.server);
  const stdin = options.passwordStdin === true;
  if (!stdin) tell(`Signing in to ${origin}`);
  const { password } = await passwords(stdin, "login");
  const result = await request(api.login, { body: { password, client: "cli" } });
  const token = result["token"];
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid session response.");
  await store.put(token);
  console.log(`Signed in to ${origin} for 24 hours.`);
}

export async function logoutCommand(options: ServerOptions): Promise<void> {
  const { store, request } = remoteClient(options.server);
  const token = await store.get();
  try {
    await request(api.logout, {}, token);
  } finally {
    await store.clear();
  }
  console.log("Signed out.");
}

export async function whoamiCommand(options: ServerOptions): Promise<void> {
  const { store, request } = remoteClient(options.server);
  const result = await request(api.whoami, {}, await store.get());
  if (!result["operator"]) throw new Error("Session expired. Run nightporter login again.");
  print(result, true);
}

export type RemoteAction =
  | { kind: "status" }
  | { kind: "system" }
  | { kind: "approvals" }
  | { kind: "decide"; id: string; decision: "approved" | "denied"; reason?: string | undefined };

export async function remoteCommand(action: RemoteAction, options: ServerOptions & OutputOptions): Promise<void> {
  const { store, request } = remoteClient(options.server);
  const token = await store.get();
  let result: Record<string, unknown>;
  if (action.kind === "status") result = await request(api.dashboard, {}, token);
  else if (action.kind === "system") result = await request(api.system, {}, token);
  else if (action.kind === "approvals") {
    result = await request(api.approvals, { query: { pending: true } }, token);
    printRows(
      Array.isArray(result["approvals"]) ? result["approvals"].filter(isRecord) : [],
      [
        { header: "ID", value: (row) => stringField(row, "id") },
        { header: "TOOL", value: (row) => stringField(row, "toolName") },
        { header: "ASKED", value: (row) => when(stringField(row, "createdAt")) },
        { header: "EXPIRES", value: (row) => when(stringField(row, "expiresAt")) },
        { header: "SESSION", value: (row) => stringField(row, "sessionKey"), fill: true },
      ],
      { ...options, empty: "nothing waits for approval", full: result },
    );
    return;
  } else {
    if (!/^[\w-]+$/.test(action.id)) throw new Error("Invalid approval id.");
    result = await request(
      api.decideApproval,
      {
        params: { id: action.id },
        body: { decision: action.decision, ...(action.reason ? { reason: action.reason } : {}) },
      },
      token,
    );
  }
  print(result, true);
}
