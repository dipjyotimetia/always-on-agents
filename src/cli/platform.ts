/** Commands that only talk to a server elsewhere, or say what this build is. */
const REMOTE_COMMANDS = new Set(["login", "logout", "whoami", "remote", "version"]);

/**
 * Why COMMAND must not run on this system, or undefined when it may. The agent's safety rests on
 * file modes, `/` in path rules and Unix process groups. On native Windows a rule that denies a
 * folder would match nothing, so the agent refuses to start instead of running without them.
 */
export function unsupportedSystem(command: readonly string[], platform: string = process.platform): string | undefined {
  if (platform !== "win32" || REMOTE_COMMANDS.has(command[0] ?? "")) return undefined;
  return (
    "the agent does not run directly on Windows. Run it in WSL 2, where everything works as on Linux: " +
    "https://github.com/dipjyotimetia/nightporter/blob/main/docs/setup/windows.md"
  );
}
