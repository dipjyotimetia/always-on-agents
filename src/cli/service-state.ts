import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** What systemd says about the `nightporter service` units. Changing them is in service.ts. */
export const SERVICE = "nightporter.service";
export const UPDATE_TIMER = "nightporter-update.timer";

export function unitDir(): string {
  const base = process.env["XDG_CONFIG_HOME"];
  return path.join(base && path.isAbsolute(base) ? base : path.join(homedir(), ".config"), "systemd", "user");
}

export type Run = { ok: boolean; stdout: string; stderr: string };

export function run(file: string, args: string[]): Run {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 120_000 });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.error?.message ?? result.stderr ?? "" };
}

export const systemctl = (...args: string[]) => run("systemctl", ["--user", ...args]);

export function serviceInstalled(): boolean {
  return existsSync(path.join(unitDir(), SERVICE));
}

export function autoUpdateInstalled(): boolean {
  return existsSync(path.join(unitDir(), UPDATE_TIMER));
}

export function serviceActive(): boolean {
  return process.platform === "linux" && serviceInstalled() && systemctl("is-active", SERVICE).ok;
}
