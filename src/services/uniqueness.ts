import { prisma } from "@/db/client";
import { AppError } from "@/lib/errors";
import { fromJson, toJson } from "@/lib/json";
import { SIMILARITY_LIMIT, sharedPhrases, similarity } from "@/lib/similarity";
import { getSettings } from "./settings";

/**
 * Every email is written for one business.
 *
 * Two emails built from the same template read as a mail merge to the person
 * who gets them and as bulk mail to the filters that decide whether they get
 * them at all. So each email is compared with the others in the workspace,
 * with the deliberately shared lines (sign-off, offer, call to action, opt-out)
 * left out, and one that is mostly the same words as another is regenerated
 * at draft time and held back at approval.
 */

export type Uniqueness = {
  /** Highest similarity to another business's email, 0 to 1. */
  score: number;
  limit: number;
  comparedWith: number;
  similarTo: { messageId: string; businessName: string } | null;
  /** Three-word runs shared with that email: what a rewrite should avoid. */
  shared: string[];
  checkedAt: string;
};

/** Lines every email shares on purpose. They are not counted as sameness. */
export const FOLLOW_UP_SHARED_LINES = [
  "If now isn't the right time, no problem. Just let me know and I'll leave it there.",
];

export async function boilerplateFor(workspaceId: string): Promise<string[]> {
  const s = await getSettings(workspaceId);
  const companyLine = [s.senderCompany, s.senderWebsite].filter(Boolean).join(" · ");
  return [
    s.optOutLine,
    s.outreachCta,
    s.outreachOffer,
    s.senderIntro,
    s.senderName,
    companyLine,
    ...s.senderPostalAddress.split(/\r?\n/),
    ...FOLLOW_UP_SHARED_LINES,
  ]
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Statuses that mean the email went, or is about to. */
const OUTGOING = ["approved", "sending", "sent", "replied", "bounced"];

export async function measureUniqueness(
  workspaceId: string,
  input: {
    messageId?: string;
    prospectId: string;
    body: string;
    sequenceStep: number;
    /**
     * "outgoing" compares with what has been approved or sent: the gate.
     * "all" also counts other drafts, so two drafts written in the same batch
     * are told apart before anyone has to approve either.
     */
    against: "outgoing" | "all";
  },
): Promise<Uniqueness> {
  const others = await prisma.outreachMessage.findMany({
    where: {
      prospect: { workspaceId },
      prospectId: { not: input.prospectId },
      channel: "email",
      sequenceStep: input.sequenceStep,
      status: input.against === "outgoing" ? { in: OUTGOING } : { in: [...OUTGOING, "draft"] },
      ...(input.messageId ? { id: { not: input.messageId } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 300,
    select: { id: true, body: true, prospect: { select: { business: { select: { name: true } } } } },
  });

  const boilerplate = await boilerplateFor(workspaceId);
  let best: { score: number; other: (typeof others)[number] | null } = { score: 0, other: null };
  for (const other of others) {
    const score = similarity(input.body, other.body, boilerplate);
    if (score > best.score) best = { score, other };
  }

  return {
    score: Math.round(best.score * 100) / 100,
    limit: SIMILARITY_LIMIT,
    comparedWith: others.length,
    similarTo: best.other
      ? { messageId: best.other.id, businessName: best.other.prospect.business.name }
      : null,
    shared: best.other ? sharedPhrases(input.body, best.other.body, boilerplate) : [],
    checkedAt: new Date().toISOString(),
  };
}

export async function recordUniqueness(messageId: string, u: Uniqueness) {
  await prisma.outreachMessage.update({
    where: { id: messageId },
    data: { uniquenessJson: toJson(u) },
  });
}

export function readUniqueness(json: string | null): Uniqueness | null {
  return fromJson<Uniqueness | null>(json, null);
}

export const percent = (score: number) => Math.round(score * 100);

/**
 * The approval gate. An email that is mostly another business's email is not
 * written for this one, so it does not go until it is.
 */
export async function assertDistinctEnough(workspaceId: string, messageId: string): Promise<Uniqueness | null> {
  const m = await prisma.outreachMessage.findFirst({
    where: { id: messageId, prospect: { workspaceId } },
    select: { id: true, body: true, channel: true, prospectId: true, sequenceStep: true },
  });
  if (!m || m.channel !== "email") return null;
  const u = await measureUniqueness(workspaceId, {
    messageId: m.id,
    prospectId: m.prospectId,
    body: m.body,
    sequenceStep: m.sequenceStep,
    against: "outgoing",
  });
  await recordUniqueness(m.id, u);
  if (u.score > u.limit && u.similarTo) {
    throw new AppError({
      kind: "conflict",
      message: `This email is ${percent(u.score)}% the same as the one to ${u.similarTo.businessName}.`,
      remedy:
        "Every email should be written for one business. Regenerate it, or rewrite it around this practice's own problem, then approve.",
    });
  }
  return u;
}
