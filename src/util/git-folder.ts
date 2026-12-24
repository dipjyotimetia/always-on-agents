import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** What git takes for a HEAD. With any other it looks for a repository further up. */
const isHead = (text: string) => /^(?:ref:\s*refs\/\S|[0-9a-f]{40})/.test(text);

/**
 * The first repository on the way up from a folder, which git uses: its folder and its git directory.
 * Throws for a folder that looks like one and that git may pass over, for the repository around it.
 */
export function repositoryAbove(from: string): { folder: string; gitDir: string } | undefined {
  for (let folder = from; ; folder = path.dirname(folder)) {
    const marker = path.join(folder, ".git");
    const stat = statSync(marker, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      const target = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(marker, "utf8").slice(0, 4096))?.[1];
      return { folder, gitDir: path.resolve(folder, target ?? ".git") };
    }
    if (stat) {
      const whole = ["HEAD", "objects", "refs"].every((name) => existsSync(path.join(marker, name)));
      if (whole && isHead(readFileSync(path.join(marker, "HEAD"), "utf8"))) return { folder, gitDir: marker };
      throw new Error("a .git folder here is not a whole repository");
    }
    if (
      existsSync(path.join(folder, "HEAD")) &&
      ["objects", "commondir"].some((name) => existsSync(path.join(folder, name)))
    )
      throw new Error("a folder here is laid out as a git repository");
    if (path.dirname(folder) === folder) return undefined;
  }
}

/** The folder of the repository that git uses from a folder, if it is a plain one. */
export function repositoryFolder(from: string): string | undefined {
  try {
    return repositoryAbove(from)?.folder;
  } catch {
    return undefined;
  }
}
