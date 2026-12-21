/** Formatters shared by every view. Pure; `now` is a parameter so tests are stable. */

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

export function dur(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

/** "5m ago" or "in 3h"; empty for a missing or unreadable time. */
export function ago(value: string | null | undefined, now: number = Date.now()): string {
  if (!value) return "";
  const at = Date.parse(value);
  if (Number.isNaN(at)) return String(value);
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
    ? String(value)
    : at.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function count(value: number | null | undefined): string {
  return Number(value ?? 0).toLocaleString("en-US");
}

/** 1234 -> 1.2k, 2500000 -> 2.5M. */
export function tokens(value: number | null | undefined): string {
  const v = Number(value ?? 0);
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

/** Three decimals under a dollar, two above. */
export function usd(value: number | null | undefined): string {
  const v = Number(value ?? 0);
  return `$${v.toFixed(Math.abs(v) < 1 ? 3 : 2)}`;
}

/** Wallet amounts keep sub-cent precision. */
export function usdExact(value: number | null | undefined): string {
  const v = Number(value ?? 0);
  return v !== 0 && Math.abs(v) < 0.01 ? `$${v.toFixed(6)}` : usd(v);
}

export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value < 1024 ** 4) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  return `${(value / 1024 ** 4).toFixed(1)} TB`;
}

/** Pretty-print JSON given as a value or as JSON text; other text is returned as is. */
export function prettyJson(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value, null, 2) ?? "";
  try {
    return JSON.stringify(JSON.parse(value), null, 2) ?? value;
  } catch {
    return value;
  }
}

/** Status words to badge tones. Status is never shown by colour alone: badges carry the word. */
export function tone(status: string | null | undefined): Tone {
  const s = String(status ?? "");
  if (["done", "sent", "executed", "executed_approval", "active", "notified", "approved", "completed", "allow", "accepted", "used", "verified", "user"].includes(s)) return "ok";
  if (["pending", "running", "sending", "deferred", "ask", "uncertain", "paused", "requested", "reopened", "inferred_untrusted"].includes(s)) return "warn";
  if (["failed", "failed_approval", "dead", "denied", "expired", "error", "cancelled", "deny", "aborted", "declined", "abandoned"].includes(s)) return "bad";
  return "neutral";
}

/** "1 turn", "3 turns". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

export function label(status: string | null | undefined): string {
  return String(status ?? "").replaceAll("_", " ");
}

/** "every 1h" for a routine or timer interval, or its cron. */
export function schedule(cron: string | null, everySeconds: number | null): string {
  if (cron) return cron;
  return everySeconds ? `every ${dur(everySeconds)}` : "once";
}
