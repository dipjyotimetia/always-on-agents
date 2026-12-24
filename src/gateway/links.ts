import { z } from "zod";
import type { Db } from "../core/db.js";
import type { ConnectionStatus } from "../http/ui/types.js";
import { tryParseJson } from "../util/json.js";
import { forgetUnder, keep, keptUnder } from "./kept.js";

/**
 * Whether each chat adapter and connector of the running service is connected. It is kept in the
 * database, so that `nightporter doctor` can read it too. It never counts for GET /ready: a
 * restart does not bring Discord back.
 */

const PREFIX = "link:";
/** Reconnecting takes seconds, and Discord asks for it several times a day. Longer than this is worth a notice. */
const GRACE_MS = 2 * 60_000;
const MAX_REASON = 300;

const linkSchema = z.object({
  name: z.string(),
  connected: z.boolean(),
  since: z.string(),
  reason: z.string().nullable(),
  refused: z.boolean(),
});

/** Records what one adapter's connection does. */
export class Link {
  private readonly db: Db;
  private readonly id: string;
  private readonly name: string;
  private readonly secret: string;
  private last: Omit<ConnectionStatus, "id"> | undefined;

  constructor(db: Db, link: { id: string; name: string; secret: string }) {
    this.db = db;
    this.id = link.id;
    this.name = link.name;
    this.secret = link.secret;
  }

  up(): void {
    if (this.last?.connected !== true) this.set(true, null, false);
  }

  /** Not connected: no REASON on the first try. `refused` when trying again cannot help. */
  down(reason: string | null = null, refused = false): void {
    // An error may quote the request it failed on.
    const text = reason?.replaceAll(this.secret, "[hidden]").slice(0, MAX_REASON) ?? null;
    if (this.last?.connected === false && this.last.reason === text && this.last.refused === refused) return;
    this.set(false, text, refused);
  }

  private set(connected: boolean, reason: string | null, refused: boolean): void {
    // A failed try to reconnect does not start the outage again.
    const since = this.last?.connected === connected ? this.last.since : new Date().toISOString();
    this.last = { name: this.name, connected, since, reason, refused };
    keep(this.db, `${PREFIX}${this.id}`, JSON.stringify(this.last));
  }
}

/** At the start of the service: what the last process saw no longer counts. */
export function forgetLinks(db: Db): void {
  forgetUnder(db, PREFIX);
}

export function linkStates(db: Db): ConnectionStatus[] {
  return [...keptUnder(db, PREFIX)].flatMap(([id, value]) => {
    const parsed = linkSchema.safeParse(tryParseJson(value));
    return parsed.success ? [{ id, ...parsed.data }] : [];
  });
}

/** The connections the operator should hear about: refused, or gone for longer than reconnecting takes. */
export function brokenLinks(db: Db, now = Date.now()): ConnectionStatus[] {
  return linkStates(db).filter((link) => !link.connected && (link.refused || now - Date.parse(link.since) > GRACE_MS));
}
