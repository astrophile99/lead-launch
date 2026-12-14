import "dotenv/config";

import { readFileSync } from "node:fs";
import { z } from "zod";

import { appConfig } from "../src/config/app";
import { prisma } from "../src/db/client";
import { toJson } from "../src/lib/json";
import { dedupeKey, hostOf, normalisePhone, normaliseUrl, slugify } from "../src/lib/utils";

/**
 * Import leads researched outside the app: by hand, or by an earlier tool.
 *
 *   npx tsx scripts/import-leads.ts --workspace <slug> [--file leads.json] [--sellbird register.csv] [--apply]
 *
 * Without --apply nothing is written: it lists what it would create and what
 * it already has. The data files hold real practices, so they live in the
 * git-ignored docs/handoff/ folder and never in this repository.
 *
 * What it will and won't claim:
 * - A legal form a person checked (CQC, the site footer) is recorded as set by
 *   hand, with the evidence quoted, so a crawl cannot overwrite it.
 * - An email sent by hand outside the app is recorded as sent with the time it
 *   went, `transport: "manual"` and no provider id, and its event says the app
 *   did not send it. That is the same record "Mark as sent by hand" makes, and
 *   it is what keeps follow-up timing and "never cold-email twice" honest.
 * - Drafts arrive as drafts. Approval and sending stay with a person.
 * - A business it already has is left alone; only a missing sent record is
 *   added to it. Running it twice creates nothing the second time.
 */

const LEGAL_FORMS = ["limited", "llp", "public_body", "sole_trader", "partnership", "unknown"] as const;

const Lead = z.object({
  name: z.string().min(1),
  city: z.string().min(1),
  area: z.string().optional(),
  address: z.string().optional(),
  country: z.string().optional(),
  category: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().email().optional(),
  website: z.string().optional(),
  contactName: z.string().optional(),
  rating: z.number().min(0).max(5).optional(),
  reviewCount: z.number().int().min(0).optional(),
  legal: z
    .object({
      form: z.enum(LEGAL_FORMS),
      entity: z.string().optional(),
      evidence: z.string().optional(),
      checkedOn: z.string().date().optional(),
    })
    .optional(),
  tags: z.array(z.string()).default([]),
  note: z.string().optional(),
  sent: z
    .array(z.object({ at: z.string().datetime(), to: z.string().email(), subject: z.string(), body: z.string() }))
    .default([]),
  drafts: z.array(z.object({ to: z.string().email(), subject: z.string(), body: z.string() })).default([]),
  tasks: z
    .array(
      z.object({
        title: z.string(),
        detail: z.string().optional(),
        kind: z.enum(["manual", "call"]).default("manual"),
        due: z.string().datetime().optional(),
      }),
    )
    .default([]),
});
type Lead = z.infer<typeof Lead>;

const LeadFile = z.object({
  defaults: z.object({ country: z.string(), category: z.string() }).partial().default({}),
  leads: z.array(Lead),
});

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

/** RFC 4180: quoted fields may hold commas, quotes ("") and newlines. */
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") endField();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      endRow();
    } else field += c;
  }
  if (field || row.length) endRow();
  const [head, ...body] = rows.filter((r) => r.some((v) => v.trim()));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

/** A Sellbird company register row, as a lead with nothing checked yet. */
function fromSellbird(row: Record<string, string>): Lead {
  const [city, country] = (row.area || "").split(",").map((s) => s.trim());
  // Drop tracking parameters (utm_*) but keep the path the listing pointed at.
  let website: string | undefined;
  try {
    const u = new URL(row.website);
    website = u.origin + u.pathname;
  } catch {
    website = undefined;
  }
  return Lead.parse({
    name: row.company,
    city: city || "Unknown",
    country: country === "UK" ? "United Kingdom" : country || undefined,
    category: row.sector || undefined,
    website,
    tags: ["Sellbird Dec 3"],
    note: `Found by an earlier Sellbird run on ${row.first_found} (Scavio Maps). Not checked: no contacts, no legal form.${
      row.contact_form ? ` Contact form: ${row.contact_form}` : ""
    }`,
  });
}

type Known = {
  id: string;
  prospectId: string | null;
  key: string;
  site: string | null;
  phone: string | null;
  name: string;
};

/** Same page, or the same domain where one side is only the home page. */
function sameSite(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [ha, pa] = [a.split("/")[0], a.slice(a.split("/")[0].length)];
  const [hb, pb] = [b.split("/")[0], b.slice(b.split("/")[0].length)];
  return ha === hb && (!pa || !pb);
}

/**
 * The page a listing points at, not just its domain: chains (mydentist, Bupa)
 * put every branch on one domain, and matching on the host alone merged a
 * Manchester branch into a Birmingham one.
 */
function siteOf(url: string | null | undefined): string | null {
  const host = hostOf(url);
  if (!host || !url) return null;
  try {
    const path = new URL(url.startsWith("http") ? url : `https://${url}`).pathname.replace(/\/+$/, "").toLowerCase();
    return host + path;
  } catch {
    return host;
  }
}

async function main() {
  const slug = arg("workspace");
  const apply = process.argv.includes("--apply");
  const file = arg("file") ?? "docs/handoff/import/leads.json";
  const sellbird = arg("sellbird");

  const workspaces = await prisma.workspace.findMany({
    select: { slug: true, name: true, _count: { select: { prospects: true } } },
  });
  if (!slug) {
    console.log("Pass --workspace <slug>. Workspaces:");
    for (const w of workspaces) console.log(`  ${w.slug}  (${w.name}, ${w._count.prospects} prospects)`);
    return;
  }
  if (slug === appConfig.guest.workspaceSlug) {
    throw new Error(`"${slug}" is the guest workspace. Real businesses never go there.`);
  }
  const workspace = await prisma.workspace.findUnique({ where: { slug } });
  if (!workspace) throw new Error(`No workspace "${slug}".`);

  const parsed = LeadFile.parse(JSON.parse(readFileSync(file, "utf8")));
  const leads: (Lead & { source: string; externalId?: string })[] = parsed.leads.map((l) => ({
    ...l,
    country: l.country ?? parsed.defaults.country,
    category: l.category ?? parsed.defaults.category,
    source: "import:handoff",
  }));
  if (sellbird) {
    for (const row of parseCsv(readFileSync(sellbird, "utf8"))) {
      const placeId = /place_id:([\w-]+)/.exec(row.found_via ?? "")?.[1];
      leads.push({ ...fromSellbird(row), source: "import:sellbird", externalId: placeId });
    }
  }

  const existing = await prisma.business.findMany({
    where: { workspaceId: workspace.id },
    select: {
      id: true,
      name: true,
      city: true,
      dedupeKey: true,
      website: true,
      phone: true,
      prospect: { select: { id: true } },
    },
  });
  const known: Known[] = existing.map((b) => ({
    id: b.id,
    prospectId: b.prospect?.id ?? null,
    key: b.dedupeKey,
    site: siteOf(b.website),
    phone: normalisePhone(b.phone),
    name: `${slugify(b.name)}|${slugify(b.city)}`,
  }));
  const match = (l: Lead) => {
    const site = siteOf(l.website);
    const phone = normalisePhone(l.phone);
    const name = `${slugify(l.name)}|${slugify(l.city)}`;
    return known.find(
      (k) => (site && sameSite(k.site, site)) || (phone && k.phone === phone) || k.name === name,
    );
  };
  // The app's key is the domain when there is no phone, so two branches of a
  // chain share one. Fall back to name and city to keep both.
  const keyFor = (l: Lead) => {
    const key = dedupeKey(l);
    return known.some((k) => k.key === key) ? `nm:${slugify(l.name)}|${slugify(l.city)}` : key;
  };

  const tagIds = new Map<string, string>();
  const tagId = async (name: string) => {
    if (!tagIds.has(name)) {
      const tag = await prisma.tag.upsert({
        where: { workspaceId_name: { workspaceId: workspace.id, name } },
        update: {},
        create: { workspaceId: workspace.id, name, color: "sky" },
      });
      tagIds.set(name, tag.id);
    }
    return tagIds.get(name)!;
  };

  const tally = { created: 0, existing: 0, sentAdded: 0, drafts: 0, tasks: 0 };
  const now = new Date();

  for (const l of leads) {
    const found = match(l);
    if (found) {
      tally.existing++;
      const missingSent = [];
      for (const s of l.sent) {
        const has = found.prospectId
          ? await prisma.outreachMessage.count({
              where: { prospectId: found.prospectId, channel: "email", subject: s.subject, sentAt: { not: null } },
            })
          : 1;
        if (!has) missingSent.push(s);
      }
      console.log(`= ${l.name}: already here${missingSent.length ? `, adding ${missingSent.length} sent record(s)` : ""}`);
      if (apply && found.prospectId) {
        for (const s of missingSent) await recordSent(workspace.id, found.prospectId, s, now);
      }
      tally.sentAdded += missingSent.length;
      continue;
    }

    const key = keyFor(l);
    if (known.some((k) => k.key === key)) {
      console.log(`! ${l.name}: skipped, its name and city match a business already here`);
      continue;
    }
    known.push({
      id: "new",
      prospectId: null,
      key,
      site: siteOf(l.website),
      phone: normalisePhone(l.phone),
      name: `${slugify(l.name)}|${slugify(l.city)}`,
    });
    tally.created++;
    tally.drafts += l.drafts.length;
    tally.tasks += l.tasks.length;
    tally.sentAdded += l.sent.length;
    console.log(
      `+ ${l.name} (${l.city})${l.sent.length ? `, ${l.sent.length} sent` : ""}${
        l.drafts.length ? `, ${l.drafts.length} draft` : ""
      }${l.tasks.length ? `, ${l.tasks.length} task` : ""}`,
    );
    if (!apply) continue;

    const form = l.legal?.form ?? "unknown";
    const business = await prisma.business.create({
      data: {
        workspaceId: workspace.id,
        name: l.name,
        category: l.category ?? "Business",
        address: l.address ?? null,
        city: l.city,
        area: l.area ?? null,
        country: l.country ?? "Unknown",
        phone: l.phone ?? null,
        email: l.email ?? null,
        website: normaliseUrl(l.website),
        rating: l.rating ?? null,
        reviewCount: l.reviewCount ?? null,
        legalForm: form,
        // A person read the register or the footer, so a crawl must not
        // overwrite it. "unknown" carries the evidence but no source.
        legalFormSource: form === "unknown" ? null : "manual",
        legalFormEvidence: l.legal?.evidence ?? null,
        legalEntityName: l.legal?.entity ?? null,
        legalFormCheckedAt: l.legal?.checkedOn ? new Date(`${l.legal.checkedOn}T12:00:00Z`) : null,
        contactName: l.contactName ?? null,
        source: l.source,
        isMock: false,
        externalId: l.externalId ?? null,
        dedupeKey: key,
      },
    });
    const prospect = await prisma.prospect.create({
      data: {
        workspaceId: workspace.id,
        businessId: business.id,
        stage: l.sent.length ? "contacted" : l.legal || l.note ? "researched" : "new",
        leadSource: l.source,
      },
    });
    await prisma.activity.create({
      data: {
        workspaceId: workspace.id,
        prospectId: prospect.id,
        type: "prospect.imported",
        message: `${l.name} imported from ${l.source === "import:sellbird" ? "the Sellbird run" : "hand research"}.`,
        metaJson: toJson({ source: l.source }),
      },
    });
    if (l.note) await prisma.note.create({ data: { prospectId: prospect.id, body: l.note } });
    for (const name of l.tags) {
      await prisma.prospectTag.create({ data: { prospectId: prospect.id, tagId: await tagId(name) } });
    }
    for (const t of l.tasks) {
      await prisma.task.create({
        data: {
          workspaceId: workspace.id,
          prospectId: prospect.id,
          title: t.title,
          detail: t.detail ?? null,
          kind: t.kind,
          dueAt: t.due ? new Date(t.due) : null,
        },
      });
    }
    for (const d of l.drafts) {
      const message = await prisma.outreachMessage.create({
        data: {
          prospectId: prospect.id,
          channel: "email",
          subject: d.subject,
          body: d.body,
          status: "draft",
          recipient: d.to,
          generatedByAI: false,
        },
      });
      await prisma.outreachEvent.create({
        data: { messageId: message.id, type: "created", detail: "Written by hand outside the app and imported as a draft." },
      });
    }
    for (const s of l.sent) await recordSent(workspace.id, prospect.id, s, now);
  }

  console.log(
    `\n${apply ? "Imported" : "Dry run, nothing written"}: ${tally.created} new, ${tally.existing} already here, ` +
      `${tally.sentAdded} sent record(s), ${tally.drafts} draft(s), ${tally.tasks} task(s).` +
      (apply ? "" : "\nAdd --apply to write."),
  );
}

async function recordSent(
  workspaceId: string,
  prospectId: string,
  s: { at: string; to: string; subject: string; body: string },
  importedAt: Date,
) {
  const at = new Date(s.at);
  const message = await prisma.outreachMessage.create({
    data: {
      prospectId,
      channel: "email",
      subject: s.subject,
      body: s.body,
      status: "sent",
      recipient: s.to,
      transport: "manual",
      generatedByAI: false,
      approvedAt: at,
      sentAt: at,
      createdAt: at,
    },
  });
  await prisma.outreachEvent.create({
    data: {
      messageId: message.id,
      type: "sent",
      at,
      detail: `Sent by hand from the user's own mailbox, outside this app. Recorded by import on ${importedAt
        .toISOString()
        .slice(0, 10)}; there is no provider id.`,
    },
  });
  const prospect = await prisma.prospect.findUniqueOrThrow({ where: { id: prospectId } });
  await prisma.prospect.update({
    where: { id: prospectId },
    data: {
      stage: prospect.stage === "new" || prospect.stage === "researched" ? "contacted" : prospect.stage,
      lastContactAt: !prospect.lastContactAt || prospect.lastContactAt < at ? at : prospect.lastContactAt,
    },
  });
  await prisma.activity.create({
    data: {
      workspaceId,
      prospectId,
      type: "outreach.sent",
      message: "Sent by hand outside the app (imported).",
      metaJson: toJson({ messageId: message.id }),
      at,
    },
  });
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
