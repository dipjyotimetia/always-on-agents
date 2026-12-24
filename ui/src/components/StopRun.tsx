import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import { useAction } from "../lib/queries.js";
import { Button } from "./primitives.js";

/** A background task has its own Stop, on the Agents screen. */
export const canStop = (sessionKey: string | null): sessionKey is string =>
  sessionKey !== null && !sessionKey.startsWith("task:");

/** Stops what the agent does in one conversation. Everything else keeps running. */
export function StopRun({ sessionKey }: { sessionKey: string }) {
  const stop = useAction({
    run: () => call(api.stopRun, { body: { sessionKey } }),
    success: "Stopped. The conversation keeps what was done.",
    invalidates: [["session"]],
  });
  return (
    <Button
      size="small"
      aria-label={`Stop the run in ${sessionKey}`}
      disabled={stop.isPending}
      onClick={() => stop.mutate(undefined)}
    >
      Stop
    </Button>
  );
}
