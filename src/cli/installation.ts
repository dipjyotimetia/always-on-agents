import { accessSync, constants, existsSync } from "node:fs";
import type { Config } from "../core/config.js";
import { buildReport } from "../core/version.js";
import { loadUi } from "../http/ui/static.js";
import { errorMessage } from "../util/errors.js";

interface BrowserCheck {
  enabled: boolean;
  ok: boolean;
  executable?: string;
  source?: "BROWSER_EXECUTABLE" | "playwright";
  problem?: string;
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether the browser tools can launch Chromium, without launching it. */
async function checkBrowser(config: Pick<Config, "browser" | "browserExecutable">): Promise<BrowserCheck> {
  if (!config.browser) return { enabled: false, ok: true };
  if (config.browserExecutable) {
    const ok = executable(config.browserExecutable);
    return {
      enabled: true,
      ok,
      executable: config.browserExecutable,
      source: "BROWSER_EXECUTABLE",
      ...(ok ? {} : { problem: "BROWSER_EXECUTABLE is not an executable file" }),
    };
  }
  try {
    const { chromium } = await import("playwright-core");
    const file = chromium.executablePath();
    if (file && existsSync(file)) return { enabled: true, ok: true, executable: file, source: "playwright" };
    return {
      enabled: true,
      ok: false,
      ...(file ? { executable: file } : {}),
      source: "playwright",
      problem:
        "Chromium is not installed. Set BROWSER_EXECUTABLE to a Chromium or Chrome binary, run `bunx playwright-core install chromium`, or set BROWSER=false.",
    };
  } catch (error) {
    return { enabled: true, ok: false, problem: `playwright-core unavailable: ${errorMessage(error)}` };
  }
}

function uiSummary(config: Config) {
  const ui = loadUi(config);
  return { source: ui.kind, assets: ui.bundle?.assets.size ?? 0 };
}

/**
 * Packaging and host prerequisites for doctor: how this build was shipped, where
 * the dashboard comes from, and the optional programs the runtime looks for.
 */
export async function installationDoctor(config: Config) {
  const git = Bun.which("git");
  return {
    ...buildReport(),
    ui: config.enableUi ? uiSummary(config) : "disabled",
    browser: await checkBrowser(config),
    git: git
      ? { ok: true, path: git }
      : { ok: false, problem: "git not found: checkpoints and rollback are unavailable" },
    ripgrep: Bun.which("rg") ?? null,
    bubblewrap: Bun.which("bwrap") ?? null,
    docker: Bun.which("docker") ?? null,
  };
}
