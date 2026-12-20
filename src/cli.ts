#!/usr/bin/env bun
import { CommanderError } from "commander";
import { createProgram, defaultCommand } from "./cli/program.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = argv.length ? argv : await defaultCommand();
  await createProgram().parseAsync(args, { from: "user" });
}

main().catch((err: unknown) => {
  // commander reports its own usage errors before exiting; everything else is ours.
  if (err instanceof CommanderError) process.exitCode = err.exitCode;
  else {
    console.error(err instanceof Error ? `error: ${err.message}` : "Command failed.");
    process.exitCode = 1;
  }
});
