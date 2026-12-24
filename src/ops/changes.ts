import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { brokenLinks, linkStates } from "../gateway/links.js";
import { checkpointRefs } from "../tools/checkpoint.js";
import type { Db } from "../core/db.js";
import { CHANGE_TOPICS, type ChangeTopic } from "../http/ui/types.js";

/** How often the counters are read while a control UI is connected. */
const CHANGE_POLL_MS = 1_000;

type Listener = (topics: ChangeTopic[]) => void;

function isTopic(value: string): value is ChangeTopic {
  return CHANGE_TOPICS.some((topic) => topic === value);
}

/** Newest mtime among a directory and its direct entries; 0 when it does not exist. */
function newestMtime(dir: string): number {
  try {
    let newest = statSync(dir).mtimeMs;
    for (const name of readdirSync(dir)) {
      try {
        newest = Math.max(newest, statSync(path.join(dir, name)).mtimeMs);
      } catch {
        // Removed between readdir and stat: the directory mtime covers it.
      }
    }
    return newest;
  } catch {
    return 0;
  }
}

function fileMtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Tells connected control UIs which data changed, so they refetch on change
 * instead of polling. Database topics come from the change_versions counters
 * that triggers bump on every write, from this process or a CLI next to it;
 * the rest compares file mtimes. It reads only while someone listens.
 */
export class ChangeWatcher {
  private readonly listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private last = new Map<ChangeTopic, number>();
  private readonly db: Db;
  private readonly config: Config;
  private readonly localMcp: () => number;

  /** `localMcp` counts the changes of the servers in mcp.json, whose state is only in memory. */
  constructor(db: Db, config: Config, localMcp: () => number = () => 0) {
    this.db = db;
    this.config = config;
    this.localMcp = localMcp;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    if (!this.timer) {
      this.last = this.read();
      this.timer = setInterval(() => this.check(), CHANGE_POLL_MS);
      this.timer.unref?.();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.close();
    };
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Compares with the last read and tells listeners. Public for tests. */
  check(): ChangeTopic[] {
    let current: Map<ChangeTopic, number>;
    try {
      current = this.read();
    } catch {
      // The database closed under us (shutdown); the next subscriber starts over.
      this.close();
      return [];
    }
    const changed = CHANGE_TOPICS.filter((topic) => current.get(topic) !== this.last.get(topic));
    this.last = current;
    if (changed.length > 0) {
      for (const listener of this.listeners) {
        try {
          listener(changed);
        } catch {
          // One failing stream must not starve the others.
        }
      }
    }
    return changed;
  }

  private read(): Map<ChangeTopic, number> {
    const versions = new Map<ChangeTopic, number>();
    for (const { topic, version } of this.db
      .query<{ topic: string; version: number }, []>("SELECT topic, version FROM change_versions")
      .all()) {
      if (isTopic(topic)) versions.set(topic, version);
    }
    versions.set("mcp", (versions.get("mcp") ?? 0) + this.localMcp());
    const { config } = this;
    versions.set("control", fileMtime(config.stopPath));
    versions.set("goals", newestMtime(path.join(config.memoryDir, "goals")));
    versions.set("catalog", Math.max(newestMtime(config.skillsDir), newestMtime(config.skillsPendingDir)));
    versions.set("webhooks", fileMtime(config.webhooksConfigPath));
    versions.set("checkpoints", newestMtime(checkpointRefs(config)));
    // The broken ones on their own too: one becomes broken by nothing but the time that passes.
    versions.set("connections", Bun.hash.crc32(JSON.stringify([linkStates(this.db), brokenLinks(this.db)])));
    return versions;
  }
}
