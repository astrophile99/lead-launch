/**
 * When email may leave, and how much of it.
 *
 * Client-safe: the Settings form and the Outreach header read these too.
 *
 * The cap counts sends and nothing else. Discovery, research, audits and
 * drafting are not limited by it: preparing twice as many leads as there are
 * sends is the point, so there is a real choice of whom to write to.
 *
 * A new domain and mailbox earn their reputation slowly. Mailbox providers
 * judge a sender by volume against history, so the cap ramps up on a schedule
 * rather than being one number, and a burst from a quiet mailbox is exactly
 * what a spam filter looks for. The default ramp is the one agreed for the
 * studio's Zoho mailbox on 7 Dec 2026.
 */

export type CapStep = {
  /** First day this cap applies, YYYY-MM-DD in the policy's timezone. */
  from: string;
  /** Emails per day from that date until the next step. 0 pauses sending. */
  cap: number;
  /** Why, shown beside the number. */
  note?: string;
};

export type SendingPolicy = {
  /** The recipients' clock. Windows and "today" are read in this zone. */
  timezone: string;
  /** ISO weekdays on which email may go out: 1 = Monday ... 7 = Sunday. */
  days: number[];
  /** Window start and end, "HH:MM" in `timezone`. A send must start inside it. */
  windowStart: string;
  windowEnd: string;
  /** The server refuses a send sooner than this after the last one. */
  minGapMinutes: number;
  /** The paced bulk send waits a random gap between min and max. */
  maxGapMinutes: number;
  /** The warm-up ramp, oldest first. Before the first step nothing is sent. */
  schedule: CapStep[];
  /** How many prepared leads to keep per send left today. */
  leadMultiplier: number;
};

export const DEFAULT_SENDING_POLICY: SendingPolicy = {
  timezone: "Europe/London",
  days: [2, 3, 4],
  windowStart: "09:00",
  windowEnd: "10:00",
  minGapMinutes: 5,
  maxGapMinutes: 10,
  schedule: [
    { from: "2026-12-08", cap: 7, note: "First batch" },
    { from: "2026-12-09", cap: 4, note: "Second batch" },
    { from: "2026-12-10", cap: 10, note: "New batches and follow-ups" },
    { from: "2026-12-21", cap: 0, note: "Christmas pause" },
    { from: "2027-01-04", cap: 15, note: "Restart" },
    { from: "2027-01-12", cap: 20, note: "Full pace, if nothing bounces" },
  ],
  leadMultiplier: 2,
};

export const WEEKDAY_LABEL: Record<number, string> = {
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
  7: "Sun",
};

/** A follow-up is due this many working days after the first email. */
export const FOLLOW_UP_WORKING_DAYS = 4;
