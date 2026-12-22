import { fileURLToPath } from "node:url";
import { buildInfo } from "./build-info.js";

/** The command that starts this same build again: the executable, or Bun with the CLI file. */
export function selfCommand(): string[] {
  if (buildInfo()) return [process.execPath];
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return [process.execPath, fileURLToPath(new URL(`../cli.${extension}`, import.meta.url))];
}
