/**
 * Metadata stamped into a standalone executable by scripts/build-native.ts.
 * Source and Docker runs register nothing and fall back to NIGHTPORTER_VERSION,
 * NIGHTPORTER_COMMIT and package.json (see version.ts).
 */
export interface BuildInfo {
  version: string;
  commit: string;
  /** Bun compile target, for example bun-linux-x64. */
  target: string;
}

let registered: BuildInfo | undefined;

export function registerBuildInfo(info: BuildInfo): void {
  if (registered) throw new Error("Build information is already registered.");
  registered = Object.freeze({ ...info });
}

/** The stamped build, or undefined outside a standalone executable. */
export function buildInfo(): BuildInfo | undefined {
  return registered;
}
