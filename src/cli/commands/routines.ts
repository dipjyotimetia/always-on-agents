import type { Command } from "commander";
import type { OutputOptions } from "../output.js";
import type { RoutineSaveOptions } from "../store.js";
import { integer, jsonOption, store, words } from "./shared.js";

/** Recurring work and goals. */
export function addRoutineCommands(program: Command): void {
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

  const timer = program.command("timer").description("timers made with followup and schedule, or by the agent");
  jsonOption(timer.command("list"))
    .description("list timers that still have to fire (routines have their own list)")
    .action(async (options: OutputOptions) => (await store()).timerList(options));
  timer
    .command("cancel")
    .argument("<id>", "from timer list", integer("id", 1))
    .description("cancel a timer")
    .action(async (id: number) => (await store()).timerCancel(id));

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
    .command("learn")
    .description("routine that learns from recent conversations")
    .command("enable")
    .argument("[cron...]", "cron expression (default hourly)")
    .description("create or update the learn routine")
    .action(async (cron: string[]) => (await store()).learnEnable(words(cron)));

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
}
