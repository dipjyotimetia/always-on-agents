/** Reads the patch of a checkpoint. Pure. */

export type PatchLine = { key: string; kind: "add" | "remove" | "hunk" | "same"; text: string };

const ESCAPES: Readonly<Record<string, string>> = { t: "\t", n: "\n", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };

/**
 * `a/path b/path`: with renames off, both halves name the same file. Git quotes a
 * path that holds a quote, a backslash or a control character, as in C.
 */
function pathOf(header: string): string {
  const half = header.slice(0, (header.length - 1) / 2);
  if (!half.startsWith('"')) return half.slice(2);
  return half
    .slice(3, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
      code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : (ESCAPES[code] ?? code),
    );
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
