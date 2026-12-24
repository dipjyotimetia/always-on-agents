import { setTimeout as delay } from "node:timers/promises";
import type { Db } from "../../core/db.js";
import { log } from "../../ops/log.js";
import { enqueueOutbox } from "../../outbox/store.js";
import { errorMessage } from "../../util/errors.js";
import { forget, forgetUnder, keep, keptUnder, readKept } from "../kept.js";
import { definitelyRefused, DiscordHttpError, type DiscordClient } from "./client.js";
import { byAge, commandIn, idAt, type DiscordMessage } from "./message.js";

/**
 * What was written on Discord while the agent was not connected. Discord replays it only when an
 * interrupted connection is resumed, so after a new connection this reads the history of each
 * channel the agent talks in, from the last message it saw, and hands over what it finds.
 *
 * The last message seen is kept for each channel, also when that message was ignored: ignoring it
 * was the answer. A channel without one is new, and nothing in it is read.
 */

/** Older messages are left out: the moment they were meant for has passed. */
const MAX_AGE_MS = 24 * 60 * 60_000;
/** Pages of 100 messages read in one channel, the newest first. */
const MAX_PAGES = 2;
const TRIES = 4;
export const REQUEST_MS = 15_000;
/** The longest wait Discord may ask for before a channel is left for later: new messages wait too. */
const LONGEST_WAIT_MS = 10_000;
/** When channels that could not be read are tried again. */
const AGAIN_MS = 5 * 60_000;
const PREFIX = "discord_seen:";
const ANSWERED = "discord_answered";
const MAX_ANSWERED = 200;

/** Commands that change how the agent works, so the operator must know that they did nothing. */
const TOLD = new Set(["stop", "resume", "untaint"]);

export type CatchUpOptions = {
  db: Db;
  client: DiscordClient;
  /** Server channels the agent listens in. */
  channels: ReadonlySet<string>;
  /** Whose direct messages it takes. */
  users: ReadonlySet<string>;
  /** Whether the agent may read a message: the check of a live one. */
  accepts: (message: DiscordMessage) => boolean;
  take: (message: DiscordMessage) => Promise<void>;
  /** The first wait before a failed request is sent again; it doubles. */
  retryMs: number;
};

/** After a restore: what was seen since the backup is not in this inbox, and must not be done twice. */
export function forgetDiscordPlaces(db: Db): void {
  forgetUnder(db, PREFIX);
  forget(db, ANSWERED);
}

type History = { messages: DiscordMessage[]; last: string; leftOut: boolean };

export class CatchUp {
  private readonly opts: CatchUpOptions;
  private current: Promise<void> = Promise.resolve();
  private signal: AbortSignal | undefined;
  /** Channels whose place is kept up to date. */
  private readonly followed: Set<string>;
  /** Channels that could not be read yet. Their place stays, so that the next try starts there. */
  private readonly behind = new Set<string>();
  /**
   * Live messages that were answered at once and are no events, so that the history does not bring them back.
   * Kept over a restart while a channel's place stays behind them.
   */
  private readonly answeredIds: Set<string>;
  /** The last live message of each channel: they can be done with in another order than they came. */
  private readonly live = new Map<string, string>();
  private retrying = false;
  /** Channels whose history Discord does not show, said once in the log. */
  private readonly closed = new Set<string>();

  constructor(opts: CatchUpOptions) {
    this.opts = opts;
    this.followed = new Set(opts.channels);
    this.answeredIds = new Set(readKept(opts.db, ANSWERED)?.split(",") ?? []);
  }

  /** At a new connection. What arrives on it waits in `caughtUp` until the older messages are queued. */
  start(signal: AbortSignal): void {
    this.signal = signal;
    const connectedAt = Date.now();
    this.current = this.current
      .then(() => this.run(connectedAt, signal))
      .catch((error: unknown) => {
        if (!signal.aborted) log.error("discord.catch_up_failed", { error: errorMessage(error) });
      });
  }

  /** Resolves once older messages are queued: false when the service stops, and the message waits for the next start. */
  async caughtUp(): Promise<boolean> {
    await this.current;
    return this.signal?.aborted !== true;
  }

  /** A live message that is answered at once: a command, or a file without text. */
  answered(message: DiscordMessage): Promise<void> {
    this.answeredIds.add(message.id);
    if (this.behind.size > 0) this.keepAnswered();
    return this.seen(message, true);
  }

  private keepAnswered(): void {
    keep(this.opts.db, ANSWERED, [...this.answeredIds].slice(-MAX_ANSWERED).join(","));
  }

  /** Remember a live message as the last one seen. OURS is one from an allowed person, whose DMs are followed too. */
  async seen(message: DiscordMessage, ours: boolean): Promise<void> {
    if (!(await this.caughtUp())) return;
    const channel = message.channel_id;
    if (ours) this.followed.add(channel);
    if (!this.followed.has(channel) || this.behind.has(channel)) return;
    if (byAge(message.id, this.live.get(channel) ?? "") <= 0) return;
    this.live.set(channel, message.id);
    keep(this.opts.db, `${PREFIX}${channel}`, message.id);
  }

  private async run(connectedAt: number, signal: AbortSignal): Promise<void> {
    const { db } = this.opts;
    const missed: DiscordMessage[] = [];
    const place = new Map<string, string>();
    let leftOut = false;
    let down = false;
    for (const channel of await this.channels(signal)) {
      const last = readKept(db, `${PREFIX}${channel}`);
      if (last === undefined) {
        place.set(channel, idAt(connectedAt));
        continue;
      }
      if (down) {
        // New messages wait for this, so the rest is not tried as well.
        this.behind.add(channel);
        continue;
      }
      try {
        const history = await this.history(channel, last, idAt(connectedAt - MAX_AGE_MS), signal);
        missed.push(...history.messages);
        leftOut ||= history.leftOut;
        place.set(channel, history.last);
        this.behind.delete(channel);
      } catch (error) {
        if (signal.aborted) return;
        this.unreadable(channel, error);
        down = this.behind.has(channel);
      }
    }
    if (signal.aborted) return;
    await this.handOver(missed, leftOut);
    for (const [channel, id] of place) {
      this.followed.add(channel);
      keep(db, `${PREFIX}${channel}`, id);
    }
    if (this.behind.size === 0) {
      this.answeredIds.clear();
      forget(db, ANSWERED);
    } else {
      this.keepAnswered();
      this.again(signal);
    }
  }

  private again(signal: AbortSignal): void {
    if (this.retrying) return;
    this.retrying = true;
    void delay(AGAIN_MS, undefined, { signal }).then(
      () => {
        this.retrying = false;
        this.start(signal);
      },
      () => undefined,
    );
  }

  /** The server channels, and the direct messages of each allowed person. */
  private async channels(signal: AbortSignal): Promise<Set<string>> {
    const { client, users, db } = this.opts;
    const found = new Set(this.opts.channels);
    let complete = true;
    for (const user of users) {
      try {
        found.add(await this.patiently((limit) => client.directChannel(user, limit), signal));
      } catch (error) {
        if (signal.aborted) break;
        log.warn("discord.direct_channel_failed", { user, error: errorMessage(error) });
        // A person the bot cannot write to has no direct messages with it.
        if (refusedForGood(error)) continue;
        complete = false;
        break;
      }
    }
    for (const channel of keptUnder(db, PREFIX).keys()) {
      if (found.has(channel) || signal.aborted) continue;
      if (complete) {
        // Not listened in any more. Should it be again, that is a new start.
        forget(db, `${PREFIX}${channel}`);
        this.followed.delete(channel);
        this.behind.delete(channel);
      }
      // Perhaps the direct messages that were not found, perhaps a channel taken off the list.
      else this.behind.add(channel);
    }
    return found;
  }

  /** The messages of one channel after LAST, but none before OLDEST. */
  private async history(channel: string, last: string, oldest: string, signal: AbortSignal): Promise<History> {
    const { client, accepts } = this.opts;
    const messages: DiscordMessage[] = [];
    let leftOut = false;
    let newest = last;
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.patiently((limit) => client.history(channel, before, limit), signal);
      if (page === 0 && batch.messages.length === 0) this.emptyHistory(channel);
      for (const message of batch.messages) {
        if (byAge(message.id, newest) > 0) newest = message.id;
        if (byAge(message.id, last) <= 0) return { messages, last: newest, leftOut };
        if (byAge(message.id, oldest) > 0) messages.push(message);
        else if (accepts(message) && commandIn(message) === undefined) leftOut = true;
      }
      before = batch.messages.at(-1)?.id;
      if (!batch.more || before === undefined || byAge(before, oldest) <= 0) return { messages, last: newest, leftOut };
    }
    return { messages, last: newest, leftOut: true };
  }

  /** Queue what was missed, the oldest first, and tell the operator once what was not. */
  private async handOver(missed: readonly DiscordMessage[], leftOut: boolean): Promise<void> {
    const late = missed
      .filter((message) => this.opts.accepts(message) && !this.answeredIds.has(message.id))
      .sort((a, b) => byAge(a.id, b.id));
    // A command is an answer to the moment it was sent in, and may be hours old: the agent may have
    // been paused, resumed or approved elsewhere since. So a late !stop does not pause it. But it did
    // take back what was written before it, and so did !cancel in its own channel.
    const lastStop = late.findLastIndex((message) => commandIn(message) === "stop");
    const cancelled = (message: DiscordMessage, index: number) =>
      late.some((other, at) => at > index && other.channel_id === message.channel_id && commandIn(other) === "cancel");
    const words = late.filter((message) => commandIn(message) === undefined);
    const wanted = late.filter(
      (message, index) => commandIn(message) === undefined && index > lastStop && !cancelled(message, index),
    );
    for (const message of wanted) {
      await this.opts.take(message).catch((error: unknown) => {
        log.error("discord.catch_up_message_failed", { message: message.id, error: errorMessage(error) });
      });
    }
    if (wanted.length > 0) log.info("discord.caught_up", { messages: wanted.length });

    const commands = new Set(late.map(commandIn).filter((name) => name !== undefined && TOLD.has(name)));
    const notes = [
      ...(commands.size > 0
        ? [
            `You sent ${[...commands].map((name) => `!${name}`).join(", ")} while I was not connected. ` +
              "I do not act on an old command. Send it again if you still want it.",
          ]
        : []),
      ...(words.length > wanted.length ? ["I left out what you wrote before !stop or !cancel."] : []),
      ...(leftOut
        ? [
            "I was away from Discord and did not read all that was written there since: I go back one day, " +
              "and 200 messages in a channel. If you wrote to me before that and it still matters, send it again.",
          ]
        : []),
    ];
    if (notes.length === 0) return;
    enqueueOutbox(this.opts.db, { channel: "notification", body: notes.join(" ") });
  }

  private unreadable(channel: string, error: unknown): void {
    if (!refusedForGood(error)) {
      this.behind.add(channel);
      log.warn("discord.history_failed", { channel, error: errorMessage(error) });
      return;
    }
    this.behind.delete(channel);
    if (this.closed.has(channel)) return;
    this.closed.add(channel);
    log.warn("discord.history_refused", {
      channel,
      error: errorMessage(error),
      hint: "messages sent there while the agent is not connected are lost; give the bot View Channels and Read Message History",
    });
  }

  /** Without the permission Discord shows an empty history, where the last message seen should be. */
  private emptyHistory(channel: string): void {
    if (!this.opts.channels.has(channel) || this.closed.has(channel)) return;
    this.closed.add(channel);
    log.warn("discord.history_empty", {
      channel,
      hint: "if there are messages in the channel, give the bot Read Message History, or those sent while it is not connected are lost",
    });
  }

  /** Send a request again after a failure that passes, no sooner than Discord asks. */
  private async patiently<T>(request: (limit: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await request(AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]));
      } catch (error) {
        const asked = error instanceof DiscordHttpError ? (error.retryAfter ?? 0) * 1000 : 0;
        if (signal.aborted || refusedForGood(error) || attempt === TRIES || asked > LONGEST_WAIT_MS) throw error;
        await delay(Math.max(asked, this.opts.retryMs * 2 ** attempt), undefined, { signal });
      }
    }
  }
}

const refusedForGood = (error: unknown): boolean =>
  definitelyRefused(error) && error instanceof DiscordHttpError && error.status !== 429;
