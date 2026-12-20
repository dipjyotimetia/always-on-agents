import { readFileSync } from "node:fs";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";

let cached: string | undefined;

/**
 * The running build: AOA_VERSION when the release image stamped one, else the
 * version in package.json (one directory above src/ and dist/).
 */
export function appVersion(): string {
  if (cached !== undefined) return cached;
  const { AOA_VERSION } = process.env;
  const stamped = AOA_VERSION?.trim();
  if (stamped && stamped !== "dev") {
    cached = stamped;
    return cached;
  }
  let version = "unknown";
  try {
    const text = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    version = stringField(recordOrEmpty(tryParseJson(text)), "version") ?? "unknown";
  } catch {
    // Not fatal: the version is informational.
  }
  cached = stamped === "dev" ? `${version}-dev` : version;
  return cached;
}
