import type { OutputOptions } from "./output.js";
import type { RoutineSaveOptions, WebhookAddOptions } from "./store.js";
import { Argument, Command, InvalidArgumentError, Option } from "commander";
import { RESOLVED_BRAINS } from "../core/config.js";
import { appVersion, buildReport } from "../core/version.js";
import { WEBHOOK_TYPES } from "../http/ui/types.js";
import { loadEnvFile } from "./env-file.js";

/**
 * The always-on command tree (commander). Each action loads its implementation
 * lazily: store.ts for commands on DATA_DIR, runtime.ts only for those that need
 * providers or services, so the rest start fast and `backup`, `restore` and `db`
 * never open the database for writing first.
 */

const runtime = () => import("./runtime.js");
const store = () => import("./store.js");
const local = () => import("../operator/local.js");
const data = () => import("./data.js");
const operator = () => import("../operator/cli.js");
const service = () => import("./service.js");
const settings = () => import("./settings.js");
const chatgpt = () => import("./chatgpt.js");
const openrouter = () => import("./openrouter.js");

function integer(label: string, min = 0) {
  return (value: string): number => {
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min) {
      throw new InvalidArgumentError(`${label} must be a whole number${min > 0 ? ` of at least ${min}` : ""}.`);
    }
    return n;
  };
}

const words = (parts: string[] | undefined) => (parts ?? []).join(" ");

function serverOption(command: Command): Command {
  return command.option("--server <origin>", "control API origin (default $AOA_SERVER, else http://localhost:8787)");
}

/** For commands that print a table on a terminal. */
function jsonOption(command: Command): Command {
  return command.option("--json", "print JSON on a terminal too (piped output always is)");
}

function passphraseOption(command: Command): Command {
  return command.option(
    "--passphrase-file <file>",
    "file holding the backup passphrase (default BACKUP_PASSPHRASE_FILE)",
  );
}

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

  // --- Setup and service ------------------------------------------------------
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
        const { describeInit, initCommand } = await import("./init.js");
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
      await (await import("../util/service-process.js")).guardProcess(serve);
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

  const unit = program.command("service").description("run the agent in the background (systemd user service)");
  unit
    .command("install")
    .description("start now and at every boot; run again to refresh or change it")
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
    .option("--rollback", "go back to the version before the last update")
    .addOption(new Option("--scheduled").hideHelp())
    .action(async (options: { check?: boolean; rollback?: boolean; scheduled?: boolean }) =>
      (await import("./update.js")).updateCommand(options),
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
    .action(async (name: string) => (await settings()).configGetCommand(name));
  config
    .command("set")
    .description("check and save settings; asks for the value when only a name is given")
    .argument("<name[=value]...>")
    .option("--stdin", "read one value from stdin")
    .action(async (items: string[], options: { stdin?: boolean }) =>
      (await settings()).configSetCommand(items, options),
    );
  config
    .command("unset")
    .argument("<name...>")
    .description("remove settings, back to the default")
    .action(async (names: string[]) => (await settings()).configUnsetCommand(names));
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

  // --- Operator access ----------------------------------------------------------
  program.commandsGroup("Operator access:");

  const auth = program.command("auth").description("operator password for the dashboard and remote CLI (local)");
  const authActions = [
    ["setup", "create the operator password"],
    ["status", "whether a password is configured"],
    ["change-password", "change the password (asks for the current one)"],
    ["reset-password", "replace the password without the current one"],
    ["revoke-all", "sign out every session"],
  ] as const;
  for (const [action, description] of authActions) {
    const command = auth.command(action).description(description);
    if (action !== "status" && action !== "revoke-all") {
      command.option("--password-stdin", "read the password(s) from stdin, one per line");
    }
    command.action(async (options: { passwordStdin?: boolean }) => (await operator()).authCommand(action, options));
  }

  serverOption(program.command("login").description("sign in to a running server and store the session"))
    .option("--password-stdin", "read the password from stdin")
    .action(async (options: { server?: string; passwordStdin?: boolean }) => (await operator()).loginCommand(options));
  serverOption(program.command("whoami").description("show the signed-in operator")).action(
    async (options: { server?: string }) => (await operator()).whoamiCommand(options),
  );
  serverOption(program.command("logout").description("end the stored session")).action(
    async (options: { server?: string }) => (await operator()).logoutCommand(options),
  );

  const remote = program.command("remote").description("operate a running server through its control API");
  serverOption(remote.command("status").description("dashboard summary")).action(async (options: { server?: string }) =>
    (await operator()).remoteCommand({ kind: "status" }, options),
  );
  serverOption(remote.command("system").description("host, process, storage and remote-access posture")).action(
    async (options: { server?: string }) => (await operator()).remoteCommand({ kind: "system" }, options),
  );
  const remoteApproval = remote.command("approval").description("pending approvals on the server");
  jsonOption(serverOption(remoteApproval.command("list").description("pending approvals"))).action(
    async (options: OutputOptions & { server?: string }) =>
      (await operator()).remoteCommand({ kind: "approvals" }, options),
  );
  for (const [action, decision] of [
    ["approve", "approved"],
    ["deny", "denied"],
  ] as const) {
    serverOption(
      remoteApproval.command(action).argument("<id>", "approval id").description(`${action} a pending call`),
    ).action(async (id: string, options: { server?: string }) =>
      (await operator()).remoteCommand({ kind: "decide", id, decision }, options),
    );
  }

  // --- Events, approvals and delivery -------------------------------------------
  program.commandsGroup("Events and approvals:");

  program
    .command("chat")
    .description("talk to the running agent; with a message, send it, print the answer and exit")
    .argument("[message...]")
    .option("--session <name>", "conversation to continue", "cli")
    .action(async (message: string[], options: { session: string }) =>
      (await import("./chat.js")).chatCommand(words(message), options),
    );

  program
    .command("ingest")
    .description("insert an inbox event: {source, sourceId|id, sessionKey, payload}")
    .argument("[json]", "event as a JSON object", "{}")
    .action(async (json: string) => (await store()).ingest(json));

  const approval = program.command("approval").description("pending tool calls (local)");
  jsonOption(approval.command("list"))
    .description("pending approvals")
    .action(async (options: OutputOptions) => (await local()).approvalListCommand(options));
  approval
    .command("show")
    .argument("<id>")
    .description("one deferred call with its arguments")
    .action(async (id: string) => (await local()).approvalShowCommand(id));
  approval
    .command("approve")
    .argument("<id>")
    .description("run the call exactly once")
    .action(async (id: string) => (await local()).approvalDecideCommand(id, "approved"));
  approval
    .command("deny")
    .argument("<id>")
    .description("deny the call")
    .action(async (id: string) => (await local()).approvalDecideCommand(id, "denied"));

  program
    .command("untaint")
    .description("clear a session's untrusted-content mark")
    .argument("<session-key>")
    .action(async (sessionKey: string) => (await local()).untaintCommand(sessionKey));

  program
    .command("policy")
    .description("policy decisions")
    .command("check")
    .description("allow/ask/deny for a tool call, tainted and untainted")
    .argument("<tool>")
    .argument("[json-args]", "tool arguments as a JSON object")
    .action(async (tool: string, json: string | undefined) => (await store()).policyCheck(tool, json));

  const rule = program.command("rule").description("permission rules on top of policy.json; they apply at once");
  jsonOption(rule.command("list"))
    .description("rules, newest first")
    .action(async (options: OutputOptions) => (await store()).ruleList(options));
  for (const [action, decision, about] of [
    [
      "allow",
      "allow",
      "always allow a call the agent would ask about (never in a conversation that read untrusted content)",
    ],
    ["ask", "ask", "ask first, even for a call the policy allows"],
    ["deny", "deny", "never allow a call"],
  ] as const) {
    rule
      .command(action)
      .argument("<tool>", "tool name; ask and deny take patterns such as mcp__github__*")
      .description(about)
      .option("--command <text>", decision === "allow" ? "the exact command" : "text the command contains")
      .option("--cwd <folder>", "allow: the folder it runs in (default: the workspace)")
      .option("--path <glob>", "file tools: files this applies to, such as **/invoices/**")
      .option("--host <glob>", "web tools: hosts this applies to, such as *.example.com")
      .option("--days <n>", "days until the rule ends (allow: 90 unless set)", integer("days", 1))
      .option("--note <text>", "why, shown with the rule")
      .action(
        async (
          tool: string,
          options: { command?: string; cwd?: string; path?: string; host?: string; note?: string; days?: number },
        ) => (await store()).ruleAdd(decision, tool, options),
      );
  }
  rule
    .command("remove")
    .argument("<id>", "rule id", integer("id", 1))
    .description("remove a rule")
    .action(async (id: number) => (await store()).ruleRemove(id));

  const audit = program.command("audit").description("every operator decision and control change");
  jsonOption(audit.command("list"))
    .argument("[limit]", "entries to show", integer("limit", 1), 50)
    .description("newest entries")
    .action(async (limit: number, options: OutputOptions) => (await store()).auditList(limit, options));
  jsonOption(audit.command("calls"))
    .argument("[limit]", "entries to show", integer("limit", 1), 50)
    .description("the agent's tool calls, newest first")
    .option("--flagged", "only calls that look suspicious")
    .option("--session <key>", "only this conversation's")
    .action(async (limit: number, options: OutputOptions & { flagged?: boolean; session?: string }) =>
      (await store()).auditCalls(limit, options),
    );
  audit
    .command("verify")
    .description("check that no entry was changed or removed")
    .option("--head <hash>", "a head hash you noted earlier, to detect a rewrite of the whole log")
    .action(async (options: { head?: string }) => (await store()).auditVerify(options));

  const outbox = program.command("outbox").description("outgoing deliveries (local)");
  jsonOption(outbox.command("list"))
    .description("recent deliveries")
    .action(async (options: OutputOptions) => (await local()).outboxListCommand(false, options));
  jsonOption(outbox.command("uncertain"))
    .description("failed deliveries whose outcome is unknown")
    .action(async (options: OutputOptions) => (await local()).outboxListCommand(true, options));
  outbox
    .command("retry")
    .argument("<id>", "outbox id", integer("id", 1))
    .description("queue a delivery again")
    .action(async (id: number) => (await local()).outboxResolveCommand(id, "retry"));
  outbox
    .command("reconcile")
    .description("record whether an uncertain delivery arrived")
    .argument("<id>", "outbox id", integer("id", 1))
    .addArgument(new Argument("<outcome>").choices(["sent", "missing"]))
    .action(async (id: number, outcome: "sent" | "missing") => (await local()).outboxResolveCommand(id, outcome));

  program
    .command("offers")
    .description("recent offers and whether an offer is allowed now")
    .action(async () => (await store()).offers())
    .command("reopen")
    .description("allow offers about a declined topic again")
    .argument("<topic>")
    .action(async (topic: string) => (await store()).offersReopen(topic));

  program
    .command("silences")
    .description("recent silence outcomes for eval labeling")
    .action(async () => (await store()).silences());

  // --- Timers, routines and goals -----------------------------------------------
  program.commandsGroup("Timers, routines and goals:");

  program
    .command("followup")
    .description("create a one-shot follow-up timer")
    .argument("[secs]", "seconds from now", integer("secs"), 60)
    .argument("[note...]", "note for the follow-up")
    .action(async (secs: number, note: string[]) => (await store()).followup(secs, words(note) || "cli follow-up"));

  program
    .command("schedule")
    .description("create a recurring timer")
    .argument("[secs]", "interval in seconds", integer("secs", 1), 3600)
    .action(async (secs: number) => (await store()).schedule(secs));

  const routine = program.command("routine").description("named recurring instructions");
  routine
    .command("save")
    .description("create or update a routine (the instruction is optional with --skill)")
    .argument("<name>")
    .argument("[schedule]", "seconds, cron:EXPR or @daily; leave out with --on")
    .argument("[instruction...]")
    .option(
      "--on <source>",
      "start on each event from this source (email, plugin, or your webhook's) instead of a schedule",
    )
    .option(
      "--where <condition>",
      "with --on: only events where field=value (exact) or field~value (contains); repeat for more",
      (value: string, earlier: string[] | undefined) => [...(earlier ?? []), value],
    )
    .option("--max-per-hour <n>", "with --on: runs per hour; more events wait (default 6)", integer("max-per-hour", 1))
    .option("--agent <name>", "custom agent that runs it")
    .option("--skill <skill>", "approved skill whose instructions go in the prompt")
    .action(async (name: string, when: string | undefined, instruction: string[], options: RoutineSaveOptions) =>
      (await store()).routineSave(name, when === undefined ? [] : [when, ...instruction], options),
    );
  jsonOption(routine.command("list"))
    .description("list routines")
    .action(async (options: OutputOptions) => (await store()).routineList(options));
  routine
    .command("pause")
    .argument("<name>")
    .description("pause a routine")
    .action(async (name: string) => (await store()).routinePause(name, true));
  routine
    .command("resume")
    .argument("<name>")
    .description("resume a routine")
    .action(async (name: string) => (await store()).routinePause(name, false));
  routine
    .command("delete")
    .argument("<name>")
    .description("delete a routine")
    .action(async (name: string) => (await store()).routineDelete(name));
  routine
    .command("test")
    .argument("<name>")
    .description("queue a run now")
    .action(async (name: string) => (await store()).routineTest(name));
  jsonOption(routine.command("history"))
    .argument("<name>")
    .description("recent runs")
    .action(async (name: string, options: OutputOptions) => (await store()).routineHistory(name, options));

  program
    .command("dream")
    .description("nightly memory curation routine")
    .command("enable")
    .argument("[cron...]", "cron expression (default 30 3 * * *)")
    .description("create or update the dream routine")
    .action(async (cron: string[]) => (await store()).dreamEnable(words(cron)));

  const heartbeat = program.command("heartbeat").description("routine that advances active goals");
  heartbeat
    .command("enable")
    .argument("[cron...]", "cron expression (default hourly)")
    .description("enable the heartbeat")
    .action(async (cron: string[]) => (await store()).heartbeatEnable(words(cron)));
  heartbeat
    .command("disable")
    .description("pause the heartbeat")
    .action(async () => (await store()).heartbeatDisable());

  const goal = program.command("goal").description("goals in memory");
  goal
    .command("list")
    .description("goals, one line each")
    .action(async () => (await store()).goalList());
  goal
    .command("show")
    .argument("<slug>")
    .description("print a goal file")
    .action(async (slug: string) => (await store()).goalShow(slug));
  for (const action of ["pause", "resume", "abandon", "complete"] as const) {
    goal
      .command(action)
      .argument("<slug>")
      .description(`${action} a goal`)
      .action(async (slug: string) => (await store()).goalSet(action, slug));
  }

  // --- Agents, skills and tools -------------------------------------------------
  program.commandsGroup("Agents, skills and tools:");

  jsonOption(program.command("agents"))
    .description("custom agents from DATA_DIR/agents")
    .action(async (options: OutputOptions) => (await store()).agents(options));

  const skill = program.command("skill").description("approved and pending skills");
  jsonOption(skill.command("list"))
    .description("approved skills")
    .action(async (options: OutputOptions) => (await store()).skillList(options));
  jsonOption(skill.command("pending"))
    .description("skills waiting for approval")
    .action(async (options: OutputOptions) => (await store()).skillPending(options));
  skill
    .command("approve")
    .argument("<name>")
    .description("approve a pending skill")
    .action(async (name: string) => (await store()).skillApprove(name));
  skill
    .command("reject")
    .argument("<name>")
    .description("reject a pending skill")
    .action(async (name: string) => (await store()).skillReject(name));
  skill
    .command("schedule")
    .description("run a skill as a routine (cron, or its schedule: frontmatter)")
    .argument("<skill>")
    .argument("[cron...]")
    .action(async (name: string, cron: string[]) => (await store()).skillScheduleRoutine(name, words(cron)));

  const checkpoint = program.command("checkpoint").description("workspace checkpoints");
  jsonOption(checkpoint.command("list"))
    .description("checkpoints")
    .action(async (options: OutputOptions) => (await store()).checkpointList(options));
  checkpoint
    .command("diff")
    .argument("<id>")
    .description("changes since a checkpoint")
    .action(async (id: string) => (await store()).checkpointDiff(id));
  checkpoint
    .command("rollback")
    .argument("<id>")
    .argument("[file]", "only this file")
    .description("restore a checkpoint")
    .action(async (id: string, file: string | undefined) => (await store()).checkpointRollback(id, file));

  // --- Secrets and money --------------------------------------------------------
  program.commandsGroup("Secrets and money:");

  program
    .command("plugin")
    .description("plugins from DATA_DIR/plugins.json")
    .command("list")
    .description("every plugin, whether it is on, and what is wrong with it")
    .action(async () => (await runtime()).pluginList());

  const webhook = program
    .command("webhook")
    .description("services that may send events to the agent (DATA_DIR/webhooks.json)");
  webhook
    .command("add")
    .argument("<name>", "also the source of its events, such as github")
    .description("accept a service's webhooks; prints the address and, where you choose it, the secret")
    .addOption(
      new Option("--type <type>", "how the service signs its requests").choices(WEBHOOK_TYPES).makeOptionMandatory(),
    )
    .option("--events <names>", "only these, separated by commas, such as issues.opened,push")
    .option("--secret <ref>", "use vault:<name>, env:<NAME> or op://... instead of sealing a new one")
    .option("--secret-stdin", "read the secret the service shows you from stdin")
    .option("--header <name>", "for hmac and token: the header the service sends")
    .option("--prefix <text>", "for hmac: text before the signature, such as sha256=")
    .addOption(new Option("--encoding <encoding>", "for hmac").choices(["hex", "base64"]))
    .action(async (name: string, options: WebhookAddOptions) => (await store()).webhookAdd(name, options));
  jsonOption(webhook.command("list"))
    .description("webhooks and their addresses")
    .action(async (options: OutputOptions) => (await store()).webhookList(options));
  webhook
    .command("remove")
    .argument("<name>")
    .description("stop accepting a service's webhooks")
    .action(async (name: string) => (await store()).webhookRemove(name));

  const secrets = program.command("secrets").description("secret catalog (values are never printed)");
  secrets
    .command("list")
    .description("catalog")
    .action(async () => (await runtime()).secretsList());
  secrets
    .command("check")
    .description("fetch every secret once, without printing values")
    .action(async () => (await runtime()).secretsCheck());
  secrets
    .command("audit")
    .argument("[limit]", "entries", integer("limit", 1), 50)
    .description("secret access log")
    .action(async (limit: number) => (await store()).secretsAudit(limit));

  const vault = program.command("vault").description("local sealed values, referenced as vault:<name>");
  vault
    .command("put")
    .description("seal a value read from stdin (never from argv)")
    .argument("<name>")
    .addArgument(new Argument("<kind>").choices(["secret", "note"]))
    .argument("<label...>", "what it is, for you and the agent")
    .action(async (name: string, kind: string, label: string[]) => (await store()).vaultPut(name, kind, words(label)));
  jsonOption(vault.command("list"))
    .description("entries")
    .action(async (options: OutputOptions) => (await store()).vaultList(options));
  vault
    .command("retire")
    .argument("<name>")
    .description("retire an entry")
    .action(async (name: string) => (await store()).vaultRetire(name));
  vault
    .command("reveal")
    .argument("<name>")
    .description("print a value")
    .action(async (name: string) => (await store()).vaultReveal(name));

  const wallet = program.command("wallet").description("spending ledger");
  for (const view of ["balance", "ledger"] as const) {
    wallet
      .command(view)
      .argument("[account]")
      .description(`${view} of an account (default inbox)`)
      .action(async (account: string | undefined) => (await store()).walletShow(account));
  }
  wallet
    .command("fund")
    .description("add funds")
    .argument("<account>")
    .argument("<usd>")
    .argument("<idempotency-key>")
    .argument("[note...]")
    .action(async (account: string, usd: string, key: string, note: string[]) =>
      (await store()).walletFund(account, usd, key, words(note)),
    );
  wallet
    .command("transfer")
    .description("move funds between accounts")
    .argument("<from>")
    .argument("<to>")
    .argument("<usd>")
    .argument("<idempotency-key>")
    .argument("[note...]")
    .action(async (from: string, to: string, usd: string, key: string, note: string[]) =>
      (await store()).walletTransfer(from, to, usd, key, words(note)),
    );

  // --- Data and observability ---------------------------------------------------
  program.commandsGroup("Data and observability:");

  const backup = passphraseOption(program.command("backup"))
    .description("database snapshot, memory and operator files in one archive")
    .option("--out <file>", "archive path, or - for stdout (default DATA_DIR/backups/backup-<time>.aoa)")
    .option("--include-workspace", "include the workspace")
    .option("--include-vault-key", "include the vault key (needs a passphrase)")
    .option("--keep <n>", "keep the newest n archives", integer("keep", 1))
    .addOption(new Option("--managed").hideHelp())
    .action(
      async (options: {
        managed?: boolean;
        out?: string;
        keep?: number;
        includeWorkspace?: boolean;
        includeVaultKey?: boolean;
        passphraseFile?: string;
      }) => (await data()).backupCommand(options),
    );
  passphraseOption(backup.command("verify"))
    .description("check checksums, decryption and the database's integrity")
    .argument("<file>", "archive, or - for stdin")
    .action(async (file: string, options: { passphraseFile?: string }) =>
      (await data()).backupVerifyCommand(file, options),
    );

  passphraseOption(program.command("restore"))
    .description("restore into DATA_DIR with the service stopped; sets STOP")
    .argument("<file>", "archive, or - for stdin")
    .option("--force", "replace existing data")
    .option("--no-stop", "do not set STOP after restoring")
    .action(async (file: string, options: { passphraseFile?: string; force?: boolean; stop: boolean }) =>
      (await data()).restoreCommand(file, options),
    );

  program
    .command("db")
    .description("database schema")
    .command("status")
    .description("schema version and integrity_check")
    .action(async () => (await data()).dbStatusCommand());

  const telemetry = program.command("telemetry").description("OpenTelemetry and Langfuse");
  telemetry
    .command("status")
    .description("settings (never keys)")
    .action(async () => (await runtime()).telemetryStatusCommand());
  telemetry
    .command("test")
    .description("send one test trace and report what each destination accepted")
    .action(async () => (await runtime()).telemetryTest());

  jsonOption(program.command("usage"))
    .description("tokens and estimated cost by day and agent")
    .argument("[days]", "days", integer("days", 1), 7)
    .action(async (days: number, options: OutputOptions) => (await store()).usage(days, options));

  program
    .command("pricing")
    .description("per-model prices in use and where each came from")
    .action(async () => (await store()).pricing());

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
