import { existsSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/** Whether one real path is the other, or lies inside it. */
export function within(child: string, parent: string): boolean {
  return child === parent || parent === path.sep || child.startsWith(parent + path.sep);
}

/** What Linux follows in one path before it gives up. */
const MAX_LINKS = 40;

function linkTarget(file: string): string | undefined {
  try {
    return readlinkSync(file);
  } catch {
    return undefined;
  }
}

/** Follow every link in an absolute path, one component at a time as the system does, even when its target does not exist. */
function followLinks(target: string): string {
  const { root } = path.parse(target);
  const parts = (text: string) => text.split(path.sep).filter(Boolean).reverse();
  const pending = parts(target.slice(root.length));
  let real = root;
  let links = 0;
  for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
    const next = path.join(real, part);
    const link = part === "." || part === ".." ? undefined : linkTarget(next);
    if (link === undefined) {
      real = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error("too many symbolic links in path");
    if (path.isAbsolute(link)) real = root;
    pending.push(...parts(link));
  }
  return real;
}

/**
 * Resolve through symlinks, so links cannot escape a root. A link whose target does
 * not exist yet is followed too: writing through it would create that target.
 * Where names differ only in case (macOS), it gives the one on disk, so that ~/.SSH is known as ~/.ssh.
 */
export function realResolve(target: string): string {
  const absolute = path.resolve(target);
  let existing = existsSync(absolute) ? absolute : followLinks(absolute);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  return path.join(realpathSync.native(existing), ...rest);
}
