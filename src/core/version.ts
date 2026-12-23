import { readFileSync } from "node:fs";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { buildInfo } from "./build-info.js";

let cached: string | undefined;

/**
 * The running build: the version stamped into a standalone executable, else
 * NIGHTPORTER_VERSION when the release image stamped one, else the version in
 * package.json (one directory above src/ and dist/).
 */
export function appVersion(): string {
  if (cached !== undefined) return cached;
  const built = buildInfo();
  if (built) {
    cached = built.version;
    return cached;
  }
  const { NIGHTPORTER_VERSION } = process.env;
  const stamped = NIGHTPORTER_VERSION?.trim();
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

/** Source revision: stamped into an executable, or NIGHTPORTER_COMMIT from the image. */
function appCommit(): string | undefined {
  return buildInfo()?.commit ?? (process.env["NIGHTPORTER_COMMIT"]?.trim() || undefined);
}

/** How this process was packaged. */
export function packaging(): "executable" | "container" | "source" {
  if (buildInfo()) return "executable";
  if (process.env["NIGHTPORTER_VERSION"] !== undefined) return "container";
  return "source";
}

/** Version, revision and packaging, for `nightporter version` and `doctor`. */
export function buildReport() {
  const built = buildInfo();
  return {
    version: appVersion(),
    commit: appCommit() ?? null,
    packaging: packaging(),
    ...(built ? { target: built.target } : {}),
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
  };
}
