/**
 * Wall-clock time in a named timezone, without a date library.
 *
 * Sending windows are stated in the recipients' time ("9-10am UK") while the
 * server runs in UTC and the operator sits in India. Every comparison here goes
 * through Intl, which knows the daylight-saving rules, rather than through a
 * fixed offset that would be an hour wrong for half the year.
 */

export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** ISO weekday: 1 = Monday ... 7 = Sunday. */
  weekday: number;
};

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** True when the runtime knows this IANA zone name. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS[parts.weekday] ?? 1,
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The calendar date in that zone, as YYYY-MM-DD. */
export function zonedDateKey(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Minutes since local midnight in that zone. */
export function zonedMinuteOfDay(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  return p.hour * 60 + p.minute;
}

/** "HH:MM" to minutes since midnight. Returns null for anything malformed. */
export function parseClock(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** How far the zone is ahead of UTC at that instant, in milliseconds. */
function offsetAt(instant: number, timeZone: string): number {
  const p = zonedParts(new Date(instant), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The instant at which the zone's clock reads `clock` on `dateKey`.
 *
 * Done by guessing with the offset at that moment and correcting once, which
 * settles on the right answer on both sides of a daylight-saving change.
 */
export function zonedTimeToUtc(dateKey: string, clock: string, timeZone: string): Date {
  const [y, mo, d] = dateKey.split("-").map(Number);
  const minutes = parseClock(clock) ?? 0;
  const wall = Date.UTC(y, mo - 1, d, Math.floor(minutes / 60), minutes % 60);
  const first = wall - offsetAt(wall, timeZone);
  const second = wall - offsetAt(first, timeZone);
  return new Date(second);
}

/** Adds whole days to a YYYY-MM-DD key, by the calendar. */
export function addDaysToKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** ISO weekday of a YYYY-MM-DD key: 1 = Monday ... 7 = Sunday. */
export function weekdayOfKey(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number);
  const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return js === 0 ? 7 : js;
}

/**
 * The instant `n` working days (Monday to Friday) before `date`, at the same
 * time of day. "Four working days" from a Tuesday afternoon is the previous
 * Wednesday afternoon, not the previous Friday.
 */
export function workingDaysBefore(date: Date, n: number, timeZone: string): Date {
  let key = zonedDateKey(date, timeZone);
  let left = n;
  while (left > 0) {
    key = addDaysToKey(key, -1);
    if (weekdayOfKey(key) <= 5) left -= 1;
  }
  const p = zonedParts(date, timeZone);
  return zonedTimeToUtc(key, `${pad(p.hour)}:${pad(p.minute)}`, timeZone);
}

/** The date key `n` working days after `dateKey`. */
export function addWorkingDays(dateKey: string, n: number): string {
  let key = dateKey;
  let left = n;
  while (left > 0) {
    key = addDaysToKey(key, 1);
    if (weekdayOfKey(key) <= 5) left -= 1;
  }
  return key;
}
