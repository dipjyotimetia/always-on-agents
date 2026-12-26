import { showHidden } from "../../../src/http/ui/text.js";
import type { Decision } from "../../../src/http/ui/types.js";
import { serverNow } from "./server-time.js";

/** Formatters shared by every view. Pure; `now` is a parameter so tests are stable. */

export type Tone = "neutral" | "warn" | "bad";

export function dur(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

/** "5m ago" or "in 3h"; empty for a missing or unreadable time. */
export function ago(value: string | null | undefined, now: number = serverNow()): string {
  if (!value) return "";
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  const seconds = Math.round((now - at) / 1000);
  if (Math.abs(seconds) < 5) return "just now";
  return seconds < 0 ? `in ${dur(-seconds)}` : `${dur(seconds)} ago`;
}

export function clock(value: string): string {
  const at = new Date(value);
  return Number.isNaN(at.getTime())
    ? ""
    : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function dateTime(value: string | null | undefined): string {
  if (!value) return "";
  const at = new Date(value);
  return Number.isNaN(at.getTime())
    ? value
    : at.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function count(value: number | null | undefined): string {
  return (value ?? 0).toLocaleString("en-US");
}

/** 1234 -> 1.2k, 2500000 -> 2.5M. */
export function tokens(value: number | null | undefined): string {
  const v = value ?? 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

/** Three decimals under a dollar, two above. */
export function usd(value: number | null | undefined): string {
  const v = value ?? 0;
  return `$${v.toFixed(Math.abs(v) < 1 ? 3 : 2)}`;
}

/** Wallet amounts keep sub-cent precision. */
export function usdExact(value: number | null | undefined): string {
  const v = value ?? 0;
  return v !== 0 && Math.abs(v) < 0.01 ? `$${v.toFixed(6)}` : usd(v);
}

export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value < 1024 ** 4) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  return `${(value / 1024 ** 4).toFixed(1)} TB`;
}

/** Pretty-print JSON given as a value or as JSON text; other text keeps its layout. Nothing in it stays hidden. */
export function prettyJson(value: unknown): string {
  if (typeof value !== "string") return showHidden(JSON.stringify(value, null, 2) ?? "");
  try {
    return showHidden(JSON.stringify(JSON.parse(value), null, 2) ?? value);
  } catch {
    return showHidden(value);
  }
}

/** What needs a look. Everything else, also a state the operator chose, is neutral and shown as plain text. */
const TONES: Readonly<Record<string, Tone>> = {
  uncertain: "warn",
  inferred_untrusted: "warn",
  failed: "bad",
  failed_approval: "bad",
  dead: "bad",
  error: "bad",
  aborted: "bad",
};

/** The tone of a status word. A tone is never shown by colour alone: the badge carries the word. */
export function tone(status: string | null | undefined): Tone {
  return TONES[status ?? ""] ?? "neutral";
}

/** What a rule or the policy decides about a call. */
export const DECISIONS: Readonly<Record<Decision, string>> = {
  ask: "Ask me first",
  deny: "Never allow",
  allow: "Always allow",
};

const OUTCOMES: Readonly<Record<string, string>> = {
  silence: "nothing to report",
  deferred: "asked for approval",
  executed_approval: "did the approved action",
  failed_approval: "approved action failed",
  error: "failed",
};

/** How a run ended, in the words every list of runs uses. */
export function outcomeWord(outcome: string): string {
  return OUTCOMES[outcome] ?? label(outcome);
}

const EVENT_STATUS: Readonly<Record<string, string>> = { pending: "waiting", failed: "trying again", dead: "gave up" };

/** What an inbox event's status means; the words the Logs filter uses. */
export function eventStatus(status: string): string {
  return EVENT_STATUS[status] ?? label(status);
}

/** How long a message stays: longer for more words, and much longer when something failed. */
export function toastMs(text: string, bad: boolean): number {
  return Math.min(20_000, Math.max(bad ? 10_000 : 4_000, text.length * 70));
}

const LEDGER: Readonly<Record<string, string>> = {
  fund: "added",
  hold: "reserved",
  commit: "spent",
  debit: "spent",
  release: "given back",
};

/** What a wallet entry did, in words. */
export function ledgerWord(kind: string): string {
  return LEDGER[kind] ?? label(kind);
}

/** "1 turn", "3 turns". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

export function label(status: string | null | undefined): string {
  return (status ?? "").replaceAll("_", " ");
}

/** "every 1h" for a routine or timer interval, or its cron in words. */
export function schedule(cron: string | null, everySeconds: number | null): string {
  if (cron) return cronWords(cron) ?? cron;
  return everySeconds ? every(everySeconds) : "once";
}

/** "every 90m": exact, in the largest unit that divides it, where dur() would round to 2h. */
export function every(seconds: number): string {
  const [size, unit] = (
    [
      [86_400, "d"],
      [3600, "h"],
      [60, "m"],
    ] as const
  ).find(([value]) => seconds % value === 0) ?? [1, "s"];
  return `every ${seconds / size}${unit}`;
}

const CRON_ALIASES: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
};
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const and = (items: readonly string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;

/** "3" or "1,15" as numbers in range, or undefined for anything else. */
function numbers(field: string, max: number): number[] | undefined {
  if (!/^\d+(,\d+)*$/.test(field)) return undefined;
  const values = field.split(",").map(Number);
  return values.every((value) => value <= max) ? values : undefined;
}

/** A cron expression in words, for the usual ones; undefined when only the expression says it exactly. */
export function cronWords(expression: string): string | undefined {
  const text = expression.trim().toLowerCase();
  const [minute = "", hour = "", day = "", month, weekday = "", ...extra] = (CRON_ALIASES[text] ?? text).split(/\s+/);
  if (month !== "*" || extra.length > 0) return undefined;
  const step = (field: string, max: number) => {
    const value = field === "*" ? 1 : Number(/^\*\/(\d+)$/.exec(field)?.[1]);
    // Every 7 minutes would start again at each full hour.
    return value >= 1 && max % value === 0 ? value : undefined;
  };
  const minutes = numbers(minute, 59);
  const everyDay = day === "*" && weekday === "*";
  if (everyDay && hour === "*") {
    const minuteStep = step(minute, 60);
    if (minuteStep !== undefined) return minuteStep === 1 ? "every minute" : `every ${minuteStep} minutes`;
    if (minutes)
      return minutes.length === 1 && minutes[0] === 0
        ? "every hour"
        : `every hour at ${and(minutes.map((value) => `:${String(value).padStart(2, "0")}`))}`;
    return undefined;
  }
  if (minutes?.length !== 1) return undefined;
  const at = `:${String(minutes[0]).padStart(2, "0")}`;
  const hours = numbers(hour, 23);
  if (!hours) {
    const hourStep = step(hour, 24);
    return everyDay && hourStep !== undefined ? `every ${hourStep} hours${at === ":00" ? "" : ` at ${at}`}` : undefined;
  }
  const times = and(hours.map((value) => `${String(value).padStart(2, "0")}${at}`));
  if (everyDay) return `every day at ${times}`;
  if (day === "*") {
    if (weekday === "1-5") return `weekdays at ${times}`;
    const days = numbers(weekday, 7);
    if (!days) return undefined;
    return [0, 6].every((value) => days.some((item) => item % 7 === value)) && days.length === 2
      ? `weekends at ${times}`
      : `every ${and(days.map((value) => WEEKDAYS[value] ?? ""))} at ${times}`;
  }
  const days = weekday === "*" ? numbers(day, 31) : undefined;
  return days ? `on day ${and(days.map(String))} of every month at ${times}` : undefined;
}
