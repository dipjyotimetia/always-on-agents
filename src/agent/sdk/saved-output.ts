import path from "node:path";
import type { Config } from "../../core/config.js";
import { realResolve, within } from "../../util/paths.js";

/**
 * What the SDK keeps in files for the conversation it is in: a result that is too long for it, and what
 * background commands print. It names the file and tells the model to read it there, but both places are
 * outside the readable roots. Another conversation's files stay closed.
 */
export class SavedOutput {
  readonly #folders = new Set<string>();

  /** TRANSCRIPT is the SDK's file of the session that makes a call: <project>/<session>.jsonl. */
  follow(config: Config, transcript: string): void {
    const session = path.basename(transcript, ".jsonl");
    const project = path.basename(path.dirname(transcript));
    if (!project || !/^[\w-]+$/.test(session)) return;
    const own = path.join(project, session);
    // Only what is above them is resolved: a command could put a link in place of a folder in /tmp.
    this.#folders.add(path.join(realResolve(config.dataDir), "sdk-home", ".claude", "projects", own, "tool-results"));
    this.#folders.add(path.join(realResolve("/tmp"), `claude-${process.getuid?.() ?? 0}`, own, "tasks"));
  }

  /** The real path of TARGET when it is one of these files. */
  find(target: string): string | undefined {
    const real = realResolve(target);
    return [...this.#folders].some((folder) => within(real, folder)) ? real : undefined;
  }
}
