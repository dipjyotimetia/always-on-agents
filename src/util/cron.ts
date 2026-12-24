/**
 * Five-field cron expressions (minute hour day-of-month month day-of-week),
 * evaluated in the process time zone (set TZ for the service).
 * Supports *, numbers, ranges (1-5), steps (*\/15, 0-30/10) and lists (1,15).
 * Day-of-week 0 and 7 are Sunday. As in classic cron, a day matches if either day
 * field does when both are restricted, and must match both when one starts with *.
 *
 * Clock changes follow Vixie cron. With * in the hour field a job keeps its pace
 * in real time. With set hours it runs once when an hour repeats, and right after
 * the gap when its time is skipped.
 */
export type CronSpec = {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
  /** Runs at set hours, rather than every hour or every few hours. */
  hourRestricted: boolean;
};

const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = part.match(/^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
    if (!match) throw new Error(`invalid cron field: ${field}`);
    const [, startRaw, endRaw, stepRaw] = match;
    const start = startRaw === undefined ? min : Number(startRaw);
    const end = startRaw === undefined ? max : endRaw !== undefined ? Number(endRaw) : stepRaw ? max : start;
    const step = stepRaw ? Number(stepRaw) : 1;
    if (start < min || end > max || start > end || step < 1) throw new Error(`cron field out of range: ${field}`);
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression: string): CronSpec {
  const normalized = ALIASES[expression.trim().toLowerCase()] ?? expression.trim();
  const [minute, hour, day, month, weekday, ...extra] = normalized.split(/\s+/);
  if (
    minute === undefined ||
    hour === undefined ||
    day === undefined ||
    month === undefined ||
    weekday === undefined ||
    extra.length > 0
  ) {
    throw new Error("cron expression needs 5 fields: minute hour day month weekday");
  }
  const weekdays = parseField(weekday, 0, 7);
  if (weekdays.has(7)) weekdays.add(0);
  return {
    minutes: parseField(minute, 0, 59),
    hours: parseField(hour, 0, 23),
    days: parseField(day, 1, 31),
    months: parseField(month, 1, 12),
    weekdays,
    dayRestricted: !day.startsWith("*"),
    weekdayRestricted: !weekday.startsWith("*"),
    hourRestricted: !hour.startsWith("*"),
  };
}

const MINUTE_MS = 60_000;

/** Local time at an instant, held in a Date's UTC fields so that it can be stepped without clock changes. */
function wallTime(at: number): Date {
  return new Date(at - new Date(at).getTimezoneOffset() * MINUTE_MS);
}

function dayMatches(spec: CronSpec, wall: Date): boolean {
  const dom = spec.days.has(wall.getUTCDate());
  const dow = spec.weekdays.has(wall.getUTCDay());
  return spec.dayRestricted && spec.weekdayRestricted ? dom || dow : dom && dow;
}

function matches(spec: CronSpec, wall: Date): boolean {
  return (
    spec.months.has(wall.getUTCMonth() + 1) &&
    dayMatches(spec, wall) &&
    spec.hours.has(wall.getUTCHours()) &&
    spec.minutes.has(wall.getUTCMinutes())
  );
}

/** The clock jumped forward to `at`, over a local time that matches. */
function matchesInGap(spec: CronSpec, at: number, wall: Date): boolean {
  const gap = new Date(at - MINUTE_MS).getTimezoneOffset() - new Date(at).getTimezoneOffset();
  for (let back = 1; back <= gap; back++) {
    if (matches(spec, new Date(wall.getTime() - back * MINUTE_MS))) return true;
  }
  return false;
}

/** The clock went back, and this local time has already been. */
function isRepeated(at: number): boolean {
  const date = new Date(at);
  const offset = date.getTimezoneOffset();
  // Clocks go back by at most an hour, so the change is at most an hour ago.
  const back = offset - new Date(at - 60 * MINUTE_MS).getTimezoneOffset();
  return back > 0 && new Date(at - back * MINUTE_MS).getTimezoneOffset() === offset - back;
}

/** The first matching minute strictly after `after`. */
export function nextCronTime(expression: string | CronSpec, after: Date): Date {
  const spec = typeof expression === "string" ? parseCron(expression) : expression;
  const limit = after.getTime() + 5 * 366 * 86_400_000;
  // The search moves in real time: local setters can land on the first of two equal
  // local times, which is before `after`.
  let at = (Math.floor(after.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
  while (at <= limit) {
    const wall = wallTime(at);
    if (spec.hourRestricted && matchesInGap(spec, at, wall)) return new Date(at);
    if (!spec.months.has(wall.getUTCMonth() + 1)) {
      at = new Date(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 1).getTime();
    } else if (!dayMatches(spec, wall)) {
      at = new Date(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + 1).getTime();
    } else if (!spec.hours.has(wall.getUTCHours())) {
      const nextHour = at + (60 - wall.getUTCMinutes()) * MINUTE_MS;
      // Not past a clock change inside the hour, as on the Chatham Islands: matchesInGap looks at that very minute.
      const changes = new Date(nextHour).getTimezoneOffset() !== new Date(at).getTimezoneOffset();
      at = changes ? at + MINUTE_MS : nextHour;
    } else if (!spec.minutes.has(wall.getUTCMinutes()) || (spec.hourRestricted && isRepeated(at))) {
      at += MINUTE_MS;
    } else {
      return new Date(at);
    }
  }
  throw new Error("cron expression never matches");
}
