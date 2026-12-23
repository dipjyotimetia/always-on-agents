import { Command } from "commander";
import { appVersion } from "../core/version.js";
import { addAccessCommands } from "./commands/access.js";
import { addAgentCommands } from "./commands/agents.js";
import { addDataCommands } from "./commands/data.js";
import { addEventCommands } from "./commands/events.js";
import { addRoutineCommands } from "./commands/routines.js";
import { addSecretCommands } from "./commands/secrets.js";
import { addSetupCommands } from "./commands/setup.js";
import { loadEnvFile } from "./env-file.js";

/** The always-on command tree (commander), one file per group of commands in ./commands. */
export function createProgram(): Command {
  const program = new Command("always-on")
    .description("Always-on personal agent runtime: durable inbox, timers, memory, approvals and outbox.")
    .version(appVersion(), "-v, --version", "print the version")
    .helpOption("-h, --help", "show help")
    // Options after a subcommand belong to that subcommand (backup and backup verify share names).
    .enablePositionalOptions()
    .showHelpAfterError("(run with --help for usage)")
    .addHelpText(
      "after",
      `
Start here:
  always-on init        set up: model, key, password, background service
  always-on chat        talk to the agent
  always-on doctor      check that everything works, and how to fix what does not

With no command, \`always-on\` runs init the first time and serves after that.
Settings come from the environment (see .env.example). Values in the \`always-on init\` file
(AOA_ENV_FILE, default ~/.config/always-on/agent.env) fill in variables that are not already set.`,
    )
    .hook("preAction", () => {
      loadEnvFile();
    });

  addSetupCommands(program);
  addAccessCommands(program);
  addEventCommands(program);
  addRoutineCommands(program);
  addAgentCommands(program);
  addSecretCommands(program);
  addDataCommands(program);
  return program;
}

/**
 * Command line for a bare `always-on`: serve when initialized; on a terminal,
 * run init first; under a service manager, never prompt.
 */
export async function defaultCommand(): Promise<string[]> {
  const { describeInit, initCommand, isInitialized } = await import("./init.js");
  const { interactiveTerminal } = await import("./terminal.js");
  // Initialized, or configured by the service manager's environment.
  if (isInitialized() || process.env["APPROVAL_SECRET"] || process.env["APPROVAL_SECRET_FILE"]) {
    // Someone typing the bare command while the service runs wants to know how it is doing, not a second server.
    const { serviceActive } = await import("./service-state.js");
    return interactiveTerminal() && serviceActive() ? ["doctor"] : ["serve"];
  }
  if (!interactiveTerminal()) {
    const { envFilePath } = await import("./env-file.js");
    console.error(`No settings at ${envFilePath() ?? "(AOA_ENV_FILE=none)"}.
Run \`always-on init\` once, or set APPROVAL_SECRET, WEBHOOK_SECRET, BRAIN and DATA_DIR and run \`always-on serve\`.`);
    process.exit(1);
  }
  console.error("Welcome. A few questions, then your agent is ready.");
  const result = await initCommand();
  console.error(`\n${describeInit(result)}`);
  return result.running ? ["service", "status"] : ["serve"];
}
