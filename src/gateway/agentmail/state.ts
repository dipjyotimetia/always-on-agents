import type { Db } from "../../core/db.js";
import { isStringArray, tryParseJson } from "../../util/json.js";

const MAX_HELD = 200;

const KEYS = {
  /** Mail up to here was listed. */
  cursor: "agentmail_cursor",
  /** When email was turned on; older mail is not replayed. */
  start: "agentmail_start",
  /** Messages that wait for a person at AgentMail, or that could not be downloaded. */
  held: "agentmail_held",
  /** When the operator was last told about withheld mail. */
  notice: "agentmail_withheld",
  /** Mail before this was already checked for being withheld. */
  scanned: "agentmail_withheld_scan",
} as const;

/** Where the connector stands with one inbox, kept in schema_meta so a restart goes on from there. */
export class MailState {
  private readonly db: Db;
  private readonly inboxId: string;

  constructor(db: Db, inboxId: string) {
    this.db = db;
    this.inboxId = inboxId;
  }

  read(key: keyof typeof KEYS): string | undefined {
    return this.db
      .query<{ value: string }, [string]>("SELECT value FROM schema_meta WHERE key = ?")
      .get(`${KEYS[key]}:${this.inboxId}`)?.value;
  }

  write(key: keyof typeof KEYS, value: string): void {
    this.db
      .query("INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(`${KEYS[key]}:${this.inboxId}`, value);
  }

  held(): string[] {
    const ids: unknown = tryParseJson(this.read("held") ?? "[]");
    return isStringArray(ids) ? ids : [];
  }

  hold(messageId: string): void {
    const held = this.held();
    if (!held.includes(messageId)) this.write("held", JSON.stringify([...held, messageId].slice(-MAX_HELD)));
  }

  release(messageId: string): void {
    this.write("held", JSON.stringify(this.held().filter((id) => id !== messageId)));
  }

  /** Whether a message became an event before. */
  ingested(messageId: string): boolean {
    return Boolean(
      this.db
        .query<{ id: number }, [string]>(
          "SELECT id FROM events WHERE inbox_id = 'default' AND source = 'email' AND source_id = ?",
        )
        .get(`agentmail:${messageId}`),
    );
  }
}
