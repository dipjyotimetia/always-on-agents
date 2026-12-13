/**
 * Five-field cron expressions (minute hour day-of-month month day-of-week),
 * evaluated in the process time zone (set TZ for the service).
 * Supports *, numbers, ranges (1-5), steps (*\/15, 0-30/10) and lists (1,15).
 * Day-of-week 0 and 7 are Sunday. As in classic cron, when both day fields are
 * restricted a day matches if either one does.
 */
export type CronSpec = {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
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
    const match = part.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!match) throw new Error(`invalid cron field: ${field}`);
    const [, startRaw, endRaw, stepRaw] = match;
    const start = startRaw === "*" ? min : Number(startRaw);
    const end = startRaw === "*" ? max : endRaw !== undefined ? Number(endRaw) : stepRaw ? max : start;
    const step = stepRaw ? Number(stepRaw) : 1;
    if (start < min || end > max || start > end || step < 1) throw new Error(`cron field out of range: ${field}`);
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression: string): CronSpec {
  const normalized = ALIASES[expression.trim().toLowerCase()] ?? expression.trim();
  const [minute, hour, day, month, weekday, ...extra] = normalized.split(/\s+/);
  if (minute === undefined || hour === undefined || day === undefined || month === undefined ||
      weekday === undefined || extra.length > 0) {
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
    dayRestricted: day !== "*",
    weekdayRestricted: weekday !== "*",
  };
}

function dayMatches(spec: CronSpec, date: Date): boolean {
  const dom = spec.days.has(date.getDate());
  const dow = spec.weekdays.has(date.getDay());
  if (spec.dayRestricted && spec.weekdayRestricted) return dom || dow;
  if (spec.dayRestricted) return dom;
  if (spec.weekdayRestricted) return dow;
  return true;
}

/** The first matching minute strictly after `after`. */
export function nextCronTime(expression: string | CronSpec, after: Date): Date {
  const spec = typeof expression === "string" ? parseCron(expression) : expression;
  const date = new Date(after.getTime());
  date.setSeconds(0, 0);
  date.setMinutes(date.getMinutes() + 1);
  const limit = after.getTime() + 5 * 366 * 86_400_000;
  while (date.getTime() <= limit) {
    if (!spec.months.has(date.getMonth() + 1)) {
      date.setMonth(date.getMonth() + 1, 1);
      date.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(spec, date)) {
      date.setDate(date.getDate() + 1);
      date.setHours(0, 0, 0, 0);
      continue;
    }
    // Hours and minutes step in absolute time, so a DST change can neither
    // skip a valid time nor send the search backwards.
    if (!spec.hours.has(date.getHours())) {
      date.setTime(date.getTime() + (60 - date.getMinutes()) * 60_000);
      continue;
    }
    if (!spec.minutes.has(date.getMinutes())) {
      date.setTime(date.getTime() + 60_000);
      continue;
    }
    return date;
  }
  throw new Error("cron expression never matches");
}
