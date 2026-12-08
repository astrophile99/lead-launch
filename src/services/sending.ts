import { appConfig } from "@/config/app";
import { WEEKDAY_LABEL, type SendingPolicy } from "@/config/sending";
import { prisma } from "@/db/client";
import { AppError } from "@/lib/errors";
import {
  capForDate,
  effectiveCap,
  evaluateSend,
  nextSendingDay,
  normalisePolicy,
  windowCapacity,
  windowCapacityPaced,
  zoneLabel,
  type SendCounts,
  type SendDecision,
} from "@/lib/sending-policy";
import { zonedDateKey, zonedTimeToUtc } from "@/lib/zoned-time";
import { getSettings } from "./settings";

/**
 * The daily cap, the window and the gap, applied to real sends.
 *
 * Only email that the app itself transmits is counted and limited. A message
 * copied out and sent by hand never passes through here, and research,
 * discovery and drafting are not limited at all: the cap is about what a new
 * mailbox can send without looking like a spammer, not about how much
 * preparation is allowed.
 */

export async function getSendingPolicy(workspaceId: string): Promise<SendingPolicy> {
  const settings = await getSettings(workspaceId);
  return normalisePolicy(settings.sendingPolicy);
}

type Counts = SendCounts & { inFlight: number };

async function sendCounts(
  workspaceId: string,
  policy: SendingPolicy,
  now: Date,
  excludeMessageId?: string,
): Promise<Counts> {
  const dayStart = zonedTimeToUtc(zonedDateKey(now, policy.timezone), "00:00", policy.timezone);
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const scope = {
    prospect: { workspaceId },
    channel: "email",
    ...(excludeMessageId ? { id: { not: excludeMessageId } } : {}),
  };

  const [sentToday, inFlight, last, lastHour] = await Promise.all([
    prisma.outreachMessage.count({ where: { ...scope, sentAt: { gte: dayStart } } }),
    // Mid-send counts against the cap: it is about to be a sent email, and
    // two sends racing for the last slot must not both win it.
    prisma.outreachMessage.count({ where: { ...scope, status: "sending" } }),
    prisma.outreachMessage.findFirst({
      where: { ...scope, sentAt: { not: null } },
      orderBy: { sentAt: "desc" },
      select: { sentAt: true },
    }),
    prisma.outreachMessage.count({ where: { ...scope, sentAt: { gte: hourAgo } } }),
  ]);

  const hourly = appConfig.outreach.rateLimitPerHour;
  return {
    sentToday: sentToday + inFlight,
    inFlight,
    lastSentAt: last?.sentAt ?? null,
    sentLastHour: lastHour + inFlight,
    hourlyLimit: hourly > 0 ? hourly : null,
  };
}

export type SendingStatus = {
  timezone: string;
  zone: string;
  today: string;
  /** Weekday names the policy sends on, e.g. ["Tue", "Wed", "Thu"]. */
  days: string[];
  windowStart: string;
  windowEnd: string;
  minGapMinutes: number;
  maxGapMinutes: number;
  cap: number;
  capNote: string | null;
  sentToday: number;
  remaining: number;
  canSendNow: boolean;
  /** Why not, in words; null when a send is allowed. */
  blockedReason: string | null;
  blockedCode: string | null;
  nextAllowedAt: string | null;
  lastSentAt: string | null;
  /** The next day with a window still to come (today, if its window is ahead). */
  nextDay: { date: string; cap: number; note: string | null; opensAt: string; closesAt: string } | null;
  /** Set when the cap cannot fit in the window at the configured gaps. */
  capacityWarning: string | null;
  leadMultiplier: number;
};

/** Everything the Outreach header needs to say about sending today. */
export async function sendingStatus(workspaceId: string, now = new Date()): Promise<SendingStatus> {
  const policy = await getSendingPolicy(workspaceId);
  const counts = await sendCounts(workspaceId, policy, now);
  const decision = evaluateSend(policy, now, counts);
  return describe(policy, now, counts, decision);
}

function describe(
  policy: SendingPolicy,
  now: Date,
  counts: Counts,
  decision: SendDecision,
): SendingStatus {
  const today = zonedDateKey(now, policy.timezone);
  const cap = effectiveCap(policy, today);
  const next = nextSendingDay(policy, now);
  const capacity = windowCapacity(policy);
  const paced = windowCapacityPaced(policy);
  const biggest = Math.max(cap, next?.cap ?? 0);

  let capacityWarning: string | null = null;
  if (biggest > capacity) {
    capacityWarning = `A cap of ${biggest} does not fit a ${policy.windowStart}-${policy.windowEnd} window: at least ${policy.minGapMinutes} minutes apart, only ${capacity} can go. Widen the window or lower the cap in Settings.`;
  } else if (biggest > paced) {
    capacityWarning = `At the paced ${policy.minGapMinutes}-${policy.maxGapMinutes} minute gaps, about ${paced} fit in the ${policy.windowStart}-${policy.windowEnd} window, fewer than the cap of ${biggest}.`;
  }

  return {
    timezone: policy.timezone,
    zone: zoneLabel(policy.timezone),
    today,
    days: policy.days.map((d) => WEEKDAY_LABEL[d]),
    windowStart: policy.windowStart,
    windowEnd: policy.windowEnd,
    minGapMinutes: policy.minGapMinutes,
    maxGapMinutes: policy.maxGapMinutes,
    cap,
    capNote: capForDate(policy, today).note,
    sentToday: counts.sentToday,
    remaining: Math.max(0, cap - counts.sentToday),
    canSendNow: decision.ok,
    blockedReason: decision.ok ? null : decision.reason,
    blockedCode: decision.ok ? null : decision.code,
    nextAllowedAt: decision.ok ? null : (decision.nextAllowedAt?.toISOString() ?? null),
    lastSentAt: counts.lastSentAt?.toISOString() ?? null,
    nextDay: next
      ? {
          date: next.dateKey,
          cap: next.cap,
          note: next.note,
          opensAt: next.opensAt.toISOString(),
          closesAt: next.closesAt.toISOString(),
        }
      : null,
    capacityWarning,
    leadMultiplier: policy.leadMultiplier,
  };
}

const REMEDY: Record<string, string> = {
  "not-sending-day":
    "Leave it approved; it can go in the next window. The days and the warm-up ramp are in Settings → Sending.",
  "outside-window":
    "Leave it approved and send it in the window. Email that lands at 9am is read; email that lands at 9pm is buried.",
  "cap-reached":
    "Leave the rest approved for the next window. Going over the ramp is how a new mailbox ends up in spam.",
  "too-soon": "Wait for the gap, or use Send approved, which paces the sends for you.",
  "hourly-limit": "Wait a few minutes. The ceiling is OUTREACH_RATE_LIMIT_PER_HOUR on the server.",
};

/**
 * Refuses an email send the policy does not allow right now.
 *
 * Called by `sendApproved` after it has claimed the message (status
 * "sending"), with that message excluded from the counts, so two sends racing
 * for the last slot see each other and the loser stands down.
 */
export async function assertCanSendEmail(
  workspaceId: string,
  claimedMessageId: string,
  now = new Date(),
): Promise<void> {
  const policy = await getSendingPolicy(workspaceId);
  const counts = await sendCounts(workspaceId, policy, now, claimedMessageId);
  const decision = evaluateSend(policy, now, counts);
  if (decision.ok) {
    if (counts.inFlight > 0) {
      throw new AppError({
        kind: "conflict",
        message: "Another email is being sent right now.",
        remedy: "Sends go one at a time. Try again in a minute.",
        retryable: true,
      });
    }
    return;
  }
  throw new AppError({
    kind: "rate-limited",
    message: decision.reason,
    remedy: REMEDY[decision.code] ?? "Leave it approved and send it later.",
    retryable: false,
    detail: decision.nextAllowedAt?.toISOString(),
  });
}
