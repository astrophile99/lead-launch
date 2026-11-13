import "dotenv/config";

import { appConfig } from "../src/config/app";
import { prisma } from "../src/db/client";
import { toJson } from "../src/lib/json";
import { dedupeKey } from "../src/lib/utils";
import { MockAuditProvider } from "../src/providers/audit/mock";
import {
  NO_WEBSITE_SCORES,
  interpretAudit,
  noWebsiteFindings,
} from "../src/services/audit-scoring";
import { rescoreProspect } from "../src/services/opportunity";

/**
 * Seeds the workspace a guest is let into.
 *
 * Everything here is written by hand and is fictional. It calls no provider:
 * no discovery, no crawl, no model. That is deliberate — the ordinary seed
 * runs a campaign through whatever providers are configured, and on a live
 * deployment that would put real businesses, with their real phone numbers,
 * into a workspace anyone can open without an account.
 *
 * What is *not* hand-written is the scoring. Each sample site goes through the
 * mock auditor (a synthetic page run through the production signal extractor)
 * and then through `rescoreProspect`, so the numbers a visitor sees were
 * produced by the same rules as a real workspace, on sample input. Every row
 * is marked `isMock`, and the app labels that wherever it surfaces.
 *
 * Safe to re-run: it rebuilds the demo workspace from scratch, and it refuses
 * to touch a workspace that holds anything it did not put there.
 */

const SOURCE = "demo-seed";

type Sample = {
  name: string;
  category: string;
  area: string;
  rating: number;
  reviews: number;
  /** null = the business has no website, which is its own scored outcome. */
  site: string | null;
  instagram?: boolean;
  /** Left unaudited so the "needs an audit" state is visible in the demo. */
  skipAudit?: boolean;
  stage?: string;
};

// Domains are under .example (reserved, never resolves). Phone numbers start
// with 0 after the country code, which no Indian mobile number does.
const SAMPLES: Sample[] = [
  { name: "Saanvi Dental Studio", category: "Dentist", area: "Kothrud", rating: 4.6, reviews: 212, site: "saanvi-dental-studio", stage: "meeting-scheduled" },
  { name: "Kulkarni Smile Clinic", category: "Dentist", area: "Aundh", rating: 4.2, reviews: 87, site: "kulkarni-smile-clinic", stage: "contacted" },
  { name: "Deccan Family Dentistry", category: "Dentist", area: "Deccan Gymkhana", rating: 4.8, reviews: 341, site: null, instagram: true, stage: "qualified" },
  { name: "Baner Orthodontic Centre", category: "Dentist", area: "Baner", rating: 4.4, reviews: 129, site: "baner-orthodontic-centre" },
  { name: "Mrunal Hair & Skin Lounge", category: "Salon", area: "Viman Nagar", rating: 4.5, reviews: 468, site: "mrunal-hair-skin-lounge", instagram: true, stage: "responded" },
  { name: "The Trim Room", category: "Salon", area: "Koregaon Park", rating: 4.1, reviews: 73, site: null, instagram: true },
  { name: "Ironworks Strength Club", category: "Gym", area: "Wakad", rating: 4.7, reviews: 256, site: "ironworks-strength-club", stage: "proposal" },
  { name: "Pulse Pilates Pune", category: "Gym", area: "Kalyani Nagar", rating: 4.9, reviews: 118, site: "pulse-pilates-pune", instagram: true },
  { name: "Joshi & Apte Chartered Accountants", category: "Accountant", area: "Shivajinagar", rating: 4.3, reviews: 41, site: "joshi-apte-ca", stage: "contacted" },
  { name: "Sahyadri Physiotherapy", category: "Physiotherapist", area: "Hadapsar", rating: 4.6, reviews: 164, site: "sahyadri-physiotherapy", stage: "won" },
  { name: "Misal Katta", category: "Restaurant", area: "Sadashiv Peth", rating: 4.4, reviews: 1932, site: null, instagram: true },
  { name: "Okra & Ember Kitchen", category: "Restaurant", area: "Baner", rating: 4.2, reviews: 604, site: "okra-ember-kitchen", instagram: true },
  { name: "Studio Vasant Interiors", category: "Interior designer", area: "Pashan", rating: 4.7, reviews: 58, site: "studio-vasant-interiors", skipAudit: true },
  { name: "Greenleaf Veterinary Care", category: "Veterinarian", area: "Kharadi", rating: 4.5, reviews: 197, site: "greenleaf-veterinary-care", skipAudit: true },
];

const DRAFTS: { business: string; status: "draft" | "approved"; subject: string; body: string }[] = [
  {
    business: "Baner Orthodontic Centre",
    status: "draft",
    subject: "Your appointment page on a phone",
    body: "Hello,\n\nI was looking at orthodontists around Baner and opened your site on my phone. The treatments are explained well, but I could not find a way to ask for an appointment without scrolling to the very bottom and calling.\n\nI build websites for clinics in Pune. If it is useful, I can send a one-page sketch of how the booking request could sit at the top of the page.\n\nNo obligation either way.",
  },
  {
    business: "Okra & Ember Kitchen",
    status: "draft",
    subject: "A small thing about your menu page",
    body: "Hello,\n\nYour reviews are strong, so people are clearly looking you up. On the site, the menu loads as a single large image, which means it is slow on mobile data and cannot be found by search.\n\nI could turn it into a proper page in a couple of days. Happy to show an example first if you would like to see one.",
  },
  {
    business: "Pulse Pilates Pune",
    status: "approved",
    subject: "Trial class sign-ups",
    body: "Hello,\n\nI came across the studio through your Instagram. The website does not mention the trial class anywhere, and that is usually the first thing someone new wants to know.\n\nI put together sites for studios like yours. If you are open to it, I can share a short outline of what a trial sign-up page would look like.",
  },
];

function slugToUrl(slug: string): string {
  return `https://www.${slug}.example`;
}

async function main() {
  const slug = appConfig.guest.workspaceSlug;

  if (slug === appConfig.defaultWorkspaceSlug) {
    throw new Error(
      `GUEST_WORKSPACE_SLUG ("${slug}") is the same as the default workspace. ` +
        "The demo must be a separate workspace. Set GUEST_WORKSPACE_SLUG to something else.",
    );
  }

  const existing = await prisma.workspace.findUnique({ where: { slug } });

  if (existing) {
    // Proof that this is ours to rebuild: no members, and nothing in it that
    // came from anywhere but this script.
    const [members, foreign] = await Promise.all([
      prisma.user.count({ where: { workspaceId: existing.id } }),
      prisma.business.count({ where: { workspaceId: existing.id, source: { not: SOURCE } } }),
    ]);
    if (members > 0 || foreign > 0) {
      throw new Error(
        `Workspace "${slug}" has ${members} member(s) and ${foreign} record(s) this script did not create. ` +
          "Refusing to rebuild it. Point GUEST_WORKSPACE_SLUG at an unused slug.",
      );
    }
    await prisma.workspace.delete({ where: { id: existing.id } });
    console.log(`Removed the previous demo workspace "${slug}".`);
  }

  const workspace = await prisma.workspace.create({
    data: { slug, name: "Demo workspace" },
  });

  const campaign = await prisma.campaign.create({
    data: {
      workspaceId: workspace.id,
      name: "Sample: local services in Pune",
      status: "completed",
      provider: SOURCE,
      isMock: true,
      category: "Local services",
      city: "Pune",
      targetCount: SAMPLES.length,
      discovered: SAMPLES.length,
      startedAt: new Date(),
      completedAt: new Date(),
    },
  });

  const auditor = new MockAuditProvider();
  const byName = new Map<string, string>();
  let audited = 0;

  for (const [i, sample] of SAMPLES.entries()) {
    const website = sample.site ? slugToUrl(sample.site) : null;
    const handle = sample.name.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const phone = `+91 00000 1${String(i).padStart(4, "0")}`;

    const business = await prisma.business.create({
      data: {
        workspaceId: workspace.id,
        campaignId: campaign.id,
        name: sample.name,
        category: sample.category,
        address: `${12 + i * 7}, ${sample.area} Road, ${sample.area}, Pune`,
        city: "Pune",
        area: sample.area,
        phone,
        email: sample.site ? `hello@${sample.site}.example` : null,
        website,
        instagram: sample.instagram ? `https://instagram.example/${handle}` : null,
        rating: sample.rating,
        reviewCount: sample.reviews,
        source: SOURCE,
        isMock: true,
        dedupeKey: dedupeKey({ name: sample.name, city: "Pune", phone, website }),
      },
    });

    const prospect = await prisma.prospect.create({
      data: {
        workspaceId: workspace.id,
        businessId: business.id,
        campaignId: campaign.id,
        leadSource: SOURCE,
      },
    });
    byName.set(sample.name, prospect.id);

    if (!sample.skipAudit) {
      if (website) {
        const result = await auditor.inspect(website, { seed: sample.site ?? website });
        const { scores, findings } = interpretAudit(result.signals);
        await prisma.websiteAudit.create({
          data: {
            prospectId: prospect.id,
            url: website,
            status: "complete",
            engine: result.engine,
            isMock: true,
            httpStatus: result.signals.fetch.httpStatus,
            https: result.signals.fetch.https,
            loadMs: result.signals.fetch.loadMs,
            pageBytes: result.signals.fetch.bytes,
            redirected: result.signals.fetch.redirected,
            finalUrl: result.signals.fetch.finalUrl,
            scorePerformance: scores.performance,
            scoreAccessibility: scores.accessibility,
            scoreBestPractices: scores.bestPractices,
            scoreSeo: scores.seo,
            scoreUx: scores.ux,
            scoreTechnical: scores.technical,
            scoreOverall: scores.overall,
            signalsJson: toJson(result.signals),
            completedAt: new Date(),
            findings: {
              create: findings.map((f) => ({
                category: f.category,
                severity: f.severity,
                title: f.title,
                whatIsWrong: f.whatIsWrong,
                whyItMatters: f.whyItMatters,
                recommendation: f.recommendation,
                effort: f.effort,
                impact: f.impact,
                evidence: f.evidence ?? null,
                source: f.source ?? "heuristic",
              })),
            },
          },
        });
        await prisma.prospect.update({
          where: { id: prospect.id },
          data: { websiteScore: scores.overall, stage: "researched" },
        });
      } else {
        await prisma.websiteAudit.create({
          data: {
            prospectId: prospect.id,
            url: null,
            status: "complete",
            engine: "no-website",
            isMock: true,
            scorePerformance: NO_WEBSITE_SCORES.performance,
            scoreAccessibility: NO_WEBSITE_SCORES.accessibility,
            scoreBestPractices: NO_WEBSITE_SCORES.bestPractices,
            scoreSeo: NO_WEBSITE_SCORES.seo,
            scoreUx: NO_WEBSITE_SCORES.ux,
            scoreTechnical: NO_WEBSITE_SCORES.technical,
            scoreOverall: NO_WEBSITE_SCORES.overall,
            completedAt: new Date(),
            findings: {
              create: noWebsiteFindings(sample.name).map((f) => ({
                category: f.category,
                severity: f.severity,
                title: f.title,
                whatIsWrong: f.whatIsWrong,
                whyItMatters: f.whyItMatters,
                recommendation: f.recommendation,
                effort: f.effort,
                impact: f.impact,
                evidence: f.evidence ?? null,
                source: f.source ?? "heuristic",
              })),
            },
          },
        });
        await prisma.prospect.update({
          where: { id: prospect.id },
          data: { websiteScore: 0, stage: "researched" },
        });
      }
      audited += 1;
    }

    // The production scorer, on the sample record.
    await rescoreProspect(workspace.id, prospect.id);

    if (sample.stage) {
      await prisma.prospect.update({
        where: { id: prospect.id },
        data: {
          stage: sample.stage,
          lastContactAt: new Date(Date.now() - (i + 1) * 36 * 60 * 60 * 1000),
        },
      });
    }
  }

  await prisma.campaign.update({
    where: { id: campaign.id },
    data: { audited },
  });

  for (const draft of DRAFTS) {
    const prospectId = byName.get(draft.business);
    const sample = SAMPLES.find((s) => s.name === draft.business);
    if (!prospectId || !sample?.site) continue;
    await prisma.outreachMessage.create({
      data: {
        prospectId,
        channel: "email",
        subject: draft.subject,
        body: draft.body,
        status: draft.status,
        recipient: `hello@${sample.site}.example`,
        // Written by hand for the demo. Saying a model wrote it would be false.
        generatedByAI: false,
        approvedAt: draft.status === "approved" ? new Date() : null,
        events: { create: [{ type: "created", detail: "Sample draft written for the demo." }] },
      },
    });
  }

  await prisma.notification.create({
    data: {
      workspaceId: workspace.id,
      type: "demo.seeded",
      title: "This workspace holds sample data",
      body: "Fourteen made-up businesses, scored by the same rules a real workspace uses.",
      level: "info",
      link: "/prospects",
    },
  });

  console.log(
    `Demo workspace "${slug}" ready: ${SAMPLES.length} sample businesses, ${audited} audited, ${DRAFTS.length} drafts.`,
  );
  console.log("Guests can open it once GUEST_MODE=true is set on the deployment.");
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
