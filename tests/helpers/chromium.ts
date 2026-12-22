import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

/** The Chromium these tests can use, or undefined to skip. */
export const chromiumPath = [
  process.env["CHROMIUM_PATH"],
  process.env["BROWSER_EXECUTABLE"],
  chromium.executablePath(),
  "/opt/pw-browsers/chromium",
].find((file) => file !== undefined && existsSync(file));
