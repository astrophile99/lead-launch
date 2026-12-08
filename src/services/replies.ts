import { capabilities } from "@/config/app";
import { prisma } from "@/db/client";
import { AppError } from "@/lib/errors";
import { fetchInboxSince, type InboundMail } from "@/providers/messaging/imap-inbox";
import { logActivity, notify } from "./activity";
import { recordOptOut } from "./optouts";
import { optOut, recordReply } from "./outreach";
import { recordUsage } from "./provider-usage";
import { getSettings, updateSettings } from "./settings";

/**
 * Finds replies and bounces to sent outreach in the mailbox's inbox.
 *
 * Runs when someone presses "Check for replies": never on a timer, never on a
 * page render. A match is made on the headers first - a reply quotes the
 * Message-ID it answers, and a bounce quotes the one that failed - and only
 * then, for a mail client that drops those headers, on the sender's address.
 *
 * What a reply means is decided conservatively:
 *   - an out-of-office is recorded, and changes nothing;
 *   - a bounce marks the email bounced, so nobody is told it arrived;
 *   - "no thanks" (the words every email invites) is honoured at once: the
 *     address is opted out and any waiting drafts are withdrawn;
 *   - anything else is a reply, and the prospect moves to "responded".
 */

const OPT_OUT =
  /\b(no,? thanks?|no thank you|not interested|unsubscribe|remove (me|us)|stop (emailing|contacting)|(don'?t|do not) (email|contact|message)|take (me|us) off)\b/i;

/** Free mailbox domains: a shared domain is not evidence of the same business. */
const FREEMAIL =
  /^(gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|icloud|me|mac|aol|gmx|mail|protonmail|proton|btinternet|sky|virginmedia|talktalk|zoho|rediffmail)\./i;

export type ReplyCheck = {
  since: string;
  scanned: number;
  replies: number;
  optOuts: number;
  bounces: number;
  autoReplies: number;
  /** Inbound mail that matched no sent outreach (newsletters, other business). */
  unmatched: number;
};

export function isOptOutText(text: string): boolean {
  // Only the first lines: a long reply that quotes our own opt-out line
  // further down is not a refusal.
  return OPT_OUT.test(text.split("\n").slice(0, 6).join("\n"));
}

type SentRow = {
  id: string;
  prospectId: string;
  externalId: string | null;
  recipient: string | null;
};

/** Pure: which sent email an inbound message belongs to, if any. Exported for tests. */
export function matchInbound(mail: InboundMail, sent: SentRow[]): SentRow | null {
  const byId = new Map<string, SentRow>();
  const byAddress = new Map<string, SentRow>();
  const byDomain = new Map<string, SentRow>();
  // Newest first, so an address that was written to twice matches the latest.
  for (const m of sent) {
    if (m.externalId) byId.set(m.externalId, m);
    const address = m.recipient?.toLowerCase();
    if (address) {
      if (!byAddress.has(address)) byAddress.set(address, m);
      const domain = address.split("@")[1];
      if (domain && !FREEMAIL.test(domain) && !byDomain.has(domain)) byDomain.set(domain, m);
    }
  }

  for (const id of [mail.inReplyTo, ...mail.references]) {
    const hit = id ? byId.get(id) : undefined;
    if (hit) return hit;
  }
  if (mail.isBounce) {
    for (const id of mail.quotedIds) {
      const hit = byId.get(id);
      if (hit) return hit;
    }
    for (const a of mail.failedRecipients) {
      const hit = byAddress.get(a.toLowerCase());
      if (hit) return hit;
    }
    return null;
  }
  if (mail.fromAddress) {
    const from = mail.fromAddress.toLowerCase();
    const exact = byAddress.get(from);
    if (exact) return exact;
    const domain = from.split("@")[1];
    if (domain && !FREEMAIL.test(domain)) return byDomain.get(domain) ?? null;
  }
  return null;
}

export async function checkReplies(workspaceId: string, now = new Date()): Promise<ReplyCheck> {
  if (!capabilities.hasImap) {
    throw new AppError({
      kind: "not-configured",
      message: "Reply detection is not connected.",
      remedy:
        "Set IMAP_HOST (Zoho India: imappro.zoho.in) on the server, or mark replies by hand from the queue.",
    });
  }

  const settings = await getSettings(workspaceId);
  const last = settings.repliesCheckedAt ? new Date(settings.repliesCheckedAt) : null;
  // IMAP's SINCE is by calendar day, so look back a day past the last check.
  // Never more than 45 days: older replies to cold email are not news.
  const floor = new Date(now.getTime() - 45 * 86_400_000);
  const since = last && last > floor ? new Date(last.getTime() - 86_400_000) : floor;

  const sent = await prisma.outreachMessage.findMany({
    where: { prospect: { workspaceId }, channel: "email", sentAt: { not: null } },
    orderBy: { sentAt: "desc" },
    select: {
      id: true,
      prospectId: true,
      externalId: true,
      recipient: true,
      status: true,
      events: { where: { type: { in: ["replied", "bounced", "auto-replied"] } }, select: { detail: true } },
    },
  });

  const result: ReplyCheck = {
    since: since.toISOString(),
    scanned: 0,
    replies: 0,
    optOuts: 0,
    bounces: 0,
    autoReplies: 0,
    unmatched: 0,
  };

  if (sent.length === 0) {
    await updateSettings(workspaceId, { repliesCheckedAt: now.toISOString() });
    return result;
  }

  // Inbound messages already recorded, so a second check adds nothing twice.
  const recorded = new Set<string>();
  for (const m of sent) {
    for (const e of m.events) {
      const tag = /\[inbound ([^\]]+)\]/.exec(e.detail ?? "");
      if (tag) recorded.add(tag[1]);
    }
  }

  const mails = await fetchInboxSince(since);
  await recordUsage(workspaceId, "imap", { requests: 1 });
  result.scanned = mails.length;

  for (const mail of mails) {
    const key = mail.messageId ?? `uid-${mail.uid}`;
    if (recorded.has(key)) continue;

    const match = matchInbound(mail, sent);
    if (!match) {
      result.unmatched += 1;
      continue;
    }
    recorded.add(key);
    const tag = `[inbound ${key}]`;

    if (mail.isBounce) {
      await prisma.outreachMessage.update({
        where: { id: match.id },
        data: {
          status: "bounced",
          failureReason: `Bounced${mail.failedRecipients.length ? ` for ${mail.failedRecipients.join(", ")}` : ""}: the recipient's server returned it. The address does not take mail.`,
        },
      });
      await prisma.outreachEvent.create({
        data: { messageId: match.id, type: "bounced", detail: `${tag} ${mail.subject ?? "Delivery failure"}` },
      });
      await logActivity({
        workspaceId,
        prospectId: match.prospectId,
        type: "outreach.sent",
        message: `An email bounced (${match.recipient}). Find a working address before writing again.`,
        meta: { messageId: match.id },
      });
      await notify({
        workspaceId,
        type: "outreach.bounced",
        title: "An email bounced",
        level: "warning",
        link: `/prospects/${match.prospectId}?tab=outreach`,
      });
      result.bounces += 1;
      continue;
    }

    if (mail.isAutoReply) {
      await prisma.outreachEvent.create({
        data: {
          messageId: match.id,
          type: "auto-replied",
          detail: `${tag} Automatic reply: ${mail.subject ?? ""}`.trim(),
        },
      });
      result.autoReplies += 1;
      continue;
    }

    const snippet = mail.text.replace(/\s+/g, " ").slice(0, 280);
    await recordReply(workspaceId, match.id, `${tag} ${snippet}`);
    result.replies += 1;

    if (isOptOutText(mail.text)) {
      const address = match.recipient ?? mail.fromAddress;
      if (address) {
        await recordOptOut(workspaceId, "email", address, {
          reason: `Replied "${snippet.slice(0, 120)}"`,
          source: "reply",
        });
      }
      await optOut(workspaceId, match.prospectId);
      result.optOuts += 1;
    }
  }

  await updateSettings(workspaceId, { repliesCheckedAt: now.toISOString() });
  return result;
}
