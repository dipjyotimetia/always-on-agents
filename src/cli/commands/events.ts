import { Argument, type Command } from "commander";
import type { OutputOptions } from "../output.js";
import { integer, jsonOption, local, store, words } from "./shared.js";

/** Talking to the agent, and deciding what it may do. */
export function addEventCommands(program: Command): void {
  program.commandsGroup("Events and approvals:");

  program
    .command("chat")
    .description("talk to the running agent; with a message, send it, print the answer and exit")
    .argument("[message...]")
    .option("--session <name>", "conversation to continue", "cli")
    .action(async (message: string[], options: { session: string }) =>
      (await import("../chat.js")).chatCommand(words(message), options),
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
    .option("--reason <text>", "what the agent is told: why not, or what to do instead")
    .description("deny the call")
    .action(async (id: string, options: { reason?: string }) =>
      (await local()).approvalDecideCommand(id, "denied", options.reason),
    );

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
}
