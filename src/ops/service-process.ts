import { log } from "./log.js";
import { errorMessage } from "../util/errors.js";

/** Below TimeoutStopSec in the systemd unit (cli/service.ts), so the log says why. */
const STOP_LIMIT_MS = 30_000;
/** Time for output to drain once everything is closed. */
const EXIT_GRACE_MS = 1_000;

/**
 * Run the service as this whole process. Plugins and libraries share it, so a promise
 * one of them forgot must not end it, and a socket or timer one left open must not
 * keep it alive. An uncaught exception still exits, and the service manager restarts it.
 */
export async function guardProcess(
  serve: () => Promise<void>,
  { stopLimitMs = STOP_LIMIT_MS }: { stopLimitMs?: number } = {},
): Promise<void> {
  process.on("unhandledRejection", (error) => {
    log.error("process.unhandled_rejection", {
      error: errorMessage(error),
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    });
  });
  // Bun keeps running after one of these once unhandledRejection has a listener.
  process.on("uncaughtException", (error) => {
    log.error("process.uncaught_exception", {
      error: errorMessage(error),
      ...(error.stack ? { stack: error.stack } : {}),
    });
    process.exit(1);
  });
  // Unreferenced timers only fire while something else keeps the process alive.
  const stopping = () => {
    setTimeout(() => {
      log.error("process.stop_timed_out", { afterMs: stopLimitMs });
      process.exit(1);
    }, stopLimitMs).unref();
  };
  process.once("SIGINT", stopping);
  process.once("SIGTERM", stopping);
  try {
    await serve();
  } finally {
    setTimeout(() => process.exit(), EXIT_GRACE_MS).unref();
  }
}
