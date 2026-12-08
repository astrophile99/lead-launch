import { DEFAULT_SENDING_POLICY, WEEKDAY_LABEL, type SendingPolicy } from "@/config/sending";
import {
  addDaysToKey,
  isValidTimeZone,
  parseClock,
  weekdayOfKey,
  zonedDateKey,
  zonedMinuteOfDay,
  zonedTimeToUtc,
} from "./zoned-time";

/**
 * The sending rules as pure functions of a policy, a clock and a few counts.
 *
 * Nothing here reads the database or the time on its own, so every rule can be
 * tested at any date, including the ones (a daylight-saving change, the first
 * day after a pause) that would otherwise only be tested by waiting for them.
 */

/** Repairs a stored policy: anything missing or malformed takes the default. */
export function normalisePolicy(raw: Partial<SendingPolicy> | null | undefined): SendingPolicy {
  const p = { ...DEFAULT_SENDING_POLICY, ...(raw ?? {}) };
  const days = Array.isArray(p.days)
    ? [...new Set(p.days.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort()
    : DEFAULT_SENDING_POLICY.days;
  const start = parseClock(String(p.windowStart));
  const end = parseClock(String(p.windowEnd));
  const windowOk = start !== null && end !== null && end > start;
  const minGap = clampInt(p.minGapMinutes, 0, 240, DEFAULT_SENDING_POLICY.minGapMinutes);
  const maxGap = clampInt(p.maxGapMinutes, minGap, 480, Math.max(minGap, DEFAULT_SENDING_POLICY.maxGapMinutes));
  const schedule = (Array.isArray(p.schedule) ? p.schedule : DEFAULT_SENDING_POLICY.schedule)
    .filter((s) => s && /^\d{4}-\d{2}-\d{2}$/.test(String(s.from)))
    .map((s) => ({ from: String(s.from), cap: clampInt(s.cap, 0, 500, 0), note: s.note ? String(s.note).slice(0, 80) : undefined }))
    .sort((a, b) => a.from.localeCompare(b.from));

  return {
    timezone: isValidTimeZone(String(p.timezone)) ? String(p.timezone) : DEFAULT_SENDING_POLICY.timezone,
    days: days.length ? days : DEFAULT_SENDING_POLICY.days,
    windowStart: windowOk ? String(p.windowStart) : DEFAULT_SENDING_POLICY.windowStart,
    windowEnd: windowOk ? String(p.windowEnd) : DEFAULT_SENDING_POLICY.windowEnd,
    minGapMinutes: minGap,
    maxGapMinutes: maxGap,
    schedule,
    leadMultiplier: clampInt(p.leadMultiplier, 1, 5, DEFAULT_SENDING_POLICY.leadMultiplier),
  };
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** The ramp's cap for a calendar day, ignoring weekdays. 0 before the ramp starts. */
export function capForDate(policy: SendingPolicy, dateKey: string): { cap: number; note: string | null } {
  let current: { cap: number; note: string | null } = {
    cap: 0,
    note: policy.schedule[0] ? `Sending starts on ${policy.schedule[0].from}` : "No cap is set",
  };
  for (const step of policy.schedule) {
    if (step.from <= dateKey) current = { cap: step.cap, note: step.note ?? null };
    else break;
  }
  return current;
}

/** The cap for a day once weekdays are applied: 0 on a day email does not go out. */
export function effectiveCap(policy: SendingPolicy, dateKey: string): number {
  if (!policy.days.includes(weekdayOfKey(dateKey))) return 0;
  return capForDate(policy, dateKey).cap;
}

/** How many sends fit in one window at the minimum gap. */
export function windowCapacity(policy: SendingPolicy): number {
  const start = parseClock(policy.windowStart) ?? 0;
  const end = parseClock(policy.windowEnd) ?? 0;
  const minutes = Math.max(0, end - start);
  if (minutes === 0) return 0;
  if (policy.minGapMinutes <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor((minutes - 1) / policy.minGapMinutes) + 1;
}

/** How many sends fit in one window at the average of the paced gaps. */
export function windowCapacityPaced(policy: SendingPolicy): number {
  const start = parseClock(policy.windowStart) ?? 0;
  const end = parseClock(policy.windowEnd) ?? 0;
  const minutes = Math.max(0, end - start);
  const avg = (policy.minGapMinutes + policy.maxGapMinutes) / 2;
  if (minutes === 0) return 0;
  if (avg <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor((minutes - 1) / avg) + 1;
}

export type SendingDay = {
  dateKey: string;
  cap: number;
  note: string | null;
  opensAt: Date;
  closesAt: Date;
};

/**
 * The next day with a non-zero cap whose window has not closed yet, starting
 * today. Searches a year ahead; null means the policy never sends again.
 */
export function nextSendingDay(policy: SendingPolicy, now: Date): SendingDay | null {
  const today = zonedDateKey(now, policy.timezone);
  for (let i = 0; i < 366; i++) {
    const key = addDaysToKey(today, i);
    const cap = effectiveCap(policy, key);
    if (cap <= 0) continue;
    const closesAt = zonedTimeToUtc(key, policy.windowEnd, policy.timezone);
    if (closesAt.getTime() <= now.getTime()) continue;
    return {
      dateKey: key,
      cap,
      note: capForDate(policy, key).note,
      opensAt: zonedTimeToUtc(key, policy.windowStart, policy.timezone),
      closesAt,
    };
  }
  return null;
}

export type SendCounts = {
  /** Emails that left today (policy timezone), plus any mid-send. */
  sentToday: number;
  /** Most recent send of any email, for the gap. */
  lastSentAt: Date | null;
  /** Emails sent in the last 60 minutes. */
  sentLastHour: number;
  /** Absolute ceiling per hour from server config, or null for none. */
  hourlyLimit: number | null;
};

export type SendBlock =
  | "not-sending-day"
  | "outside-window"
  | "cap-reached"
  | "too-soon"
  | "hourly-limit";

export type SendDecision =
  | { ok: true; cap: number; remaining: number }
  | {
      ok: false;
      code: SendBlock;
      reason: string;
      /** When a send could next be allowed, where that is knowable. */
      nextAllowedAt: Date | null;
      cap: number;
      remaining: number;
    };

const timeIn = (d: Date, tz: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

/** "Europe/London" → "London". */
export const zoneLabel = (tz: string) => (tz.split("/").pop() ?? tz).replace(/_/g, " ");

const dayIn = (d: Date, tz: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(d);

/**
 * Whether one more email may go out now, and if not, why and until when.
 *
 * The order of the checks is the order a person would want to hear them: a
 * day that sends nothing says so before "the window is closed", and a reached
 * cap says so before "wait five minutes".
 */
export function evaluateSend(policy: SendingPolicy, now: Date, counts: SendCounts): SendDecision {
  const tz = policy.timezone;
  const today = zonedDateKey(now, tz);
  const cap = effectiveCap(policy, today);
  const remaining = Math.max(0, cap - counts.sentToday);
  const next = () => nextSendingDay(policy, new Date(zonedTimeToUtc(addDaysToKey(today, 1), "00:00", tz).getTime()));

  if (cap <= 0) {
    const n = nextSendingDay(policy, now);
    const ramp = capForDate(policy, today);
    const why = !policy.days.includes(weekdayOfKey(today))
      ? `${WEEKDAY_LABEL[weekdayOfKey(today)]} is not a sending day (${policy.days.map((d) => WEEKDAY_LABEL[d]).join(", ")} only).`
      : ramp.note
        ? `Today's cap is 0: ${ramp.note.toLowerCase()}.`
        : "Today's cap is 0.";
    return {
      ok: false,
      code: "not-sending-day",
      reason: n ? `${why} Next window: ${dayIn(n.opensAt, tz)}, ${timeIn(n.opensAt, tz)}.` : why,
      nextAllowedAt: n?.opensAt ?? null,
      cap,
      remaining,
    };
  }

  if (counts.sentToday >= cap) {
    const n = next();
    return {
      ok: false,
      code: "cap-reached",
      reason: `Today's cap of ${cap} is reached (${counts.sentToday} sent).${n ? ` Next window: ${dayIn(n.opensAt, tz)}, ${timeIn(n.opensAt, tz)}, cap ${n.cap}.` : ""}`,
      nextAllowedAt: n?.opensAt ?? null,
      cap,
      remaining: 0,
    };
  }

  const minute = zonedMinuteOfDay(now, tz);
  const start = parseClock(policy.windowStart) ?? 0;
  const end = parseClock(policy.windowEnd) ?? 0;
  if (minute < start) {
    const opensAt = zonedTimeToUtc(today, policy.windowStart, tz);
    return {
      ok: false,
      code: "outside-window",
      reason: `Today's window opens at ${policy.windowStart} ${zoneLabel(tz)} time.`,
      nextAllowedAt: opensAt,
      cap,
      remaining,
    };
  }
  if (minute >= end) {
    const n = next();
    return {
      ok: false,
      code: "outside-window",
      reason: `Today's window closed at ${policy.windowEnd}. ${remaining} of ${cap} left unsent.${n ? ` Next window: ${dayIn(n.opensAt, tz)}, ${timeIn(n.opensAt, tz)}.` : ""}`,
      nextAllowedAt: n?.opensAt ?? null,
      cap,
      remaining,
    };
  }

  if (counts.hourlyLimit !== null && counts.sentLastHour >= counts.hourlyLimit) {
    return {
      ok: false,
      code: "hourly-limit",
      reason: `The server allows ${counts.hourlyLimit} emails an hour (OUTREACH_RATE_LIMIT_PER_HOUR), and that many went in the last hour.`,
      nextAllowedAt: new Date(now.getTime() + 10 * 60_000),
      cap,
      remaining,
    };
  }

  if (counts.lastSentAt && policy.minGapMinutes > 0) {
    const allowedAt = new Date(counts.lastSentAt.getTime() + policy.minGapMinutes * 60_000);
    if (allowedAt.getTime() > now.getTime()) {
      return {
        ok: false,
        code: "too-soon",
        reason: `The last email went at ${timeIn(counts.lastSentAt, tz)}. Sends are at least ${policy.minGapMinutes} minutes apart, so the next is allowed at ${timeIn(allowedAt, tz)}.`,
        nextAllowedAt: allowedAt,
        cap,
        remaining,
      };
    }
  }

  return { ok: true, cap, remaining };
}

/** A random wait between the policy's gaps, for the paced bulk send. */
export function pacedGapMs(policy: SendingPolicy, random: () => number = Math.random): number {
  const min = policy.minGapMinutes * 60_000;
  const max = policy.maxGapMinutes * 60_000;
  return Math.round(min + (max - min) * random());
}
