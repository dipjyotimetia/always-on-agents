#!/usr/bin/env bun
import { CommanderError } from "commander";
import { createProgram, defaultCommand } from "./cli/program.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = argv.length ? argv : await defaultCommand();
  await createProgram().parseAsync(args, { from: "user" });
}

main().catch(async (err: unknown) => {
  // commander reports its own usage errors before exiting; everything else is ours.
  if (err instanceof CommanderError) process.exitCode = err.exitCode;
  else if ((process.argv[2] === "serve" || process.argv.includes("--scheduled")) && !process.stderr.isTTY) {
    // Read in a log, possibly much later: with a time, like the lines before it.
    const { log } = await import("./ops/log.js");
    log.error("process.failed", { error: err instanceof Error ? err.message : "unknown" });
    process.exitCode = 1;
  } else {
    console.error(err instanceof Error ? `error: ${err.message}` : "Command failed.");
    process.exitCode = 1;
  }
});
