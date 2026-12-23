import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { operatorConfigDir } from "../core/config.js";

/**
 * The per-user settings file written by `nightporter init`: KEY=VALUE lines,
 * mode 0600, in the operator config directory (hidden from sandboxed commands).
 * NIGHTPORTER_ENV_FILE selects another file; NIGHTPORTER_ENV_FILE=none turns loading off.
 */
export function envFilePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env["NIGHTPORTER_ENV_FILE"];
  if (raw === "none" || raw === "") return undefined;
  return raw ? path.resolve(raw) : path.join(operatorConfigDir(), "agent.env");
}

const KEY = /^[A-Z][A-Z0-9_]*$/;

export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!KEY.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]))
      value = value.slice(1, -1);
    values.set(key, value);
  }
  return values;
}

export function readEnvFile(file: string): Map<string, string> | undefined {
  if (!existsSync(file)) return undefined;
  return parseEnvFile(readFileSync(file, "utf8"));
}

/** KEY=VALUE as parseEnvFile reads it back: a value with its own quotes or spaces around it needs another pair. */
function envLine(key: string, value: string): string {
  const plain = `${key}=${value}`;
  return parseEnvFile(plain).get(key) === value ? plain : `${key}="${value}"`;
}

const HEADER = "# Nightporter settings written by `nightporter init`. Keep private (mode 0600).";

/**
 * Set KEYs in FILE, keeping every other line (comments, `export` lines, unknown
 * entries) as written. An existing KEY= or `export KEY=` line is replaced in
 * place, or dropped when its new value is undefined; new keys are appended.
 * Atomic, mode 0600, in a 0700 directory.
 */
export function updateEnvFile(file: string, updates: ReadonlyMap<string, string | undefined>): void {
  for (const [key, value] of updates) {
    if (!KEY.test(key)) throw new Error(`Invalid setting name ${key}.`);
    if (value !== undefined && /[\r\n]/.test(value)) throw new Error(`${key} cannot contain a line break.`);
  }
  const lines = existsSync(file) ? readFileSync(file, "utf8").replace(/\n$/, "").split("\n") : [HEADER];
  const pending = new Map(updates);
  const out = lines.flatMap((line) => {
    const key = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1];
    if (!key || !updates.has(key)) return [line];
    if (!pending.has(key)) return []; // a later duplicate of a replaced key
    pending.delete(key);
    const value = updates.get(key);
    return value === undefined ? [] : [envLine(key, value)];
  });
  for (const [key, value] of pending) if (value !== undefined) out.push(envLine(key, value));
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}`;
  writeFileSync(temp, out.join("\n") + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

/**
 * Apply the settings file to process.env without overriding variables that are
 * already set, so an explicit environment always wins. Returns the file used.
 */
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = envFilePath(env);
  if (!file) return undefined;
  const values = readEnvFile(file);
  if (!values) return undefined;
  for (const [key, value] of values) {
    if (env[key] === undefined) env[key] = value;
  }
  return file;
}
