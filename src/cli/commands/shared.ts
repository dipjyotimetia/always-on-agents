import { InvalidArgumentError, type Command } from "commander";

/*
 * Each action loads its implementation lazily: store.ts for commands on DATA_DIR,
 * runtime.ts only for those that need providers or services, so the rest start fast
 * and `backup`, `restore` and `db` never open the database for writing first.
 */

export const runtime = () => import("../runtime.js");
export const store = () => import("../store.js");
export const local = () => import("../local.js");
export const data = () => import("../data.js");
export const operator = () => import("../remote.js");
export const service = () => import("../service.js");
export const settings = () => import("../settings.js");
export const chatgpt = () => import("../chatgpt.js");
export const openrouter = () => import("../openrouter.js");

export function integer(label: string, min = 0) {
  return (value: string): number => {
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min) {
      throw new InvalidArgumentError(`${label} must be a whole number${min > 0 ? ` of at least ${min}` : ""}.`);
    }
    return n;
  };
}

export const words = (parts: string[] | undefined) => (parts ?? []).join(" ");

export function serverOption(command: Command): Command {
  return command.option(
    "--server <origin>",
    "control API origin (default $NIGHTPORTER_SERVER, else this machine on PORT, 8787 unless set)",
  );
}

/** For commands that print a table on a terminal. */
export function jsonOption(command: Command): Command {
  return command.option("--json", "print JSON on a terminal too (piped output always is)");
}

export function passphraseOption(command: Command): Command {
  return command.option(
    "--passphrase-file <file>",
    "file holding the backup passphrase (default BACKUP_PASSPHRASE_FILE)",
  );
}
