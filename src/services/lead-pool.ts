import { coldEmailVerdict, jurisdictionFor, LEGAL_FORM_LABEL, type LegalForm } from "@/config/jurisdictions";
import { prisma } from "@/db/client";
import { fromJson } from "@/lib/json";
import { scoreLead, type LeadFactor } from "@/lib/lead-score";
import { zonedTimeToUtc } from "@/lib/zoned-time";
import { getBusinessDataProvider } from "@/providers/business-data";
import { scavioCreditsFor, SCAVIO_USD_PER_CREDIT } from "@/providers/business-data/scavio";
import { auditProspect } from "./audit";
import { verifyLegalForm } from "./compliance";
import { rescoreProspect } from "./opportunity";
import { followUpDueWhere } from "./outreach-queue";
import { isPlaceholderEmail, researchWebsite, type ExtractedSite } from "./research";
import { sendingStatus, type SendingStatus } from "./sending";
import { getSettings } from "./settings";

/**
 * Today's leads: twice as many good ones as there are sends left, so there is
 * a real choice of whom to write to.
 *
 * Every lead here has passed the law of its country (a UK lead is a company
 * or LLP), has an address someone reads, and has been researched and audited,
 * so its email can name a real problem. They are ranked by how likely they are
 * to become a client (see `scoreLead`), not by how bad their website is.
 *
 * Preparing leads costs crawls and audits, which are free, and Companies House
 * lookups, which are free. It never spends on discovery: when there are not
 * enough leads, the pool says how many more to find and where, and a person
 * runs that search.
 */

export type PoolLead = {
  prospectId: string;
  businessId: string;
  name: string;
  city: string;
  country: string;
  website: string | null;
  email: string | null;
  phone: string | null;
  stage: string;
  score: number;
  breakdown: LeadFactor[];
  legalForm: LegalForm;
  legalFormLabel: string;
  legalFormSource: string | null;
  legalNote: string;
  /** What is still missing before this lead can be written to. */
  readiness: "ready" | "needs-research" | "needs-audit" | "needs-legal" | "needs-email";
  nextStep: string;
  highlights: string[];
  /** The first email, if one is already written for this lead. */
  draft: { id: string; status: string } | null;
};

export type LeadPool = {
  sending: SendingStatus;
  /** The day being planned: today while its window is still to come, else the next sending day. */
  day: { date: string; label: string; cap: number; sent: number; followUpsDue: number; approvedWaiting: number; newSlots: number } | null;
  multiplier: number;
  target: number;
  ready: PoolLead[];
  preparing: PoolLead[];
  /** Leads that cannot be emailed: call or letter instead. */
  callOnly: number;
  /** Researched, no usable address found. */
  noEmail: number;
  shortfall: number;
  suggestion: {
    category: string;
    city: string;
    country: string;
    count: number;
    provider: string;
    estimate: string;
    href: string;
  } | null;
};

/** Not yet contacted. The older names are stages earlier versions wrote. */
const CANDIDATE_STAGES = ["new", "researched", "discovered", "audited", "concept", "building", "website-ready"];

function hostOf(url: string | null | undefined): string | null {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

export async function getLeadPool(workspaceId: string, now = new Date()): Promise<LeadPool> {
  const [settings, sending] = await Promise.all([getSettings(workspaceId), sendingStatus(workspaceId, now)]);
  const multiplier = sending.leadMultiplier;

  // The day being planned.
  const todayHasWindow = sending.cap > 0 && sending.blockedCode !== "cap-reached" && sending.nextDay?.date === sending.today;
  const plan = todayHasWindow ? { date: sending.today, cap: sending.cap } : sending.nextDay ? { date: sending.nextDay.date, cap: sending.nextDay.cap } : null;

  let day: LeadPool["day"] = null;
  if (plan) {
    const opensAt = zonedTimeToUtc(plan.date, sending.windowStart, sending.timezone);
    const [followUpsDue, approvedWaiting] = await Promise.all([
      prisma.outreachMessage.count({ where: await followUpDueWhere(workspaceId, opensAt) }),
      prisma.outreachMessage.count({
        where: { prospect: { workspaceId }, channel: "email", status: "approved", sequenceStep: 0 },
      }),
    ]);
    const sent = plan.date === sending.today ? sending.sentToday : 0;
    const newSlots = Math.max(0, plan.cap - sent - followUpsDue - approvedWaiting);
    day = {
      date: plan.date,
      label: new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(
        new Date(`${plan.date}T12:00:00Z`),
      ),
      cap: plan.cap,
      sent,
      followUpsDue,
      approvedWaiting,
      newSlots,
    };
  }
  const target = (day?.newSlots ?? 0) * multiplier;

  const [prospects, optOuts] = await Promise.all([
    prisma.prospect.findMany({
      where: {
        workspaceId,
        stage: { in: CANDIDATE_STAGES },
        priority: { not: "low" },
        // Anyone already emailed is out of the pool, whatever happened since.
        messages: { none: { channel: "email", sentAt: { not: null } } },
      },
      orderBy: [{ opportunityScore: "desc" }, { createdAt: "desc" }],
      take: 400,
      include: {
        business: true,
        audits: {
          where: { status: "complete" },
          orderBy: { startedAt: "desc" },
          take: 1,
          select: { scoreOverall: true, findings: { select: { severity: true } } },
        },
        messages: {
          where: { channel: "email", sequenceStep: 0, status: { in: ["draft", "approved", "failed"] } },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { id: true, status: true },
        },
      },
    }),
    prisma.outreachOptOut.findMany({
      where: { workspaceId, channel: { in: ["email", "all"] } },
      select: { identifier: true },
    }),
  ]);

  const optedOut = new Set(optOuts.map((o) => o.identifier.toLowerCase()));
  const research = await prisma.researchRecord.findMany({
    where: { workspaceId, source: "crawl", businessId: { in: prospects.map((p) => p.businessId) } },
    select: { businessId: true, dataJson: true, status: true },
  });
  const researchBy = new Map(research.map((r) => [r.businessId, r]));
  const year = now.getUTCFullYear();
  const hasPostal = Boolean(settings.senderPostalAddress.trim());

  const ready: PoolLead[] = [];
  const preparing: PoolLead[] = [];
  let callOnly = 0;
  let noEmail = 0;

  for (const p of prospects) {
    const b = p.business;
    const email = b.email && !isPlaceholderEmail(b.email) ? b.email.toLowerCase() : null;
    if (email && optedOut.has(email)) continue;

    const verdict = coldEmailVerdict({
      country: b.country,
      legalForm: b.legalForm,
      overrides: settings.countryRules,
      hasPostalAddress: hasPostal,
    });
    if (!verdict.allowed && !verdict.needsCheck) {
      callOnly += 1;
      continue;
    }

    const rec = researchBy.get(b.id);
    const site = rec && rec.status !== "failed" ? fromJson<ExtractedSite | null>(rec.dataJson, null) : null;
    const audit = p.audits[0];
    const sev = (s: string) => audit?.findings.filter((f) => f.severity === s).length ?? 0;
    const host = hostOf(b.website);

    const lead = scoreLead({
      rating: b.rating,
      reviewCount: b.reviewCount,
      hasEmail: Boolean(email),
      emailOnOwnDomain: Boolean(email && host && email.endsWith(`@${host}`)),
      hasPhone: Boolean(b.phone),
      researched: Boolean(site),
      privateTreatments: site?.privateTreatments ?? [],
      privateOnly: site?.privateOnly ?? false,
      nhsMentions: site?.nhsMentions ?? 0,
      adTags: site?.adTags ?? [],
      bookingSystems: site?.bookingSystems ?? [],
      audited: Boolean(audit),
      siteScore: audit?.scoreOverall ?? null,
      criticalFindings: sev("critical"),
      highFindings: sev("high"),
      hasWebsite: Boolean(b.website),
      agencyCredit: site?.agencyCredit ?? null,
      copyrightYear: site?.copyrightYear ?? null,
      currentYear: year,
    });

    const researched = Boolean(site) || !b.website;
    const readiness: PoolLead["readiness"] =
      b.website && !site
        ? "needs-research"
        : verdict.needsCheck
          ? "needs-legal"
          : !email
            ? "needs-email"
            : b.website && !audit
              ? "needs-audit"
              : "ready";

    if (readiness === "needs-email" && researched) {
      noEmail += 1;
      continue;
    }

    const highlights = [
      ...(site?.privateTreatments ?? []).slice(0, 3),
      ...(site?.adTags ?? []).map((t) => `Runs ${t}`),
      ...(site?.bookingSystems ?? []).slice(0, 1).map((t) => `Books via ${t}`),
      ...(site?.agencyCredit ? [`Agency: ${site.agencyCredit}`] : []),
    ].slice(0, 5);

    const nextStep: Record<PoolLead["readiness"], string> = {
      ready: "Ready to write to.",
      "needs-research": "Read their site: treatments, ads, legal entity, email.",
      "needs-audit": "Audit the site for a problem to name.",
      "needs-legal": verdict.remedy ?? verdict.reason,
      "needs-email": "No email on record yet.",
    };

    const row: PoolLead = {
      prospectId: p.id,
      businessId: b.id,
      name: b.name,
      city: b.city,
      country: b.country,
      website: b.website,
      email,
      phone: b.phone,
      stage: p.stage,
      score: lead.score,
      breakdown: lead.breakdown,
      legalForm: (b.legalForm as LegalForm) ?? "unknown",
      legalFormLabel: LEGAL_FORM_LABEL[(b.legalForm as LegalForm) ?? "unknown"] ?? b.legalForm,
      legalFormSource: b.legalFormSource,
      legalNote: verdict.reason,
      readiness,
      nextStep: nextStep[readiness],
      highlights,
      draft: p.messages[0] ? { id: p.messages[0].id, status: p.messages[0].status } : null,
    };
    if (readiness === "ready") ready.push(row);
    else preparing.push(row);
  }

  ready.sort((a, b) => b.score - a.score);
  preparing.sort((a, b) => b.score - a.score);

  const shortfall = Math.max(0, target - ready.length - preparing.length);
  let suggestion: LeadPool["suggestion"] = null;
  if (shortfall > 0) {
    const last = await prisma.campaign.findFirst({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      select: { category: true, city: true, country: true },
    });
    // Roughly half of found practices end up writable (legal form, an email,
    // a real problem), so search for about three times the gap.
    const count = Math.min(120, Math.max(20, shortfall * 3));
    const provider = getBusinessDataProvider(settings.discoveryProvider);
    const estimate =
      provider.id === "scavio"
        ? `about ${scavioCreditsFor(count)} Scavio credits ($${(scavioCreditsFor(count) * SCAVIO_USD_PER_CREDIT).toFixed(2)})`
        : provider.isMock
          ? "mock data, free"
          : provider.id === "openstreetmap"
            ? "free"
            : "billed per request by Google";
    const category = last?.category ?? "Dental";
    const city = last?.city ?? "Manchester";
    const country = last?.country ?? "United Kingdom";
    const params = new URLSearchParams({ category, city, country, count: String(count) });
    suggestion = {
      category,
      city,
      country,
      count,
      // The label may carry its own price note ("OpenStreetMap (free)"); the
      // estimate says that already.
      provider: provider.label.replace(/\s*\([^)]*\)\s*$/, ""),
      estimate,
      href: `/discover?${params.toString()}#new-campaign`,
    };
  }

  return { sending, day, multiplier, target, ready, preparing, callOnly, noEmail, shortfall, suggestion };
}

export type PrepareResult = {
  prepared: number;
  steps: string[];
  failures: { name: string; reason: string }[];
};

/**
 * Prepares the best unprepared leads: reads their site, checks their legal
 * form, audits them, rescores them. Free work only; a few at a time, so a
 * request finishes well inside a serverless time limit.
 */
export async function prepareLeads(workspaceId: string, opts: { limit?: number } = {}): Promise<PrepareResult> {
  const limit = Math.min(8, Math.max(1, opts.limit ?? 6));
  const pool = await getLeadPool(workspaceId);
  const batch = pool.preparing.filter((l) => l.readiness !== "needs-email").slice(0, limit);
  const steps: string[] = [];
  const failures: PrepareResult["failures"] = [];

  const work = async (lead: PoolLead) => {
    try {
      if (lead.website && lead.readiness === "needs-research") {
        await researchWebsite(workspaceId, lead.businessId);
        steps.push(`Read ${lead.name}'s site.`);
      }
      const business = await prisma.business.findUnique({
        where: { id: lead.businessId },
        select: { legalForm: true, legalFormSource: true, country: true },
      });
      if (
        business &&
        jurisdictionFor(business.country)?.rule === "corporate-only" &&
        business.legalFormSource !== "manual" &&
        business.legalFormSource !== "companies-house"
      ) {
        const check = await verifyLegalForm(workspaceId, lead.businessId);
        if (check.status === "verified") steps.push(`Companies House: ${lead.name} confirmed.`);
      }
      const audited = await prisma.websiteAudit.count({ where: { prospectId: lead.prospectId, status: "complete" } });
      if (lead.website && audited === 0) {
        await auditProspect(workspaceId, lead.prospectId);
        steps.push(`Audited ${lead.name}.`);
      }
      await rescoreProspect(workspaceId, lead.prospectId);
    } catch (e) {
      failures.push({ name: lead.name, reason: e instanceof Error ? e.message : "Failed." });
    }
  };

  // Three at a time: each crawl is throttled per host already, and this keeps
  // a batch inside one request's time budget.
  for (let i = 0; i < batch.length; i += 3) {
    await Promise.all(batch.slice(i, i + 3).map(work));
  }
  return { prepared: batch.length, steps, failures };
}

/** Leaves a lead out of the pool without deleting anything. */
export async function skipLead(workspaceId: string, prospectId: string) {
  await prisma.prospect.updateMany({ where: { id: prospectId, workspaceId }, data: { priority: "low" } });
}
