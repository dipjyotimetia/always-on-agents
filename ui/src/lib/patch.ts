/** Reads the patch of a checkpoint. Pure. */

export type PatchLine = { key: string; kind: "add" | "remove" | "hunk" | "same"; text: string };

/** `a/path b/path`: with renames off, both halves name the same file. */
function pathOf(header: string): string {
  return header.slice(2, (header.length - 1) / 2);
}

/** The lines of each file's change, by path. */
export function splitPatch(patch: string): Map<string, PatchLine[]> {
  const files = new Map<string, PatchLine[]>();
  let lines: PatchLine[] = [];
  let inHunk = false;
  patch.split("\n").forEach((text, index) => {
    if (text.startsWith("diff --git ")) {
      const path = pathOf(text.slice("diff --git ".length));
      // A file that became a link has two parts, one after the other.
      lines = files.get(path) ?? [];
      files.set(path, lines);
      inHunk = false;
      return;
    }
    if (text.startsWith("@@")) inHunk = true;
    // The lines before the first hunk repeat what the file list says.
    else if (!inHunk || text === "") return;
    const kind = text.startsWith("@@")
      ? "hunk"
      : text.startsWith("+")
        ? "add"
        : text.startsWith("-")
          ? "remove"
          : "same";
    lines.push({ key: `l${index}`, kind, text });
  });
  return files;
}
