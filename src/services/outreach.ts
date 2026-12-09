import { jurisdictionFor } from "@/config/jurisdictions";
import { prisma } from "@/db/client";
import {
  assembleEmail,
  coreOf,
  FOLLOW_UP_CLOSING,
  frameLines,
  greetingNameFrom,
  type EmailFrame,
} from "@/lib/email-frame";
import { AppError } from "@/lib/errors";
import { fromJson, toJson } from "@/lib/json";
import { buildPlaybook, strengthFor, type PlaybookItem } from "@/lib/outreach-playbook";
import type { AuditSignals, OutreachChannel, OutreachDraft, OutreachVariant, SalesAngle } from "@/types";
import { factsBlock, jsonParser, runAIJob } from "./ai-jobs";
import { logActivity, notify } from "./activity";
import { assertEmailAllowed, emailVerdictFor } from "./compliance";
import { getSettings, type WorkspaceSettings } from "./settings";
import { latestOpportunity, refreshSuggestedTask } from "./opportunity";
import { resolveTransport } from "@/providers/messaging";
import { identifierFor } from "./optouts";
import { approveForSend, editMessage, sendApproved } from "./outreach-queue";
import type { ExtractedSite } from "./research";
import { measureUniqueness, recordUniqueness, type Uniqueness } from "./uniqueness";
import { getActiveVoice, voiceInstructions, type Voice } from "./voice";

/**
 * Outreach generation and dispatch.
 *
 * Two rules are enforced here rather than left to the UI:
 *  1. Nothing sends without an explicit human approval step.
 *  2. Every message is grounded in observations that exist in the database.
 *     The observation list is assembled here from stored audit findings and is
 *     passed to the model as the only permitted source of specifics.
 *
 * Email has a third: every email is written for one business. The model writes
 * the part that names this practice's problem; the greeting, call to action,
 * sign-off and opt-out line are the sender's own words, added word for word.
 * A draft that comes out mostly the same as another business's email is
 * rewritten once, told what to avoid, and the result is measured and stored.
 */

const CHANNEL_LIMITS: Record<OutreachChannel, { maxChars: number; note: string }> = {
  email: { maxChars: 1400, note: "Plain text. No images, no tracking pixels." },
  whatsapp: { maxChars: 700, note: "Conversational, short paragraphs, no subject line." },
  instagram: { maxChars: 900, note: "Direct message. No links in the first message." },
  linkedin: { maxChars: 1100, note: "Professional register, no attachments." },
  generic: { maxChars: 1200, note: "Channel-agnostic copy the user will paste somewhere." },
};

const SYSTEM = `You write first-contact messages for a freelance web developer approaching local businesses.

Absolute rules:
- Every specific claim must come from the <facts> block. Never invent traffic numbers, revenue,
  competitor names, rankings, or anything you were not given.
- Do not flatter. Do not use "I hope this finds you well", "reach out", "circle back", "unlock",
  "leverage", "in today's digital landscape", or em-dash-heavy marketing cadence.
- Reference at most three concrete observations, phrased as things a person noticed, not as an audit.
- The ask should be small and easy to decline.
- Match the register of the channel.

Return a single JSON object: { "subject": string|null, "body": string, "observations": string[] }
where observations lists exactly which supplied facts you used.`;

const EMAIL_SYSTEM = `You write the middle of a cold email from a one-person web studio to a local business, usually a dental practice. The greeting, the call to action, the sign-off and the opt-out line are added after your text: do not write any of them.

Write three short paragraphs:
1. The problem. Choose ONE item from <facts>.problems: the first, unless another is clearly a better fit, and never the one named in <facts>.avoidProblem. Say it as something you noticed on their site, in plain words the owner could check in a minute. If <facts>.strength is given you may open with it in half a sentence and turn to the problem, as in "You have 4.9 stars from 230 reviews, but there is no way to book online."
2. What it costs them, in patients or bookings, built from that item's "cost". No numbers, percentages or results that are not in the facts.
3. The offer. If <facts>.sender.intro is given, start with it word for word; otherwise introduce the sender in one plain sentence from <facts>.sender. Then offer <facts>.offer, shaped around that item's "fix".

Rules:
- Write for this business alone. The first paragraph must be impossible to send to anyone else unchanged.
- Every specific claim comes from <facts>. Never invent traffic, revenue, rankings, competitor names or results.
- At most <facts>.maxWords words across the three paragraphs. Short sentences, <facts>.spelling spelling. No exclamation marks, no emoji, no em dashes.
- No flattery and none of: "I hope this finds you well", "reach out", "circle back", "unlock", "leverage", "game-changer", "in today's digital landscape", "quick question".
- Use none of the phrases in <facts>.avoidPhrases.
- Subject: 3 to 7 words, about this business and this problem, plain and low-key. No question marks, no clickbait, no emoji. The register of "Booking from your Google Ads", "One Dental's website", "A few treatment links on your site".

Return one JSON object: { "subject": string, "body": string, "problem": string, "observations": string[] }
"body" is the three paragraphs separated by blank lines. "problem" is the id of the item you used. "observations" lists the facts you used.`;

const FOLLOW_UP_SYSTEM = `You write one short paragraph for a follow-up to a cold email that got no reply. It goes in the same thread. The greeting, the closing line, the sign-off and any opt-out line are added after your text: do not write any of them.

In two sentences at most, under 45 words: say you are following up in case the first email got buried, in your own words, then restate the offer in one sentence naming the specific fix the first email proposed (<facts>.previous.body shows what it said; <facts>.fix is the fix).

Rules:
- Do not repeat the first email's sentences and add no new claims. Every specific comes from <facts>.
- <facts>.spelling spelling. No exclamation marks, no emoji, no em dashes.
- No guilt or pressure: none of "I haven't heard back", "just checking in", "bumping this", "circling back", "per my last email".
- Use none of the phrases in <facts>.avoidPhrases.

Return one JSON object: { "body": string, "observations": string[] }`;

/** The system prompt, with the workspace's voice folded in. */
function systemFor(voice: string, base = SYSTEM): string {
  return `${base}

--- How this sender writes ---
${voice}`;
}

/** Assembles the grounded observation list from stored audit findings. */
export async function observationsFor(prospectId: string): Promise<string[]> {
  const audit = await prisma.websiteAudit.findFirst({
    where: { prospectId, status: "complete" },
    orderBy: { startedAt: "desc" },
    include: {
      findings: { where: { severity: { in: ["critical", "high"] } }, take: 6 },
    },
  });

  const business = await prisma.prospect.findUnique({
    where: { id: prospectId },
    select: { business: { select: { website: true, rating: true, reviewCount: true } } },
  });

  const out: string[] = [];

  if (!business?.business.website) {
    out.push("There is no website on record — only a map listing.");
  }

  const signals = audit ? fromJson<AuditSignals | null>(audit.signalsJson, null) : null;
  if (signals) {
    if (!signals.html.viewport) out.push("The site has no mobile viewport, so it renders at desktop width on a phone.");
    if (signals.conversion.phoneLinks === 0 && signals.fetch.httpStatus === 200) {
      out.push("The phone number is not tappable on mobile.");
    }
    if (!signals.conversion.ctaAboveFold) out.push("There is no booking or contact action near the top of the page.");
    if (signals.fetch.loadMs > 4000) {
      out.push(`The homepage took about ${(signals.fetch.loadMs / 1000).toFixed(1)} seconds to respond.`);
    }
    if (!signals.fetch.https) out.push("The site is served over plain HTTP, so browsers flag it as not secure.");
  }

  for (const f of audit?.findings ?? []) {
    if (out.length >= 6) break;
    out.push(f.whatIsWrong);
  }

  return [...new Set(out)].slice(0, 6);
}

/* ------------------------------------------------------------------ email */

type BusinessForEmail = {
  id: string;
  name: string;
  country: string;
  legalForm: string;
  city: string | null;
  website: string | null;
  rating: number | null;
  reviewCount: number | null;
  contactName: string | null;
};

const FOLLOW_UP_VARIANTS = new Set<OutreachVariant>(["followup1", "followup2", "final"]);
export const isFollowUpVariant = (v: OutreachVariant) => FOLLOW_UP_VARIANTS.has(v);

export const sequenceStepFor = (variant: OutreachVariant) =>
  variant.startsWith("followup") ? 1 : variant === "final" ? 2 : 0;

/** The sender's fixed lines for one email to one business. */
export function emailFrameFor(
  settings: WorkspaceSettings,
  business: Pick<BusinessForEmail, "country" | "contactName">,
  opts: { followUp: boolean },
): EmailFrame {
  const needsPostal = jurisdictionFor(business.country)?.needsPostalAddress ?? false;
  const postal = needsPostal ? settings.senderPostalAddress.trim() || null : null;
  return {
    greetingName: greetingNameFrom(business.contactName),
    cta: opts.followUp ? FOLLOW_UP_CLOSING : settings.outreachCta.trim() || null,
    senderName: settings.senderName.trim(),
    companyLine: opts.followUp
      ? ""
      : [settings.senderCompany.trim(), settings.senderWebsite.trim().replace(/^https?:\/\//, "").replace(/\/$/, "")]
          .filter(Boolean)
          .join(" · "),
    // A follow-up's closing line is itself the way out; where the law wants
    // the notice on every message, it is repeated.
    optOutLine: !opts.followUp || needsPostal ? settings.optOutLine.trim() || null : null,
    postalAddress: postal,
  };
}

/** What we know about the site, turned into problems worth naming. */
async function playbookFor(prospectId: string, business: BusinessForEmail, observations: string[], angle: SalesAngle | null) {
  const [audit, crawl] = await Promise.all([
    prisma.websiteAudit.findFirst({
      where: { prospectId, status: "complete" },
      orderBy: { startedAt: "desc" },
      include: { findings: { where: { severity: { in: ["critical", "high"] } }, take: 8 } },
    }),
    prisma.researchRecord.findUnique({
      where: { businessId_source: { businessId: business.id, source: "crawl" } },
      select: { dataJson: true },
    }),
  ]);
  const signals = audit ? fromJson<AuditSignals | null>(audit.signalsJson, null) : null;
  const site = crawl ? fromJson<ExtractedSite | null>(crawl.dataJson, null) : null;

  let items: PlaybookItem[] = buildPlaybook({
    businessName: business.name,
    website: business.website,
    rating: business.rating,
    reviewCount: business.reviewCount,
    signals,
    site: site
      ? {
          adTags: site.adTags,
          bookingSystems: site.bookingSystems,
          privateTreatments: site.privateTreatments,
          copyrightYear: site.copyrightYear,
          brokenLinks: site.brokenLinks,
          hasBooking: site.hasBooking,
        }
      : null,
    findings: (audit?.findings ?? []).map((f) => ({
      title: f.title,
      whatIsWrong: f.whatIsWrong,
      whyItMatters: f.whyItMatters,
      severity: f.severity,
    })),
    currentYear: new Date().getFullYear(),
  });

  // Nothing the playbook recognises: fall back to the raw observations, each
  // still a fact we recorded.
  if (items.length === 0) {
    items = observations.slice(0, 4).map((o, i) => ({
      id: `observation-${i + 1}`,
      problem: o,
      cost: angle?.biggestProblem ?? "Each of these sits between someone finding the practice and booking.",
      fix: angle?.suggestedSolution ?? "a homepage that fixes this",
      weight: 10 - i,
    }));
  }

  const strength = strengthFor({ rating: business.rating, reviewCount: business.reviewCount, adTags: site?.adTags });
  return { items, strength };
}

type EmailCore = { subject: string | null; core: string; problem: string | null; observations: string[] };

const WORDS: Record<string, number> = { short: 75, normal: 110, detailed: 150 };

async function writeEmailCore(input: {
  workspaceId: string;
  prospectId: string;
  business: BusinessForEmail;
  variant: OutreachVariant;
  followUp: boolean;
  settings: WorkspaceSettings;
  voice: Voice;
  frame: EmailFrame;
  facts: Record<string, unknown>;
  avoidPhrases: string[];
  avoidProblem: string | null;
}) {
  const facts = {
    ...input.facts,
    avoidPhrases: input.avoidPhrases,
    avoidProblem: input.avoidProblem,
  };
  return runAIJob<EmailCore>({
    workspaceId: input.workspaceId,
    type: "outreach.draft",
    capability: "copywriting",
    entityType: "prospect",
    entityId: input.prospectId,
    inputSummary: {
      businessName: input.business.name,
      channel: "email",
      variant: input.variant,
      rewrite: input.avoidPhrases.length > 0 || Boolean(input.avoidProblem),
    },
    request: {
      system: systemFor(voiceInstructions(input.voice), input.followUp ? FOLLOW_UP_SYSTEM : EMAIL_SYSTEM),
      json: true,
      temperature: 0.7,
      maxTokens: 900,
      messages: [
        {
          role: "user",
          content: `${input.followUp ? "Write the follow-up paragraph." : `Write the ${input.variant} email for ${input.business.name}.`}\n\n${factsBlock(facts)}`,
        },
      ],
    },
    parse: jsonParser((v) => {
      const o = v as Record<string, unknown>;
      const raw = typeof o.body === "string" ? o.body : "";
      const core = coreOf(raw, frameLines(input.frame));
      if (!core) {
        throw new AppError({
          kind: "provider-error",
          message: "The model returned an empty message body.",
          remedy: "Retry, or pick a different model for the copywriting capability.",
          retryable: true,
        });
      }
      const subject =
        typeof o.subject === "string" && o.subject.trim()
          ? o.subject.trim().replace(/^subject:\s*/i, "").replace(/[.!]+$/, "")
          : null;
      return {
        subject,
        core,
        problem: typeof o.problem === "string" ? o.problem : null,
        observations: Array.isArray(o.observations)
          ? (o.observations as unknown[]).filter((x): x is string => typeof x === "string")
          : [],
      };
    }),
  });
}

/**
 * Writes one email, measures it against every other business's email, and
 * rewrites it once if it reads like a copy.
 */
/**
 * Everything a writer needs for one business's email: the frame added around
 * it, the problems worth naming, the sender, and the limits. Shared by the
 * in-app writer and by Claude over MCP, so both write from the same facts.
 */
async function emailContext(input: {
  prospectId: string;
  business: BusinessForEmail;
  variant: OutreachVariant;
  observations: string[];
  angle: SalesAngle | null;
  settings: WorkspaceSettings;
}) {
  const { prospectId, business, variant, settings } = input;
  const followUp = isFollowUpVariant(variant);
  const sequenceStep = sequenceStepFor(variant);
  const frame = emailFrameFor(settings, business, { followUp });
  const { items, strength } = await playbookFor(prospectId, business, input.observations, input.angle);

  let previous: { subject: string | null; body: string } | null = null;
  if (followUp) {
    const first = await prisma.outreachMessage.findFirst({
      where: { prospectId, channel: "email", sequenceStep: 0, status: { in: ["sent", "replied", "approved", "sending"] } },
      orderBy: { createdAt: "desc" },
      select: { subject: true, body: true },
    });
    if (!first) {
      throw new AppError({
        kind: "conflict",
        message: "There is no first email to follow up on.",
        remedy: "Send the first email before drafting a follow-up.",
      });
    }
    previous = {
      subject: first.subject,
      body: coreOf(first.body, frameLines(emailFrameFor(settings, business, { followUp: false }))),
    };
  }

  const j = jurisdictionFor(business.country);
  const facts: Record<string, unknown> = {
    format: followUp ? "email-follow-up" : "email-core",
    businessName: business.name,
    city: business.city,
    website: business.website,
    rating: business.rating,
    reviewCount: business.reviewCount,
    strength,
    problems: items.slice(0, 4).map(({ id, problem, cost, fix }) => ({ id, problem, cost, fix })),
    fix: items[0]?.fix ?? null,
    observations: input.observations,
    sender: {
      name: settings.senderName || null,
      company: settings.senderCompany || null,
      website: settings.senderWebsite || null,
      intro: settings.senderIntro || null,
      role: settings.senderRole || null,
    },
    offer: settings.outreachOffer,
    variant,
    maxWords: WORDS[variant] ?? WORDS.normal,
    spelling: j?.code === "US" ? "American" : "British",
    previous,
  };

  return { followUp, sequenceStep, frame, previous, facts };
}

async function draftEmail(input: {
  workspaceId: string;
  prospectId: string;
  business: BusinessForEmail;
  variant: OutreachVariant;
  observations: string[];
  angle: SalesAngle | null;
  settings: WorkspaceSettings;
  voice: Voice;
}) {
  const { workspaceId, prospectId, business, variant, settings } = input;
  const { followUp, sequenceStep, frame, previous, facts } = await emailContext(input);

  const write = (avoidPhrases: string[], avoidProblem: string | null) =>
    writeEmailCore({
      workspaceId,
      prospectId,
      business,
      variant,
      followUp,
      settings,
      voice: input.voice,
      frame,
      facts,
      avoidPhrases,
      avoidProblem,
    });

  const measure = (body: string) =>
    measureUniqueness(workspaceId, { prospectId, body, sequenceStep, against: "all" });

  let outcome = await write([], null);
  let body = assembleEmail(outcome.value.core, frame);
  let uniqueness: Uniqueness = await measure(body);

  if (uniqueness.score > uniqueness.limit && uniqueness.similarTo) {
    const retry = await write(uniqueness.shared, outcome.value.problem);
    const retryBody = assembleEmail(retry.value.core, frame);
    const retryUniqueness = await measure(retryBody);
    if (retryUniqueness.score < uniqueness.score) {
      outcome = {
        ...retry,
        // Unpriced stays unpriced: a sum with an unknown in it is not a cost.
        costUsd: retry.costUsd != null && outcome.costUsd != null ? retry.costUsd + outcome.costUsd : null,
      };
      body = retryBody;
      uniqueness = retryUniqueness;
    }
  }

  const subject = followUp
    ? `Re: ${(previous?.subject ?? business.name).replace(/^(re:\s*)+/i, "")}`
    : outcome.value.subject ?? `${business.name}'s website`;

  return {
    outcome,
    subject,
    body,
    observations: outcome.value.observations.length ? outcome.value.observations : input.observations,
    uniqueness,
  };
}

/**
 * A new email for a prospect, written and measured but not saved: what
 * "Regenerate" uses, so a rewrite passes through the same law, grounding and
 * sameness checks as a first draft.
 */
export async function rewriteEmail(workspaceId: string, prospectId: string, variant: OutreachVariant) {
  const prospect = await prisma.prospect.findFirst({
    where: { id: prospectId, workspaceId },
    include: { business: true },
  });
  if (!prospect) {
    throw new AppError({ kind: "not-found", message: "Prospect not found.", remedy: "Refresh the prospect list." });
  }
  await assertEmailAllowed(workspaceId, prospectId, prospect.business);
  const [settings, voice, opportunity, observations] = await Promise.all([
    getSettings(workspaceId),
    getActiveVoice(workspaceId),
    latestOpportunity(prospectId),
    observationsFor(prospectId),
  ]);
  if (observations.length === 0) {
    throw new AppError({
      kind: "conflict",
      message: "There are no recorded observations to write from.",
      remedy: "Run the website audit first. Messages are only generated from findings that actually exist.",
    });
  }
  return draftEmail({
    workspaceId,
    prospectId,
    business: prospect.business,
    variant,
    observations,
    angle: (opportunity?.salesAngle as SalesAngle | null) ?? null,
    settings,
    voice,
  });
}

export async function draftOutreach(
  workspaceId: string,
  prospectId: string,
  channel: OutreachChannel,
  variant: OutreachVariant,
) {
  const prospect = await prisma.prospect.findFirst({
    where: { id: prospectId, workspaceId },
    include: { business: true },
  });
  if (!prospect) {
    throw new AppError({
      kind: "not-found",
      message: "Prospect not found.",
      remedy: "Refresh the prospect list.",
    });
  }

  // The law of the recipient's country first: there is no point paying for
  // words that may not be sent.
  if (channel === "email") await assertEmailAllowed(workspaceId, prospectId, prospect.business);

  const settings = await getSettings(workspaceId);
  const voice = await getActiveVoice(workspaceId);
  const opportunity = await latestOpportunity(prospectId);
  const angle = opportunity?.salesAngle as SalesAngle | null;
  const observations = await observationsFor(prospectId);

  if (observations.length === 0) {
    throw new AppError({
      kind: "conflict",
      message: "There are no recorded observations to write from.",
      remedy:
        "Run the website audit first. Messages are only generated from findings that actually exist.",
    });
  }

  let draft: {
    subject: string | null;
    body: string;
    observations: string[];
    uniqueness: Uniqueness | null;
    provider: string;
    model: string;
    jobId: string;
    costUsd: number | null;
    isMock: boolean;
  };

  if (channel === "email") {
    const e = await draftEmail({
      workspaceId,
      prospectId,
      business: prospect.business,
      variant,
      observations,
      angle,
      settings,
      voice,
    });
    draft = {
      subject: e.subject,
      body: e.body,
      observations: e.observations,
      uniqueness: e.uniqueness,
      provider: e.outcome.provider,
      model: e.outcome.model,
      jobId: e.outcome.jobId,
      costUsd: e.outcome.costUsd ?? null,
      isMock: e.outcome.isMock,
    };
  } else {
    const limits = CHANNEL_LIMITS[channel];
    const facts = {
      businessName: prospect.business.name,
      category: prospect.business.category,
      city: prospect.business.city,
      area: prospect.business.area,
      website: prospect.business.website,
      rating: prospect.business.rating,
      reviewCount: prospect.business.reviewCount,
      contactName: greetingNameFrom(prospect.business.contactName),
      channel,
      variant,
      observations,
      impactSummary: angle?.biggestProblem ?? null,
      solutionSummary: angle?.suggestedSolution ?? null,
      senderName: settings.senderName || "",
      senderRole: settings.senderRole,
      maxChars: limits.maxChars,
      channelNote: limits.note,
      voiceTone: voice.tone,
      voiceLength: voice.length,
      voicePersonality: voice.personality,
      voiceInstructions: voice.customInstructions,
    };

    const outcome = await runAIJob<OutreachDraft>({
      workspaceId,
      type: "outreach.draft",
      capability: "copywriting",
      entityType: "prospect",
      entityId: prospectId,
      inputSummary: { businessName: prospect.business.name, channel, variant },
      request: {
        system: systemFor(voiceInstructions(voice)),
        json: true,
        temperature: 0.6,
        maxTokens: 1200,
        messages: [
          {
            role: "user",
            content: `Write the ${variant} ${channel} message. Stay under ${limits.maxChars} characters. ${limits.note}\n\n${factsBlock(facts)}`,
          },
        ],
      },
      parse: jsonParser((v) => {
        const o = v as Record<string, unknown>;
        const body = typeof o.body === "string" ? o.body.trim() : "";
        if (!body) {
          throw new AppError({
            kind: "provider-error",
            message: "The model returned an empty message body.",
            remedy: "Retry, or pick a different model for the copywriting capability.",
            retryable: true,
          });
        }
        return {
          channel,
          variant,
          subject: typeof o.subject === "string" && o.subject.trim() ? o.subject.trim() : null,
          body,
          observations: Array.isArray(o.observations)
            ? (o.observations as unknown[]).filter((x): x is string => typeof x === "string")
            : observations,
        } satisfies OutreachDraft;
      }),
    });
    draft = {
      subject: outcome.value.subject,
      body: outcome.value.body,
      observations: outcome.value.observations,
      uniqueness: null,
      provider: outcome.provider,
      model: outcome.model,
      jobId: outcome.jobId,
      costUsd: outcome.costUsd ?? null,
      isMock: outcome.isMock,
    };
  }

  const message = await prisma.outreachMessage.create({
    data: {
      prospectId,
      channel,
      variant,
      subject: draft.subject,
      body: draft.body,
      status: "draft",
      sequenceStep: sequenceStepFor(variant),
      observationsJson: toJson(draft.observations),
      uniquenessJson: draft.uniqueness ? toJson(draft.uniqueness) : null,
      provider: draft.provider,
      model: draft.model,
      aiJobId: draft.jobId,
      voiceId: voice.id === "builtin" ? null : voice.id,
      // Frozen at draft time so the confirmation dialog shows the address that
      // will actually be used, rather than re-resolving it at send.
      recipient: identifierFor(channel, prospect.business),
      transport: (await resolveTransport(workspaceId, channel)).id,
      // True for anything the machine wrote, including the deterministic
      // composer. It flips to false only when a person edits the words, which
      // is what the "edited by you" badge in the queue actually means. Whether
      // a *model* was involved is a different question, answered by `provider`.
      generatedByAI: true,
      costUsd: draft.costUsd,
    },
  });

  await prisma.outreachEvent.create({
    data: { messageId: message.id, type: "created", detail: `${channel}/${variant}` },
  });

  await logActivity({
    workspaceId,
    prospectId,
    type: "outreach.drafted",
    message: `${variant} ${channel} draft created${draft.isMock ? " (composed from stored data)" : ` by ${draft.provider}`}.`,
    meta: { messageId: message.id, isMock: draft.isMock },
  });

  await refreshSuggestedTask(workspaceId, prospectId);
  return { message, isMock: draft.isMock };
}

/**
 * Approve and send.
 *
 * Both delegate to `outreach-queue.ts`, which owns the state machine for every
 * channel. Two implementations of "what does approved mean" is exactly how a
 * message ends up marked sent without being sent, so there is only one.
 */
export async function approveMessage(workspaceId: string, messageId: string) {
  return approveForSend(workspaceId, messageId);
}

export async function sendMessage(workspaceId: string, messageId: string) {
  const result = await sendApproved(workspaceId, messageId);
  if (result.status === "manual") {
    throw new AppError({
      kind: "not-configured",
      message: result.detail,
      remedy:
        "Copy the approved message and send it yourself. Nothing was transmitted, and the message is still marked approved.",
    });
  }
  return prisma.outreachMessage.findUniqueOrThrow({ where: { id: messageId } });
}

/** Records an inbound reply. Manual for now; a provider webhook can call this. */
export async function recordReply(workspaceId: string, messageId: string, detail?: string) {
  const message = await prisma.outreachMessage.findFirst({
    where: { id: messageId, prospect: { workspaceId } },
  });
  if (!message) {
    throw new AppError({
      kind: "not-found",
      message: "Message not found.",
      remedy: "Refresh the outreach list.",
    });
  }
  await prisma.outreachMessage.update({ where: { id: messageId }, data: { status: "replied" } });
  await prisma.outreachEvent.create({
    data: { messageId, type: "replied", detail: detail ?? null },
  });
  await prisma.prospect.update({
    where: { id: message.prospectId },
    data: { stage: "responded" },
  });
  await logActivity({
    workspaceId,
    prospectId: message.prospectId,
    type: "outreach.replied",
    message: "Reply received.",
    meta: { messageId },
  });
  await notify({
    workspaceId,
    type: "outreach.replied",
    title: "A prospect replied",
    level: "success",
    link: `/prospects/${message.prospectId}?tab=outreach`,
  });
  await refreshSuggestedTask(workspaceId, message.prospectId);
}

/* ------------------------------------------------- written outside the app */

/**
 * The brief for an email written outside the app, by Claude over MCP: the same
 * facts and rules the in-app writer gets, and the frame that will be added
 * around the text word for word.
 */
export async function emailBriefFor(workspaceId: string, prospectId: string, variant: OutreachVariant) {
  const prospect = await prisma.prospect.findFirst({
    where: { id: prospectId, workspaceId },
    include: { business: true },
  });
  if (!prospect) {
    throw new AppError({ kind: "not-found", message: "Prospect not found.", remedy: "List the lead pool again." });
  }
  const [verdict, settings, voice, opportunity, observations] = await Promise.all([
    emailVerdictFor(workspaceId, prospect.business),
    getSettings(workspaceId),
    getActiveVoice(workspaceId),
    latestOpportunity(prospectId),
    observationsFor(prospectId),
  ]);
  const followUp = isFollowUpVariant(variant);
  const { frame, facts } = await emailContext({
    prospectId,
    business: prospect.business,
    variant,
    observations,
    angle: (opportunity?.salesAngle as SalesAngle | null) ?? null,
    settings,
  });
  const rules = (followUp ? FOLLOW_UP_SYSTEM : EMAIL_SYSTEM).replace(/\n*Return one JSON object[\s\S]*$/, "");
  return {
    lawful: { allowed: verdict.allowed, label: verdict.label, reason: verdict.reason, remedy: verdict.remedy },
    groundedIn: observations.length,
    rules: `${rules}\n\n--- How this sender writes ---\n${voiceInstructions(voice)}`,
    facts,
    addedAroundYourText: assembleEmail("[your text goes here]", frame),
  };
}

/**
 * Saves an email Claude wrote over MCP as a draft. It passes through what an
 * in-app draft does: the law of the recipient's country, grounding in recorded
 * observations, the sender's frame added word for word (so the opt-out line
 * and postal address cannot be dropped), and the sameness measure.
 *
 * It only ever writes a draft. A draft Claude replaces goes back to review even
 * if it was approved, because approval is of specific words.
 */
export async function saveWrittenEmail(
  workspaceId: string,
  prospectId: string,
  input: { variant: OutreachVariant; subject: string | null; body: string; observations: string[]; writer: string },
) {
  const prospect = await prisma.prospect.findFirst({
    where: { id: prospectId, workspaceId },
    include: { business: true },
  });
  if (!prospect) {
    throw new AppError({ kind: "not-found", message: "Prospect not found.", remedy: "List the lead pool again." });
  }
  await assertEmailAllowed(workspaceId, prospectId, prospect.business);

  const [settings, voice, opportunity, observations] = await Promise.all([
    getSettings(workspaceId),
    getActiveVoice(workspaceId),
    latestOpportunity(prospectId),
    observationsFor(prospectId),
  ]);
  if (observations.length === 0) {
    throw new AppError({
      kind: "conflict",
      message: "There are no recorded observations to write from.",
      remedy: "Prepare this lead in the app (research and audit) first, then read its brief again.",
    });
  }

  const { followUp, sequenceStep, frame, previous, facts } = await emailContext({
    prospectId,
    business: prospect.business,
    variant: input.variant,
    observations,
    angle: (opportunity?.salesAngle as SalesAngle | null) ?? null,
    settings,
  });

  const core = coreOf(input.body, frameLines(frame));
  if (!core) {
    throw new AppError({
      kind: "invalid-input",
      message: "After the greeting, sign-off and frame lines were removed, nothing was left.",
      remedy: "Send only the middle of the email: the problem, what it costs, the offer.",
    });
  }
  const subject = followUp
    ? `Re: ${(previous?.subject ?? prospect.business.name).replace(/^(re:\s*)+/i, "")}`
    : input.subject?.trim() || null;
  if (!subject) {
    throw new AppError({ kind: "invalid-input", message: "A first email needs a subject.", remedy: "Pass a subject of 3 to 7 words." });
  }
  const body = assembleEmail(core, frame);
  const words = core.split(/\s+/).filter(Boolean).length;
  const maxWords = typeof facts.maxWords === "number" ? facts.maxWords : WORDS.normal;

  const existing = await prisma.outreachMessage.findFirst({
    where: { prospectId, channel: "email", sequenceStep, status: { in: ["draft", "approved"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });

  let messageId: string;
  if (existing) {
    await editMessage(workspaceId, existing.id, { subject, body });
    messageId = existing.id;
    await prisma.outreachMessage.update({
      where: { id: messageId },
      data: {
        variant: input.variant,
        generatedByAI: true,
        provider: input.writer,
        model: null,
        aiJobId: null,
        costUsd: null,
        observationsJson: toJson(input.observations.length ? input.observations : observations),
      },
    });
  } else {
    const message = await prisma.outreachMessage.create({
      data: {
        prospectId,
        channel: "email",
        variant: input.variant,
        subject,
        body,
        status: "draft",
        sequenceStep,
        observationsJson: toJson(input.observations.length ? input.observations : observations),
        provider: input.writer,
        voiceId: voice.id === "builtin" ? null : voice.id,
        recipient: identifierFor("email", prospect.business),
        transport: (await resolveTransport(workspaceId, "email")).id,
        generatedByAI: true,
        // Written under the user's own Claude plan: no per-call price here.
        costUsd: null,
      },
    });
    messageId = message.id;
    await prisma.outreachEvent.create({
      data: { messageId, type: "created", detail: `email/${input.variant} written by ${input.writer}` },
    });
    await logActivity({
      workspaceId,
      prospectId,
      type: "outreach.drafted",
      message: `${input.variant} email draft written by ${input.writer}.`,
      meta: { messageId },
    });
    await refreshSuggestedTask(workspaceId, prospectId);
  }

  const uniqueness = await measureUniqueness(workspaceId, { messageId, prospectId, body, sequenceStep, against: "all" });
  await recordUniqueness(messageId, uniqueness);

  return {
    messageId,
    status: "draft" as const,
    replacedExisting: Boolean(existing),
    subject,
    body,
    words,
    maxWords,
    uniqueness: {
      score: uniqueness.score,
      limit: uniqueness.limit,
      tooSimilar: uniqueness.score > uniqueness.limit,
      similarTo: uniqueness.similarTo?.businessName ?? null,
      sharedPhrases: uniqueness.shared,
    },
  };
}

export async function optOut(workspaceId: string, prospectId: string) {
  await prisma.prospect.update({ where: { id: prospectId }, data: { stage: "not-interested" } });
  await prisma.outreachMessage.updateMany({
    where: { prospectId, status: { in: ["draft", "approved"] } },
    data: { status: "opted-out" },
  });
  await logActivity({
    workspaceId,
    prospectId,
    type: "outreach.replied",
    message: "Marked as not interested. Remaining drafts were withdrawn.",
  });
}
