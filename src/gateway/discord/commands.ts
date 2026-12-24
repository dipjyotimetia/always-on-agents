import type { ActiveRuns } from "../../core/active-runs.js";
import type { Config, DiscordApprovalMode } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { clearTaint, setStopped } from "../../operator/control.js";
import { recordAudit } from "../../ops/audit.js";
import { log } from "../../ops/log.js";
import { getBacklogMetrics } from "../../ops/metrics.js";
import type { DiscordClient } from "./client.js";

type CommandDeps = {
  db: Db;
  config: Config;
  client: DiscordClient;
  approvals: DiscordApprovalMode;
  onEvent?: (() => void) | undefined;
  activeRuns?: ActiveRuns | undefined;
};

function statusText({ db, config }: CommandDeps): string {
  const metrics = getBacklogMetrics(db, config);
  return [
    metrics.stopped ? "State: stopped" : "State: running",
    `Events: ${JSON.stringify(metrics.events)}`,
    `Pending approvals: ${metrics.deferredPending}`,
    `Runs today: ${metrics.runsToday}, tokens today: ${metrics.tokensToday}`,
  ].join("\n");
}

/** Stop the run of one conversation, and say what came of it. */
function cancelRun({ activeRuns }: CommandDeps, sessionKey: string, onStop: () => void): string {
  if (activeRuns?.stop(sessionKey) !== true)
    return "Nothing is running in this conversation. Send !stop to pause everything.";
  onStop();
  return "Stopped what I was doing here. Background tasks and what you sent since go on.";
}

/** Do what a command says and answer in its channel. */
export async function handleCommand(
  deps: CommandDeps,
  { channelId, command, userId }: { channelId: string; command: string; userId: string },
): Promise<void> {
  const { client } = deps;
  const audit = (action: string, target?: string) =>
    recordAudit(deps.db, { actor: `discord:${userId}`, action, target });
  log.info("discord.command", { command, user: userId, channel: channelId });
  switch (command) {
    case "stop":
      setStopped(deps.config, true, "discord");
      audit("agent.stop");
      await client.send(channelId, "Stopped. Send !resume to continue.");
      return;
    case "cancel":
      await client.send(
        channelId,
        cancelRun(deps, `chat:discord:${channelId}`, () => audit("run.stop", `chat:discord:${channelId}`)),
      );
      return;
    case "resume":
      setStopped(deps.config, false, "discord");
      audit("agent.resume");
      deps.onEvent?.();
      await client.send(channelId, "Resumed.");
      return;
    case "untaint":
      // Clearing taint lifts approval escalation, so it needs the same trust as approving.
      if (deps.approvals !== "on") {
        await client.send(
          channelId,
          "Clearing the untrusted-content mark is off in Discord (DISCORD_APPROVALS). Use the control UI or `nightporter untaint`.",
        );
        return;
      }
      // Clears the untrusted-content mark on this chat's session once you have checked it.
      clearTaint(deps.db, `chat:discord:${channelId}`);
      audit("session.untaint", `chat:discord:${channelId}`);
      await client.send(channelId, "Cleared the untrusted-content mark for this conversation.");
      return;
    case "status":
      await client.send(channelId, statusText(deps));
  }
}
