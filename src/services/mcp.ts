import { z } from "zod";
import { prisma } from "@/db/client";
import { assertCanWrite, type WorkspaceContext } from "@/db/workspace";
import { requireMessageAccess, requireProspectAccess } from "@/lib/authz";
import { AppError } from "@/lib/errors";
import { assertRate } from "@/lib/rate-limit";
import { appConfig } from "@/config/app";
import { normaliseStage, PIPELINE_STAGES, PROSPECT_PRIORITIES } from "@/config/pipeline";
import { logActivity } from "./activity";
import { getCategoryBreakdown, getFunnel, getOverview } from "./analytics";
import { auditProspect } from "./audit";
import { campaignCostLabel, createCampaign } from "./discovery";
import { getLeadPool, prepareLeads } from "./lead-pool";
import { emailBriefFor, recordReply, saveWrittenEmail } from "./outreach";
import { listQueue, prospectTimeline } from "./outreach-queue";
import { setProspectStage } from "./prospect-updates";
import { listProspects } from "./prospects";
import { getUsage } from "./provider-usage";
import { completeTask } from "./tasks";

/**
 * The tools Claude can call over MCP.
 *
 * Claude can work the whole CRM: find and update prospects, move them along
 * the pipeline, keep tasks, research sites and write drafts. It cannot send,
 * approve, build, delete a record or spend: none of those has a tool, so no
 * prompt, no crawled page and no inbound email can make it do one. A lead
 * search can be proposed, but only a person can run it, in the app.
 *
 * Contact details (addresses, phone numbers) are left out of every result.
 * Writing a good email does not need them, and the app already knows where
 * each draft is going.
 */

const VARIANTS = ["short", "normal", "detailed", "followup1"] as const;

type Tool = {
  name: string;
  description: string;
  input: z.ZodType;
  writes: boolean;
  run: (ctx: WorkspaceContext, args: never) => Promise<unknown>;
};

const id = z.string().min(1).max(64);

function tool<S extends z.ZodType>(t: {
  name: string;
  description: string;
  input: S;
  writes: boolean;
  run: (ctx: WorkspaceContext, args: z.infer<S>) => Promise<unknown>;
}): Tool {
  return t as Tool;
}

export const MCP_TOOLS: Tool[] = [
  tool({
    name: "today",
    description:
      "Today's lead pool: twice as many lawful, researched leads as there are sends left on the next sending day, ranked by how likely each is to become a client, with the factors behind each score. Start here.",
    input: z.object({}),
    writes: false,
    run: async (ctx) => {
      const pool = await getLeadPool(ctx.workspaceId);
      const lead = (l: (typeof pool.ready)[number]) => ({
        prospectId: l.prospectId,
        name: l.name,
        city: l.city,
        country: l.country,
        website: l.website,
        stage: l.stage,
        score: l.score,
        breakdown: l.breakdown,
        legalForm: l.legalFormLabel,
        legalNote: l.legalNote,
        highlights: l.highlights,
        readiness: l.readiness,
        nextStep: l.nextStep,
        draft: l.draft,
      });
      return {
        sending: { blocked: pool.sending.blockedCode ?? null, cap: pool.sending.cap },
        day: pool.day,
        target: pool.target,
        ready: pool.ready.map(lead),
        // The not-yet-prepared tail can run to hundreds; Claude needs the
        // counts and the next few, not every one.
        preparing: {
          total: pool.preparing.length,
          byReadiness: pool.preparing.reduce<Record<string, number>>((acc, l) => {
            acc[l.readiness] = (acc[l.readiness] ?? 0) + 1;
            return acc;
          }, {}),
          next: pool.preparing.slice(0, 10).map((l) => ({
            prospectId: l.prospectId,
            name: l.name,
            city: l.city,
            score: l.score,
            readiness: l.readiness,
            nextStep: l.nextStep,
          })),
        },
        callOnly: pool.callOnly,
        noEmail: pool.noEmail,
        shortfall: pool.shortfall,
        suggestion: pool.suggestion,
      };
    },
  }),

  tool({
    name: "get_prospect",
    description:
      "One prospect in full: the business, its stage and scores, the latest website audit's findings, every message so far with its status, and recent notes.",
    input: z.object({ prospectId: id }),
    writes: false,
    run: async (ctx, { prospectId }) => {
      const { prospect } = await requireProspectAccess(prospectId, ctx);
      const b = prospect.business;
      const [audit, timeline, notes] = await Promise.all([
        prisma.websiteAudit.findFirst({
          where: { prospectId, status: "complete" },
          orderBy: { startedAt: "desc" },
          select: {
            url: true,
            scoreOverall: true,
            startedAt: true,
            findings: {
              select: { severity: true, category: true, title: true, whatIsWrong: true, whyItMatters: true, recommendation: true },
            },
          },
        }),
        prospectTimeline(ctx.workspaceId, prospectId),
        prisma.note.findMany({
          where: { prospectId },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: { body: true, createdAt: true },
        }),
      ]);
      return {
        prospectId,
        stage: normaliseStage(prospect.stage),
        priority: prospect.priority,
        scores: {
          opportunity: prospect.opportunityScore,
          website: prospect.websiteScore,
          contactability: prospect.contactabilityScore,
        },
        business: {
          name: b.name,
          category: b.category,
          city: b.city,
          area: b.area,
          country: b.country,
          website: b.website,
          rating: b.rating,
          reviewCount: b.reviewCount,
          contactName: b.contactName,
          legalForm: b.legalForm,
          legalEntityName: b.legalEntityName,
          hasEmail: Boolean(b.email),
        },
        audit,
        messages: timeline,
        notes,
      };
    },
  }),

  tool({
    name: "email_brief",
    description:
      "Everything needed to write one email for a prospect: whether the law of its country allows emailing it, the writing rules, the facts (problems worth naming with their cost and fix, the sender, the offer, the word limit), and the frame the app adds around your text word for word. Read this before save_draft.",
    input: z.object({ prospectId: id, variant: z.enum(VARIANTS).default("normal") }),
    writes: false,
    run: async (ctx, { prospectId, variant }) => {
      await requireProspectAccess(prospectId, ctx);
      return emailBriefFor(ctx.workspaceId, prospectId, variant);
    },
  }),

  tool({
    name: "list_drafts",
    description:
      "The outreach queue: drafts waiting for review, approved emails waiting to be sent, or first emails whose follow-up is due.",
    input: z.object({
      state: z.enum(["needs-review", "approved", "follow-up-due"]).default("needs-review"),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    writes: false,
    run: async (ctx, { state, limit }) => {
      const res = await listQueue(ctx.workspaceId, { state, channel: "email", q: "" }, { pageSize: limit });
      return res.rows.map((r) => ({
        messageId: r.id,
        prospectId: r.prospectId,
        businessName: r.businessName,
        city: r.city,
        variant: r.variant,
        status: r.status,
        subject: r.subject,
        body: r.body,
        writtenBy: r.provider,
        uniqueness: r.uniqueness,
        createdAt: r.createdAt,
      }));
    },
  }),

  tool({
    name: "save_draft",
    description:
      "Saves an email you wrote as a DRAFT for the person to review, approve and send in the app. This never sends. Pass only the middle of the email (problem, cost, offer): the greeting, call to action, sign-off, opt-out line and any postal address are added by the app, and any you include are removed. Replaces this prospect's existing unsent draft at the same step, which then needs approving again. The result reports how close the text is to other businesses' emails; if tooSimilar is true, rewrite avoiding sharedPhrases.",
    input: z.object({
      prospectId: id,
      variant: z.enum(VARIANTS).default("normal"),
      subject: z.string().trim().max(120).optional(),
      body: z.string().trim().min(20).max(4000),
      observations: z.array(z.string().max(400)).max(10).default([]),
    }),
    writes: true,
    run: async (ctx, a) => {
      await requireProspectAccess(a.prospectId, ctx);
      return saveWrittenEmail(ctx.workspaceId, a.prospectId, {
        variant: a.variant,
        subject: a.subject ?? null,
        body: a.body,
        observations: a.observations,
        writer: "claude-mcp",
      });
    },
  }),

  tool({
    name: "mark_reply",
    description: "Records that a prospect replied to a sent email. Moves the prospect to Responded.",
    input: z.object({ messageId: id, note: z.string().trim().max(1000).optional() }),
    writes: true,
    run: async (ctx, { messageId, note }) => {
      const { message } = await requireMessageAccess(messageId, ctx);
      if (!message.sentAt) {
        throw new AppError({
          kind: "conflict",
          message: "That message was never sent, so it cannot have a reply.",
          remedy: "Pass the id of a sent email (get_prospect lists them).",
        });
      }
      await recordReply(ctx.workspaceId, messageId, note);
      return { messageId, status: "replied" };
    },
  }),

  tool({
    name: "add_note",
    description: "Adds a note to a prospect, visible on its page in the app.",
    input: z.object({ prospectId: id, body: z.string().trim().min(1).max(4000) }),
    writes: true,
    run: async (ctx, { prospectId, body }) => {
      await requireProspectAccess(prospectId, ctx);
      await prisma.note.create({ data: { prospectId, body, authorId: ctx.userId } });
      await logActivity({ workspaceId: ctx.workspaceId, prospectId, type: "prospect.note", message: "Note added by Claude." });
      return { prospectId, saved: true };
    },
  }),

  /* ------------------------------------------------------- the rest of the CRM */

  tool({
    name: "search_prospects",
    description:
      "Search and filter every prospect on file. isMock marks dummy records: never present those as real leads. Use this to find a prospectId.",
    input: z.object({
      q: z.string().trim().max(80).default("").describe("Name, category, area, city or tag"),
      stage: z.enum(["all", ...PIPELINE_STAGES]).default("all"),
      website: z.enum(["all", "has", "none", "poor", "good"]).default("all"),
      score: z.enum(["all", "high", "medium", "weak"]).default("all"),
      contact: z.enum(["all", "email", "phone", "instagram"]).default("all"),
      recency: z.enum(["all", "7d", "30d"]).default("all"),
      tag: z.string().trim().max(40).default("all"),
      campaignId: z.string().max(64).default("all"),
      sort: z.enum(["opportunity", "website", "rating", "reviews", "name", "recent", "value"]).default("opportunity"),
      page: z.number().int().min(1).max(1000).default(1),
      pageSize: z.number().int().min(10).max(50).default(25),
    }),
    writes: false,
    run: async (ctx, { sort, page, pageSize, campaignId, ...f }) => {
      const res = await listProspects(ctx.workspaceId, {
        filters: { ...f, campaign: campaignId },
        sort,
        page,
        pageSize,
      });
      return { ...res, rows: res.rows.map(({ id: prospectId, ...r }) => ({ prospectId, ...r })) };
    },
  }),

  tool({
    name: "set_stage",
    description:
      "Moves a prospect along the sales pipeline. Only record what actually happened, as the user told you or the records show.",
    input: z.object({ prospectId: id, stage: z.enum(PIPELINE_STAGES) }),
    writes: true,
    run: (ctx, { prospectId, stage }) => setProspectStage(ctx.workspaceId, prospectId, stage, "Claude"),
  }),

  tool({
    name: "update_prospect",
    description:
      "Updates a prospect's priority, estimated value or service type. Priority low leaves it out of the lead pool. Only the fields you pass change.",
    input: z
      .object({
        prospectId: id,
        priority: z.enum(PROSPECT_PRIORITIES).optional(),
        estimatedValue: z.number().int().min(0).max(100_000_000).nullable().optional(),
        serviceType: z.string().trim().max(80).nullable().optional(),
      }),
    writes: true,
    run: async (ctx, { prospectId, ...patch }) => {
      await requireProspectAccess(prospectId, ctx);
      await prisma.prospect.update({ where: { id: prospectId }, data: patch });
      return { prospectId, ...patch };
    },
  }),

  tool({
    name: "list_tasks",
    description: "Open tasks, soonest due first, with the prospect each belongs to.",
    input: z.object({
      prospectId: id.optional(),
      kind: z.enum(["all", "manual", "suggested", "call"]).default("all"),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    writes: false,
    run: async (ctx, { prospectId, kind, limit }) => {
      const where = {
        workspaceId: ctx.workspaceId,
        status: "open",
        ...(prospectId ? { prospectId } : {}),
        ...(kind === "all" ? {} : { kind }),
      };
      const [total, rows] = await Promise.all([
        prisma.task.count({ where }),
        prisma.task.findMany({
          where,
          orderBy: { dueAt: "asc" },
          take: limit,
          select: {
            id: true,
            title: true,
            kind: true,
            dueAt: true,
            prospectId: true,
            prospect: { select: { business: { select: { name: true, isMock: true } } } },
          },
        }),
      ]);
      return {
        total,
        tasks: rows.map(({ id: taskId, prospect, ...t }) => ({
          taskId,
          ...t,
          businessName: prospect?.business.name ?? null,
          isMock: prospect?.business.isMock ?? false,
        })),
      };
    },
  }),

  tool({
    name: "create_task",
    description: "Adds a task, for one prospect or for the workspace.",
    input: z.object({
      prospectId: id.optional(),
      title: z.string().trim().min(1).max(160),
      dueInDays: z.number().int().min(0).max(365).default(1),
    }),
    writes: true,
    run: async (ctx, { prospectId, title, dueInDays }) => {
      if (prospectId) await requireProspectAccess(prospectId, ctx);
      const task = await prisma.task.create({
        data: {
          workspaceId: ctx.workspaceId,
          prospectId: prospectId ?? null,
          title,
          kind: "manual",
          dueAt: new Date(Date.now() + dueInDays * 86_400_000),
        },
        select: { id: true, dueAt: true },
      });
      return { taskId: task.id, title, dueAt: task.dueAt };
    },
  }),

  tool({
    name: "complete_task",
    description: "Marks a task done. Only when the user says it is, or you did it.",
    input: z.object({ taskId: id }),
    writes: true,
    run: async (ctx, { taskId }) => {
      const owned = await prisma.task.count({ where: { id: taskId, workspaceId: ctx.workspaceId } });
      if (!owned) throw new AppError({ kind: "not-found", message: "Task not found.", remedy: "Call list_tasks again." });
      await completeTask(taskId);
      return { taskId, status: "done" };
    },
  }),

  tool({
    name: "tag_prospects",
    description: "Adds a tag to prospects, or takes it off them. A tag that does not exist is created when adding.",
    input: z.object({
      prospectIds: z.array(id).min(1).max(100),
      tag: z.string().trim().min(1).max(40),
      remove: z.boolean().default(false),
    }),
    writes: true,
    run: async (ctx, { prospectIds, tag, remove }) => {
      const owned = await prisma.prospect.findMany({
        where: { id: { in: prospectIds }, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (owned.length === 0) {
        throw new AppError({ kind: "not-found", message: "None of those prospects exist.", remedy: "Call search_prospects." });
      }
      const ids = owned.map((p) => p.id);
      if (remove) {
        const { count } = await prisma.prospectTag.deleteMany({
          where: { prospectId: { in: ids }, tag: { workspaceId: ctx.workspaceId, name: tag } },
        });
        return { tag, removedFrom: count };
      }
      const row = await prisma.tag.upsert({
        where: { workspaceId_name: { workspaceId: ctx.workspaceId, name: tag } },
        create: { workspaceId: ctx.workspaceId, name: tag },
        update: {},
      });
      const { count } = await prisma.prospectTag.createMany({
        data: ids.map((prospectId) => ({ prospectId, tagId: row.id })),
        skipDuplicates: true,
      });
      return { tag, addedTo: count };
    },
  }),

  tool({
    name: "prepare_leads",
    description:
      "Gets the best unprepared leads ready: reads their websites, checks UK legal form, audits and rescores them. Free, a few at a time, up to a minute or two. Call again for more. Run it only when the user wants more leads ready.",
    input: z.object({ limit: z.number().int().min(1).max(4).default(3) }),
    writes: true,
    run: async (ctx, { limit }) => {
      assertRate(`mcp-crawl:${ctx.workspaceId}`, 10, 60_000, "website research");
      return prepareLeads(ctx.workspaceId, { limit });
    },
  }),

  tool({
    name: "audit_prospect",
    description:
      "Visits one prospect's website and audits it again. Free, takes up to a minute. get_prospect already has the last audit, so run this only when asked or when there is none.",
    input: z.object({ prospectId: id }),
    writes: true,
    run: async (ctx, { prospectId }) => {
      await requireProspectAccess(prospectId, ctx);
      assertRate(`mcp-crawl:${ctx.workspaceId}`, 10, 60_000, "website audit");
      return auditProspect(ctx.workspaceId, prospectId);
    },
  }),

  tool({
    name: "analytics",
    description:
      "How the business is doing: totals, pipeline value, the funnel from discovered to won, categories, and spend on outside services. mockProspects counts dummy records included in the totals.",
    input: z.object({}),
    writes: false,
    run: async (ctx) => {
      const [overview, funnel, categories, usage] = await Promise.all([
        getOverview(ctx.workspaceId),
        getFunnel(ctx.workspaceId),
        getCategoryBreakdown(ctx.workspaceId),
        getUsage(ctx.workspaceId),
      ]);
      return { overview, funnel, categories: categories.slice(0, 20), usageThisMonth: usage };
    },
  }),

  tool({
    name: "list_searches",
    description: "Lead searches, newest first: what each looked for, what it found, and those still waiting for the user to run.",
    input: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
    writes: false,
    run: (ctx, { limit }) =>
      prisma.campaign.findMany({
        where: { workspaceId: ctx.workspaceId },
        orderBy: { createdAt: "desc" },
        take: limit,
        select: {
          id: true, name: true, status: true, provider: true, category: true, city: true, area: true, country: true,
          targetCount: true, websiteFilter: true, discovered: true, duplicates: true, audited: true, createdAt: true,
        },
      }),
  }),

  tool({
    name: "propose_search",
    description:
      "Sets up a search for new leads and returns a link. It does NOT run: nothing is fetched or spent until the user opens the link and presses Run this search. Tell them the cost and give them the link. Countries where cold email is not lawful are refused.",
    input: z.object({
      category: z.string().trim().min(2).max(80),
      city: z.string().trim().min(2).max(80),
      country: z.string().trim().min(2).max(60),
      area: z.string().trim().max(80).optional(),
      targetCount: z.number().int().min(1).max(100).default(20),
      websiteFilter: z.enum(["any", "none", "poor", "good"]).default("any"),
      provider: z.enum(["openstreetmap", "scavio"]).default("openstreetmap")
        .describe("openstreetmap is free; scavio costs credits but has ratings and finds more"),
    }),
    writes: true,
    run: async (ctx, { provider, ...a }) => {
      assertRate(`mcp-search:${ctx.workspaceId}`, 10, 60_000, "search proposals");
      const campaign = await createCampaign(ctx.workspaceId, {
        ...a,
        name: `${a.category} in ${a.city}`,
        autoAudit: true,
        providerId: provider,
      });
      return {
        searchId: campaign.id,
        status: "waiting for the user to run it",
        cost: campaignCostLabel(campaign.provider),
        link: `${appConfig.appUrl.replace(/\/$/, "")}/discover/${campaign.id}`,
      };
    },
  }),
];

export function listMcpTools() {
  return MCP_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(t.input, { io: "input" }),
    annotations: { readOnlyHint: !t.writes, destructiveHint: false, openWorldHint: false },
  }));
}

/** Runs one tool. Input is validated here; a write needs a role that may write. */
export async function callMcpTool(ctx: WorkspaceContext, name: string, rawArgs: unknown): Promise<unknown> {
  const t = MCP_TOOLS.find((x) => x.name === name);
  if (!t) {
    throw new AppError({ kind: "not-found", message: `There is no tool called "${name}".`, remedy: "List the tools again." });
  }
  const parsed = t.input.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    throw new AppError({
      kind: "invalid-input",
      message: `The arguments for ${name} are not valid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`,
      remedy: "Check the tool's input schema and call it again.",
    });
  }
  if (t.writes) assertCanWrite(ctx);
  return t.run(ctx, parsed.data as never);
}
