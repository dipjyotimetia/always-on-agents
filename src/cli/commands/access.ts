import type { Command } from "commander";
import type { OutputOptions } from "../output.js";
import { jsonOption, operator, serverOption } from "./shared.js";

/** Signing in, and operating a server from elsewhere. */
export function addAccessCommands(program: Command): void {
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
  serverOption(
    remoteApproval.command("approve").argument("<id>", "approval id").description("approve a pending call"),
  ).action(async (id: string, options: { server?: string }) =>
    (await operator()).remoteCommand({ kind: "decide", id, decision: "approved" }, options),
  );
  serverOption(
    remoteApproval
      .command("deny")
      .argument("<id>", "approval id")
      .option("--reason <text>", "what the agent is told: why not, or what to do instead")
      .description("deny a pending call"),
  ).action(async (id: string, options: { server?: string; reason?: string }) =>
    (await operator()).remoteCommand({ kind: "decide", id, decision: "denied", reason: options.reason }, options),
  );
}
