import { Command } from "commander";
import { applyProxy } from "../core/proxy.js";
import { appVersion } from "../core/version.js";
import { addAccessCommands } from "./commands/access.js";
import { addAgentCommands } from "./commands/agents.js";
import { addDataCommands } from "./commands/data.js";
import { addEventCommands } from "./commands/events.js";
import { addRoutineCommands } from "./commands/routines.js";
import { addSecretCommands } from "./commands/secrets.js";
import { addSetupCommands } from "./commands/setup.js";
import { loadEnvFile, settingsProblem } from "./env-file.js";
import { unsupportedSystem } from "./platform.js";
import { tell } from "./terminal.js";

/** The nightporter command tree (commander), one file per group of commands in ./commands. */
export function createProgram(): Command {
  const program = new Command("nightporter")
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
  nightporter init        set up: model, key, password, background service
  nightporter chat        talk to the agent
  nightporter doctor      check that everything works, and how to fix what does not

With no command, \`nightporter\` runs init the first time and serves after that.
Settings come from the environment (see .env.example). Values in the \`nightporter init\` file
(NIGHTPORTER_ENV_FILE, default ~/.nightporter/config/agent.env) fill in variables that are not already set.
Its keys and tokens are kept encrypted in DATA_DIR/secrets.`,
    )
    .hook("preAction", (_program, action) => {
      const unsupported = unsupportedSystem(commandPath(action));
      if (unsupported) throw new Error(unsupported);
      loadEnvFile();
      // The others stay usable, to look at what is wrong and mend it.
      const problem = ["serve", "once"].includes(action.name()) ? settingsProblem() : undefined;
      if (problem) throw new Error(problem);
      applyProxy();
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

/** The names of a command and those it is under, such as ["remote", "status"]. */
function commandPath(action: Command): string[] {
  const names: string[] = [];
  for (let command: Command | null = action; command?.parent; command = command.parent) names.unshift(command.name());
  return names;
}

/**
 * Command line for a bare `nightporter`: serve when initialized; on a terminal,
 * run init first; under a service manager, never prompt.
 */
export async function defaultCommand(): Promise<string[]> {
  const unsupported = unsupportedSystem([]);
  if (unsupported) throw new Error(unsupported);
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
    console.error(`No settings at ${envFilePath() ?? "(NIGHTPORTER_ENV_FILE=none)"}.
Run \`nightporter init\` once, or set APPROVAL_SECRET, WEBHOOK_SECRET, BRAIN and DATA_DIR and run \`nightporter serve\`.`);
    process.exit(1);
  }
  tell("Welcome. A few questions, then your agent is ready.");
  const result = await initCommand();
  tell(`\n${describeInit(result)}`);
  return result.running ? ["service", "status"] : ["serve"];
}
