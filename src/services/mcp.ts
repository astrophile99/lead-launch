import { z } from "zod";
import { prisma } from "@/db/client";
import { assertCanWrite, type WorkspaceContext } from "@/db/workspace";
import { requireMessageAccess, requireProspectAccess } from "@/lib/authz";
import { AppError } from "@/lib/errors";
import { normaliseStage } from "@/config/pipeline";
import { logActivity } from "./activity";
import { getLeadPool } from "./lead-pool";
import { emailBriefFor, recordReply, saveWrittenEmail } from "./outreach";
import { listQueue, prospectTimeline } from "./outreach-queue";

/**
 * The tools Claude can call over MCP.
 *
 * Claude reads leads and writes drafts. It cannot send, approve, build,
 * discover or spend: none of those has a tool, so no prompt, no crawled page
 * and no inbound email can make it do one. Approving and sending stay in the
 * app, pressed by a person.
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
