import { copyFileSync, statSync, truncateSync } from "node:fs";
import path from "node:path";
import { homeDir } from "../core/config.js";

const MAX_BYTES = 20 * 1024 * 1024;

/** Where launchd puts the output of the service; systemd has the journal instead. */
export const serviceLogFile = (): string => path.join(homeDir(), "logs", "service.log");

/**
 * launchd never shortens a log. Keep one older part beside it, and empty the file in place: launchd
 * and the running agent hold it open for appending, so they go on at its new end.
 */
export function trimServiceLog(file: string = serviceLogFile(), maxBytes = MAX_BYTES): boolean {
  if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) <= maxBytes) return false;
  copyFileSync(file, `${file}.1`);
  truncateSync(file, 0);
  return true;
}
