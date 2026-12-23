import type { Command } from "commander";
import type { OutputOptions } from "../output.js";
import { jsonOption, store, words } from "./shared.js";

/** Custom agents, skills and workspace checkpoints. */
export function addAgentCommands(program: Command): void {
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
}
