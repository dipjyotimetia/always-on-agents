import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** PATH: it names a file or folder, or a list of them. */
export type Setting = { secret: boolean; path?: "one" | "list" };

/**
 * Every variable the runtime has asked for, and whether it holds a secret.
 * `nightporter config` and the settings-file check use it, so a new setting needs
 * no second list. Only the names below are read outside loadConfig.
 */
const SETTINGS = new Map<string, Setting>([
  ["TZ", { secret: false }],
  ["PLAYWRIGHT_BROWSERS_PATH", { secret: false }],
  ["OP_SERVICE_ACCOUNT_TOKEN", { secret: true }],
  ["OP_SERVICE_ACCOUNT_TOKEN_FILE", { secret: false, path: "one" }],
  ["BACKUP_PASSPHRASE", { secret: true }],
  ["BACKUP_PASSPHRASE_FILE", { secret: false, path: "one" }],
  // Read as they are, but `config set` still saves them in full.
  ["BROWSER_EXECUTABLE", { secret: false, path: "one" }],
  ["EXECUTOR_SOCKET", { secret: false, path: "one" }],
  ["SOCKET_PATH", { secret: false, path: "one" }],
  ["TAILSCALE_SERVE_SOCKET", { secret: false, path: "one" }],
  ["TAILSCALE_SOCKET", { secret: false, path: "one" }],
  ["TELEMETRY_REDACT_PATTERNS_FILE", { secret: false, path: "one" }],
  ["NIGHTPORTER_SERVER", { secret: false }],
  ["NIGHTPORTER_CREDENTIAL_STORE", { secret: false }],
]);

/** Known settings by name. Complete once loadConfig() has run without overrides. */
export function knownSettings(): ReadonlyMap<string, Setting> {
  return SETTINGS;
}

/** The raw variable, recorded as a known setting. Blank counts as not set. */
export function envString(name: string): string | undefined {
  if (!SETTINGS.has(name)) SETTINGS.set(name, { secret: false });
  return process.env[name]?.trim() ? process.env[name] : undefined;
}

/** An absolute path. Only a shell expands ~, so a settings file would create a folder with that name. */
function fullPath(name: string, raw: string): string {
  if (/^~(\/|$)/.test(raw))
    throw new Error(
      `${name}: ~ is not expanded in settings; write the full path, such as ${path.join(homedir(), raw.slice(1))}`,
    );
  return path.resolve(raw);
}

/** RAW as it reads from any folder: the agent does not run in the one where the setting was typed. */
export function fromAnyFolder(raw: string, { path: kind }: Setting): string {
  if (kind === undefined) return raw;
  const full = (item: string) => (/^\s*(?:$|[/~])/.test(item) ? item : path.resolve(item.trim()));
  return kind === "one"
    ? full(raw)
    : raw
        .split(/([,:])/)
        .map((item) => (/^[,:]$/.test(item) ? item : full(item)))
        .join("");
}

export function envPath(name: string): string | undefined {
  SETTINGS.set(name, { secret: false, path: "one" });
  const raw = envString(name);
  return raw === undefined ? undefined : fullPath(name, raw);
}

export function envPaths(name: string): string[] {
  SETTINGS.set(name, { secret: false, path: "list" });
  return envList(name).map((item) => fullPath(name, item));
}

/** A whole number of MIN or more. A typo such as 2oo stops startup instead of becoming 2. */
export function envInt(name: string, fallback: number, min = 0, hint = ""): number {
  const raw = envString(name)?.trim();
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error(`${name} must be a whole number, got "${raw}"`);
  if (n < min) throw new Error(`${name} must be ${min} or more, got ${raw}${hint}`);
  return n;
}

/** For caps that some take 0 to lift: here it would leave every message waiting. */
export const NO_ZERO = "; there is no value for unlimited. To pause the agent, use nightporter stop";
export const IN_MS = "; it is in milliseconds, so 60000 is a minute";

/**
 * A secret from NAME, or from the file named by NAME_FILE (Docker and Compose
 * secrets mount files under /run/secrets). The file wins when both are set.
 */
export function envSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  SETTINGS.set(name, { secret: true });
  if (!SETTINGS.has(`${name}_FILE`)) SETTINGS.set(`${name}_FILE`, { secret: false, path: "one" });
  const file = env[`${name}_FILE`];
  if (!file?.trim()) return env[name]?.trim() ? env[name] : undefined;
  let value: string;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch (error) {
    throw new Error(`${name}_FILE: cannot read ${file} (${error instanceof Error ? error.message : String(error)})`, {
      cause: error,
    });
  }
  // Going on without it would mean the demo model, or a new operator secret at each start.
  if (!value) throw new Error(`${name}_FILE: ${file} is empty; put the value in it, or remove the setting`);
  return value;
}

/** True when the value is one of the given string literals. */
export function isOneOf<const T extends string>(values: readonly T[], value: string): value is T {
  return values.some((item) => item === value);
}

/** Parse an environment variable as one of a fixed set of lower-case values. */
export function envEnum<const T extends string>(name: string, values: readonly T[], fallback: T): T {
  const raw = envString(name)?.trim();
  if (!raw) return fallback;
  const value = raw.toLowerCase();
  if (isOneOf(values, value)) return value;
  throw new Error(`Unknown ${name} value: ${raw}. Use one of ${values.join(", ")}.`);
}

export function envList(name: string, fallback: string[] = [], separator: RegExp = /[,:]/): string[] {
  const raw = envString(name);
  if (raw === undefined) return fallback;
  return raw
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** A list whose entries must have a form that can match; a wrong one would be ignored without a word. */
export function envMatching(name: string, form: RegExp, expected: string, separator?: RegExp): string[] {
  const items = envList(name, [], separator);
  const wrong = items.find((item) => !form.test(item));
  if (wrong !== undefined) throw new Error(`${name}: "${wrong}" can never match; use ${expected}`);
  return items;
}

/** An amount of money above 0. */
export function envBudget(name: string, fallback: number): number {
  const raw = envString(name)?.trim();
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a number above 0, got "${raw}"${NO_ZERO}`);
  return n;
}

export const TRUE_WORDS: readonly string[] = ["1", "true", "yes", "on"];
const FALSE_WORDS: readonly string[] = ["0", "false", "no", "off"];

/** true/false, yes/no, on/off or 1/0. Anything else stops startup, so a typo cannot switch a guard off. */
export function envBool(name: string, fallback: boolean): boolean {
  const raw = envString(name)?.trim().toLowerCase();
  if (raw === undefined) return fallback;
  if (TRUE_WORDS.includes(raw)) return true;
  if (FALSE_WORDS.includes(raw)) return false;
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

/** Parse key=value,key=value as the OTel spec does for headers and resource attributes. */
export function parseKeyValueList(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const item of raw.split(",")) {
    const at = item.indexOf("=");
    if (at <= 0) continue;
    const key = decodeOrRaw(item.slice(0, at).trim());
    const value = decodeOrRaw(item.slice(at + 1).trim());
    if (key) out[key] = value;
  }
  return out;
}

function decodeOrRaw(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parse "9-18" or "22-6" into an hour range. Start is 0-23, end is 1-24 and differs from start. */
export function parseHourRange(raw: string): { start: number; end: number } {
  const match = raw.trim().match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  const [, rawStart, rawEnd] = match ?? [];
  if (rawStart === undefined || rawEnd === undefined) throw new Error(`OUTREACH_HOURS must look like 9-18, got ${raw}`);
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (start > 23 || end > 24 || end < 1 || start === end) {
    throw new Error(`OUTREACH_HOURS must be start 0-23 and end 1-24 with start different from end, got ${raw}`);
  }
  return { start, end };
}
