import { type Command, Option } from "commander";
import { RESOLVED_BRAINS } from "../../core/config.js";
import { buildReport } from "../../core/version.js";
import { chatgpt, integer, local, openrouter, runtime, service, settings } from "./shared.js";

/** Setting up, running and updating this installation. */
export function addSetupCommands(program: Command): void {
  program.commandsGroup("Setup and service:");
  program.helpCommand("help [command]", "show help for a command");

  program
    .command("init")
    .alias("setup")
    .description("set up this user's agent; run it again to complete or change the setup")
    .addOption(new Option("--provider <name>", "model provider").choices(RESOLVED_BRAINS))
    .option("--port <n>", "HTTP port (1-65535)")
    .option("--non-interactive", "never prompt (also -y, --yes)")
    .addOption(new Option("-y, --yes").hideHelp())
    .option("--no-password", "skip creating the operator password")
    .option("--json", "print the result as JSON")
    .action(
      async (options: {
        provider?: string;
        port?: string;
        nonInteractive?: boolean;
        yes?: boolean;
        password: boolean;
        json?: boolean;
      }) => {
        const { describeInit, initCommand } = await import("../init.js");
        const result = await initCommand({
          ...(options.provider ? { provider: options.provider } : {}),
          ...(options.port ? { port: options.port } : {}),
          interactive: !(options.nonInteractive || options.yes),
          password: options.password,
        });
        console.log(options.json ? JSON.stringify(result, null, 2) : describeInit(result));
      },
    );

  program
    .command("version")
    .description("version, source revision and packaging as JSON")
    .action(() => console.log(JSON.stringify(buildReport(), null, 2)));

  program
    .command("serve")
    .description("start HTTP, worker, scheduler, dispatcher, chat adapters and connectors")
    .action(async () => {
      const { serve } = await runtime();
      await (await import("../../ops/service-process.js")).guardProcess(serve);
    });

  program
    .command("once")
    .description("fire due timers, process one worker batch, drain the outbox")
    .action(async () => (await runtime()).once());

  program
    .command("doctor")
    .description("check that everything works, and say how to fix what does not (exit 1 on a problem)")
    .option("--probe", "also ask the model provider and each telemetry destination")
    .option("--json", "print the checks and the full report as JSON")
    .action(async (options: { probe?: boolean; json?: boolean }) => (await runtime()).doctor(options));

  const unit = program
    .command("service")
    .description("run the agent in the background (systemd on Linux, launchd on macOS)");
  unit
    .command("install")
    .description("start now and with this computer; run again to refresh or change it")
    .option("--auto-update", "install new releases every night, with a backup first and automatic undo")
    .option("--no-auto-update", "turn nightly updates off")
    .action(async (options: { autoUpdate?: boolean }) => (await service()).serviceInstallCommand(options));
  unit
    .command("uninstall")
    .description("stop and remove the service; settings and data stay")
    .action(async () => (await service()).serviceUninstallCommand());
  for (const action of ["start", "stop", "restart"] as const) {
    unit
      .command(action)
      .description(`${action} the service`)
      .action(async () => (await service()).serviceControlCommand(action));
  }
  unit
    .command("status")
    .description("whether it runs (exit 3 when it does not)")
    .action(async () => (await service()).serviceStatusCommand());
  unit
    .command("logs")
    .description("recent log lines")
    .option("-f, --follow", "keep printing new lines")
    .option("-n, --lines <n>", "how many lines", integer("lines", 1), 100)
    .action(async (options: { follow?: boolean; lines: number }) => (await service()).serviceLogsCommand(options));

  program
    .command("update")
    .description("install the newest release: backup first, automatic undo when it does not start")
    .option("--check", "only say whether there is a newer release")
    .addOption(new Option("--rollback", "go back to the version before the last update").conflicts("check"))
    .addOption(new Option("--scheduled").hideHelp())
    .addOption(new Option("--updated-from <version>").hideHelp())
    .action(async (options: { check?: boolean; rollback?: boolean; scheduled?: boolean; updatedFrom?: string }) =>
      (await import("../update.js")).updateCommand(options),
    );

  const config = program.command("config").description("read and change the settings file");
  config
    .command("list")
    .description("settings in the file; secrets are hidden")
    .option("--all", "include every setting that can be set")
    .action(async (options: { all?: boolean }) => (await settings()).configListCommand(options));
  config
    .command("get")
    .argument("<name>")
    .description("the value in effect; secrets are hidden")
    .option("--reveal", "print a secret, such as WEBHOOK_SECRET for a sender")
    .action(async (name: string, options: { reveal?: boolean }) => (await settings()).configGetCommand(name, options));
  config
    .command("set")
    .description("check and save settings; asks for the value when only a name is given")
    .argument("<name[=value]...>")
    .option("--stdin", "read the values from stdin, one line for each setting without one")
    .action(async (items: string[], options: { stdin?: boolean }) =>
      (await settings()).configSetCommand(items, options),
    );
  config
    .command("unset")
    .argument("<name...>")
    .description("remove settings, back to the default")
    .action(async (names: string[]) => (await settings()).configUnsetCommand(names));
  config
    .command("seal")
    .description("encrypt secrets that were written into the settings file by hand")
    .action(async () => (await settings()).configSealCommand());
  config
    .command("path")
    .description("where the settings file is")
    .action(async () => (await settings()).configPathCommand());

  const plan = program.command("chatgpt").description("use your ChatGPT plan for OpenAI models instead of an API key");
  plan
    .command("login")
    .description("sign in with ChatGPT in a browser, here or on another machine")
    .option("--new-account", "sign in as another ChatGPT account, and forget the current one")
    .option("--port <n>", "port on 127.0.0.1 that the browser returns to", integer("port", 1), 1455)
    .action(async (options: { newAccount?: boolean; port: number }) => (await chatgpt()).chatGptLoginCommand(options));
  plan
    .command("status")
    .description("the account, and the models its plan offers")
    .action(async () => (await chatgpt()).chatGptStatusCommand());
  plan
    .command("logout")
    .description("end the sign-in")
    .action(async () => (await chatgpt()).chatGptLogoutCommand());

  const router = program.command("openrouter").description("sign in to OpenRouter, for models of many providers");
  router
    .command("login")
    .description("sign in in a browser, on any device, instead of setting OPENROUTER_API_KEY")
    .action(async () => (await openrouter()).openRouterLoginCommand());
  router
    .command("status")
    .description("whether the sign-in or key works, and whether the agent uses it")
    .action(async () => (await openrouter()).openRouterStatusCommand());
  router
    .command("models")
    .description("the models that can call tools")
    .action(async () => (await openrouter()).openRouterModelsCommand());
  router
    .command("logout")
    .description("forget the sign-in")
    .action(async () => (await openrouter()).openRouterLogoutCommand());

  program
    .command("stop")
    .description("create the STOP kill switch")
    .action(async () => (await local()).setStopCommand(true));

  program
    .command("resume")
    .description("remove the STOP kill switch")
    .action(async () => (await local()).setStopCommand(false));

  program
    .command("system")
    .description("host CPU, memory, disk, this process and remote-access posture (local)")
    .action(async () => (await runtime()).system());

  program
    .command("metrics")
    .description("backlog, STOP and budget metrics")
    .action(async () => (await local()).metricsCommand());
}
