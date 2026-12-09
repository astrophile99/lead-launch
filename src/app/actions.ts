"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AI_CAPABILITIES, AI_PROVIDERS } from "@/config/ai";
import { appConfig } from "@/config/app";
import { GUEST_COOKIE, GUEST_COOKIE_MAX_AGE } from "@/config/guest";
import { forViewer } from "@/lib/guest";
import { PIPELINE_STAGES } from "@/config/pipeline";
import { SCORING_FACTORS } from "@/config/scoring";
import { prisma } from "@/db/client";
import { assertCanWrite, getWorkspaceContext } from "@/db/workspace";
import {
  requireMessageAccess,
  requireProjectAccess,
  requireProspectAccess,
  requireVersionAccess,
  requireWrite,
} from "@/lib/authz";
import { assertRate } from "@/lib/rate-limit";
import { getResearch, researchWebsite } from "@/services/research";
import { disconnectGmail, gmail, GOOGLE_SCOPES } from "@/providers/messaging";
import {
  approveForSend,
  editMessage,
  listQueue,
  parseQueueFilters,
  prospectTimeline,
  retryFailed,
  sendApproved,
} from "@/services/outreach-queue";
import { AppError, toAppError } from "@/lib/errors";
import { toJson } from "@/lib/json";
import { getDeploymentProvider } from "@/providers/deployment";
import { logActivity } from "@/services/activity";
import { createMcpToken, revokeMcpToken } from "@/services/mcp-tokens";
import { auditMany, auditProspect } from "@/services/audit";
import { createCampaign, runCampaign } from "@/services/discovery";
import { analyseOpportunity, rescoreAll, refreshSuggestedTask } from "@/services/opportunity";
import {
  approveMessage,
  draftOutreach,
  optOut,
  recordReply,
  sendMessage,
} from "@/services/outreach";
import { getSettings, updateSettings } from "@/services/settings";
import { completeTask } from "@/services/tasks";
import { generateBrief, updateBrief } from "@/services/website-brief";
import { restoreVersion } from "@/services/website-projects";
import {
  estimateBuild,
  getBuildOptions,
  setVersionApproval,
  startBuild,
} from "@/services/website-build";
import { BUILD_QUALITIES, type BuildQuality } from "@/config/build";
import { readProjectFile } from "@/agents/website-builder";
import { estimateCost } from "@/services/costs";
import { getIntegrationGroups } from "@/services/integrations";
import { listOptOuts, optOutBusiness, recordOptOut, removeOptOut } from "@/services/optouts";
import { listMessagingProviders } from "@/providers/messaging";
import { testImapConnection } from "@/providers/messaging/imap-inbox";
import { companiesHouse } from "@/providers/company-registry";
import { resolveRoute } from "@/providers/ai/router";
import { analyseStyle, deleteVoice, saveVoice, type Voice } from "@/services/voice";
import { refineMessage } from "@/services/outreach-refine";
import { LEGAL_FORMS } from "@/config/jurisdictions";
import { normalisePolicy, pacedGapMs } from "@/lib/sending-policy";
import { isValidTimeZone } from "@/lib/zoned-time";
import { verifyLegalForm, setLegalForm, type LegalFormCheck } from "@/services/compliance";
import { getLeadPool, prepareLeads, skipLead, type LeadPool, type PrepareResult } from "@/services/lead-pool";
import { checkReplies, type ReplyCheck } from "@/services/replies";
import { getSendingPolicy, sendingStatus, type SendingStatus } from "@/services/sending";
import type { AIProviderId } from "@/config/ai";
import type { OutreachChannel, WebsiteBrief } from "@/types";

/**
 * The only place the UI mutates state.
 *
 * Every action resolves the workspace context first, validates its input, and
 * returns a discriminated result rather than throwing across the RSC boundary -
 * so the caller can always render a real error together with its remedy.
 */

export type ActionResult<T = undefined> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: { kind: string; message: string; remedy: string; retryable: boolean };
    };

async function act<T>(fn: (workspaceId: string) => Promise<T>): Promise<ActionResult<T>> {
  try {
    const ctx = await getWorkspaceContext();
    assertCanWrite(ctx);
    return { ok: true, data: await fn(ctx.workspaceId) };
  } catch (e) {
    const err = toAppError(e);
    return { ok: false, error: err.toJSON() };
  }
}

/**
 * For actions that only read.
 *
 * `act` demands write access, which is right for a mutation and wrong for
 * opening a dialog: a viewer could not see build options, the outreach queue
 * or a timeline, because looking was being authorised as changing. This
 * wrapper resolves the same context, skips the write check, and redacts
 * contact details on the way out when the caller is a guest.
 */
async function read<T>(fn: (workspaceId: string) => Promise<T>): Promise<ActionResult<T>> {
  try {
    const ctx = await getWorkspaceContext();
    return { ok: true, data: forViewer(ctx, await fn(ctx.workspaceId)) };
  } catch (e) {
    const err = toAppError(e);
    return { ok: false, error: err.toJSON() };
  }
}

/* ---------------------------------------------------------------------- guest */

/**
 * Lets a visitor into the guest workspace. Bound to the "Try the demo" form.
 *
 * Sets a marker cookie and nothing else. It does not create a user, does not
 * sign anyone in, and has no effect unless the deployment enabled guest access
 * - in which case `getWorkspaceContext` admits the caller as a read-only
 * viewer of the configured workspace.
 */
export async function enterGuestAction(): Promise<void> {
  if (!appConfig.guest.enabled) redirect("/sign-in?error=demo-unavailable");

  const exists = await prisma.workspace.findUnique({
    where: { slug: appConfig.guest.workspaceSlug },
    select: { id: true },
  });
  if (!exists) redirect("/sign-in?error=demo-unavailable");

  const cookieStore = await cookies();
  cookieStore.set(GUEST_COOKIE, "1", {
    httpOnly: true,
    sameSite: "lax",
    secure: appConfig.isProduction,
    path: "/",
    maxAge: GUEST_COOKIE_MAX_AGE,
  });
  redirect("/");
}

/** Leaves the demo. Clears the marker and returns to the sign-in screen. */
export async function exitGuestAction(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(GUEST_COOKIE);
  redirect("/sign-in");
}

/* ------------------------------------------------------------------ discovery */

const campaignSchema = z.object({
  name: z.string().max(120).default(""),
  category: z.string().min(2).max(80),
  country: z.string().min(2).max(60).default("India"),
  city: z.string().min(2).max(80),
  area: z.string().max(80).nullable().optional(),
  targetCount: z.coerce.number().int().min(1).max(200),
  minRating: z.coerce.number().min(0).max(5).nullable().optional(),
  minReviews: z.coerce.number().int().min(0).max(100_000).nullable().optional(),
  websiteFilter: z.enum(["any", "none", "poor", "good"]).default("any"),
  keywords: z.string().max(120).nullable().optional(),
  autoAudit: z.boolean().default(true),
  providerId: z.string().min(1),
});

export async function launchCampaignAction(
  raw: unknown,
): Promise<ActionResult<{ campaignId: string; discovered: number; duplicates: number; audited: number }>> {
  return act(async (workspaceId) => {
    const input = campaignSchema.parse(raw);
    const campaign = await createCampaign(workspaceId, {
      ...input,
      area: input.area || null,
      minRating: input.minRating ?? null,
      minReviews: input.minReviews ?? null,
      keywords: input.keywords || null,
    });
    const progress = await runCampaign(workspaceId, campaign.id, {
      autoAudit: input.autoAudit,
    });
    revalidatePath("/discover");
    revalidatePath("/prospects");
    revalidatePath("/");
    return {
      campaignId: campaign.id,
      discovered: progress.discovered,
      duplicates: progress.duplicates,
      audited: progress.audited,
    };
  });
}

export async function rerunCampaignAction(
  campaignId: string,
  autoAudit: boolean,
): Promise<ActionResult<{ discovered: number; duplicates: number }>> {
  return act(async (workspaceId) => {
    const progress = await runCampaign(workspaceId, campaignId, { autoAudit });
    revalidatePath(`/discover/${campaignId}`);
    revalidatePath("/prospects");
    return { discovered: progress.discovered, duplicates: progress.duplicates };
  });
}

/* --------------------------------------------------------------------- audit */

export async function auditProspectAction(
  prospectId: string,
): Promise<ActionResult<{ status: string; score: number | null }>> {
  return act(async (workspaceId) => {
    const result = await auditProspect(workspaceId, prospectId);
    revalidatePath(`/prospects/${prospectId}`);
    revalidatePath("/audit");
    revalidatePath("/radar");
    return { status: result.status, score: result.scores?.overall ?? null };
  });
}

export async function auditManyAction(
  prospectIds: string[],
): Promise<ActionResult<{ completed: number; failed: number }>> {
  return act(async (workspaceId) => {
    const ids = z.array(z.string().min(1)).max(100).parse(prospectIds);
    const result = await auditMany(workspaceId, ids);
    revalidatePath("/audit");
    revalidatePath("/prospects");
    revalidatePath("/radar");
    return result;
  });
}

export async function rescoreAllAction(): Promise<ActionResult<{ count: number }>> {
  return act(async (workspaceId) => {
    const count = await rescoreAll(workspaceId);
    revalidatePath("/radar");
    revalidatePath("/prospects");
    return { count };
  });
}

/* --------------------------------------------------------------- opportunity */

export async function analyseOpportunityAction(
  prospectId: string,
): Promise<ActionResult<{ isMock: boolean }>> {
  return act(async (workspaceId) => {
    const result = await analyseOpportunity(workspaceId, prospectId);
    revalidatePath(`/prospects/${prospectId}`);
    revalidatePath("/radar");
    return { isMock: result.isMock };
  });
}

/* -------------------------------------------------------------------- studio */

export async function generateBriefAction(
  prospectId: string,
): Promise<ActionResult<{ projectId: string; isMock: boolean }>> {
  return act(async (workspaceId) => {
    const { project, isMock } = await generateBrief(workspaceId, prospectId);
    revalidatePath(`/prospects/${prospectId}`);
    revalidatePath("/studio");
    return { projectId: project.id, isMock };
  });
}

export async function updateBriefAction(
  projectId: string,
  brief: WebsiteBrief,
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await updateBrief(workspaceId, projectId, brief);
    revalidatePath(`/studio/${projectId}`);
    return undefined;
  });
}

const buildRequestSchema = z.object({
  projectId: z.string().min(1),
  provider: z.enum(AI_PROVIDERS),
  model: z.string().min(1).max(120),
  quality: z.enum(BUILD_QUALITIES),
  /**
   * Must be sent as an explicit `true`. Not defaulted, not coerced from a
   * string, not inferred from the stage - an override is a decision the person
   * makes in the dialog, and it has to arrive here as one.
   */
  overrideStage: z.boolean(),
  notes: z.string().max(1000).default(""),
});

/**
 * Reads everything the Build Website dialog shows. Starts nothing.
 *
 * Split from `startBuildAction` deliberately: opening the dialog must be free,
 * so there is no version of this flow where looking at the options costs money.
 */
export async function getBuildOptionsAction(projectId: string) {
  return read(async (workspaceId) => {
    await requireProjectAccess(projectId);
    return getBuildOptions(workspaceId, projectId);
  });
}

/** Re-estimates when the operator changes provider, model or quality. */
export async function estimateBuildAction(input: {
  provider: string;
  model: string;
  quality: string;
}) {
  return read(async () => {
    const parsed = z
      .object({
        provider: z.enum(AI_PROVIDERS),
        model: z.string().min(1).max(120),
        quality: z.enum(BUILD_QUALITIES),
      })
      .parse(input);
    return estimateBuild(
      parsed.provider,
      parsed.model,
      parsed.quality as BuildQuality,
      parsed.provider === "mock" ? "scaffold" : "agent",
    );
  });
}

/**
 * Starts a website build.
 *
 * The one and only entry point from the UI. It requires a fully-specified
 * request, so there is no argument shape that means "just build something" -
 * which is what makes "a build never starts on its own" a property of the code
 * rather than a promise in a README.
 */
export async function startBuildAction(raw: unknown) {
  return act(async (workspaceId) => {
    const req = buildRequestSchema.parse(raw);
    const { ctx } = await requireProjectAccess(req.projectId);

    const result = await startBuild(
      workspaceId,
      req.projectId,
      {
        provider: req.provider,
        model: req.model,
        quality: req.quality,
        overrideStage: req.overrideStage,
        notes: req.notes,
      },
      { userId: ctx.userId },
    );

    revalidatePath(`/studio/${req.projectId}`);
    revalidatePath("/studio");
    revalidatePath(`/prospects/${result.versionId}`);
    return result;
  });
}

export async function setVersionApprovalAction(
  versionId: string,
  approval: "draft" | "approved" | "rejected",
  note?: string,
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const parsed = z.enum(["draft", "approved", "rejected"]).parse(approval);
    const { version } = await requireVersionAccess(versionId);
    await setVersionApproval(workspaceId, versionId, parsed, note?.slice(0, 500) ?? null);
    revalidatePath(`/studio/${version.projectId}`);
    return undefined;
  });
}

export async function restoreVersionAction(
  projectId: string,
  versionId: string,
): Promise<ActionResult<{ version: number }>> {
  return act(async (workspaceId) => {
    const result = await restoreVersion(workspaceId, projectId, versionId);
    revalidatePath(`/studio/${projectId}`);
    return { version: result.version };
  });
}

export async function deployProjectAction(
  projectId: string,
  environment: "preview" | "production",
): Promise<ActionResult<{ url: string | null; status: string }>> {
  return act(async (workspaceId) => {
    const project = await prisma.websiteProject.findFirst({
      where: { id: projectId, workspaceId },
      include: { versions: { orderBy: { version: "desc" }, take: 1 } },
    });
    if (!project) throw toAppError(new Error("Project not found."));

    const provider = getDeploymentProvider();
    const deployment = await prisma.deployment.create({
      data: {
        projectId,
        versionId: project.versions[0]?.id ?? null,
        provider: provider.id,
        environment,
        status: "pending",
      },
    });

    try {
      const files = await Promise.all(
        ["index.html", "styles.css", "favicon.svg", "robots.txt", "sitemap.xml"].map(async (p) => ({
          path: p,
          content: (await readProjectFile(project.slug, p)).content.toString("utf8"),
        })),
      );
      const result = await provider.deploy({
        projectSlug: project.slug,
        files,
        environment,
      });
      await prisma.deployment.update({
        where: { id: deployment.id },
        data: {
          status: result.status,
          previewUrl: environment === "preview" ? result.url : null,
          productionUrl: environment === "production" ? result.url : null,
          completedAt: new Date(),
        },
      });
      if (result.status === "ready") {
        await prisma.websiteProject.update({
          where: { id: projectId },
          data: { status: "deployed" },
        });
      }
      await logActivity({
        workspaceId,
        prospectId: project.prospectId,
        type: "deployment.created",
        message: `Deployed to ${provider.label} (${environment}).`,
        meta: { url: result.url },
      });
      revalidatePath(`/studio/${projectId}`);
      return { url: result.url, status: result.status };
    } catch (e) {
      const err = toAppError(e);
      await prisma.deployment.update({
        where: { id: deployment.id },
        data: { status: "failed", error: err.message, completedAt: new Date() },
      });
      await logActivity({
        workspaceId,
        prospectId: project.prospectId,
        type: "deployment.failed",
        message: `Deployment failed: ${err.message}`,
      });
      throw err;
    }
  });
}

/* ------------------------------------------------------------------ outreach */

const draftSchema = z.object({
  prospectId: z.string().min(1),
  channel: z.enum(["email", "whatsapp", "instagram", "linkedin", "generic"]),
  variant: z.enum(["short", "normal", "detailed", "followup1", "followup2", "final"]),
});

export async function draftOutreachAction(
  raw: unknown,
): Promise<ActionResult<{ messageId: string; isMock: boolean }>> {
  return act(async (workspaceId) => {
    const input = draftSchema.parse(raw);
    const { message, isMock } = await draftOutreach(
      workspaceId,
      input.prospectId,
      input.channel,
      input.variant,
    );
    revalidatePath(`/prospects/${input.prospectId}`);
    revalidatePath("/outreach");
    return { messageId: message.id, isMock };
  });
}

export async function approveMessageAction(messageId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await approveMessage(workspaceId, messageId);
    revalidatePath("/outreach");
    return undefined;
  });
}

export async function sendMessageAction(messageId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await sendMessage(workspaceId, messageId);
    revalidatePath("/outreach");
    revalidatePath("/pipeline");
    return undefined;
  });
}

export async function markSentManuallyAction(messageId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const message = await prisma.outreachMessage.findFirst({
      where: { id: messageId, prospect: { workspaceId } },
    });
    if (!message) throw toAppError(new Error("Message not found."));
    if (message.status !== "approved") {
      throw toAppError(new Error("Only approved messages can be marked as sent."));
    }
    await prisma.outreachMessage.update({
      where: { id: messageId },
      data: { status: "sent", sentAt: new Date() },
    });
    await prisma.outreachEvent.create({
      data: { messageId, type: "sent", detail: "Marked as sent by hand by the user." },
    });
    await prisma.prospect.update({
      where: { id: message.prospectId },
      data: { lastContactAt: new Date(), stage: "contacted" },
    });
    await logActivity({
      workspaceId,
      prospectId: message.prospectId,
      type: "outreach.sent",
      message: "Marked as sent by hand.",
      meta: { messageId },
    });
    await refreshSuggestedTask(workspaceId, message.prospectId);
    revalidatePath("/outreach");
    return undefined;
  });
}

export async function recordReplyAction(messageId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await recordReply(workspaceId, messageId);
    revalidatePath("/outreach");
    revalidatePath("/pipeline");
    return undefined;
  });
}

export async function optOutAction(prospectId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await optOut(workspaceId, prospectId);
    revalidatePath(`/prospects/${prospectId}`);
    revalidatePath("/outreach");
    return undefined;
  });
}

/* ---------------------------------------------------------------- prospects */

export async function setStageAction(
  prospectId: string,
  stage: string,
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const parsed = z.enum(PIPELINE_STAGES).parse(stage);
    const prospect = await prisma.prospect.findFirst({
      where: { id: prospectId, workspaceId },
      include: { business: { select: { name: true } } },
    });
    if (!prospect) throw toAppError(new Error("Prospect not found."));

    // Record when a meeting actually happened, so the build gate can tell
    // "we spoke" from "we guessed". Changing the stage does NOT start a build,
    // generate a brief, draft a message or call any provider - this action
    // writes one column and logs it, and a test asserts that.
    const meetingAt =
      parsed === "meeting-completed" && !prospect.meetingAt ? new Date() : prospect.meetingAt;

    await prisma.prospect.update({
      where: { id: prospectId },
      data: { stage: parsed, meetingAt },
    });
    await logActivity({
      workspaceId,
      prospectId,
      type: "prospect.stage-changed",
      message: `Stage changed from ${prospect.stage} to ${parsed}.`,
      meta: { from: prospect.stage, to: parsed },
    });
    await refreshSuggestedTask(workspaceId, prospectId);
    revalidatePath("/pipeline");
    revalidatePath(`/prospects/${prospectId}`);
    return undefined;
  });
}

export async function updateProspectAction(
  prospectId: string,
  patch: { priority?: string; estimatedValue?: number | null; serviceType?: string | null },
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const parsed = z
      .object({
        priority: z.enum(["low", "normal", "high"]).optional(),
        estimatedValue: z.coerce.number().int().min(0).max(100_000_000).nullable().optional(),
        serviceType: z.string().max(80).nullable().optional(),
      })
      .parse(patch);
    const owned = await prisma.prospect.count({ where: { id: prospectId, workspaceId } });
    if (!owned) throw toAppError(new Error("Prospect not found."));
    await prisma.prospect.update({ where: { id: prospectId }, data: parsed });
    revalidatePath(`/prospects/${prospectId}`);
    return undefined;
  });
}

export async function addNoteAction(prospectId: string, body: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const text = z.string().trim().min(1).max(4000).parse(body);
    const ctx = await getWorkspaceContext();
    const owned = await prisma.prospect.count({ where: { id: prospectId, workspaceId } });
    if (!owned) throw toAppError(new Error("Prospect not found."));
    await prisma.note.create({ data: { prospectId, body: text, authorId: ctx.userId } });
    await logActivity({
      workspaceId,
      prospectId,
      type: "prospect.note",
      message: "Note added.",
    });
    revalidatePath(`/prospects/${prospectId}`);
    return undefined;
  });
}

export async function toggleTagAction(
  prospectId: string,
  tagId: string,
): Promise<ActionResult<{ attached: boolean }>> {
  return act(async (workspaceId) => {
    const owned = await prisma.prospect.count({ where: { id: prospectId, workspaceId } });
    const tagOwned = await prisma.tag.count({ where: { id: tagId, workspaceId } });
    if (!owned || !tagOwned) throw toAppError(new Error("Prospect or tag not found."));

    const existing = await prisma.prospectTag.findUnique({
      where: { prospectId_tagId: { prospectId, tagId } },
    });
    if (existing) {
      await prisma.prospectTag.delete({ where: { prospectId_tagId: { prospectId, tagId } } });
      revalidatePath(`/prospects/${prospectId}`);
      return { attached: false };
    }
    await prisma.prospectTag.create({ data: { prospectId, tagId } });
    revalidatePath(`/prospects/${prospectId}`);
    return { attached: true };
  });
}

export async function bulkTagAction(
  prospectIds: string[],
  tagId: string,
): Promise<ActionResult<{ tagged: number }>> {
  return act(async (workspaceId) => {
    const ids = z.array(z.string()).max(500).parse(prospectIds);
    const tagOwned = await prisma.tag.count({ where: { id: tagId, workspaceId } });
    if (!tagOwned) throw toAppError(new Error("Tag not found."));
    const owned = await prisma.prospect.findMany({
      where: { id: { in: ids }, workspaceId },
      select: { id: true },
    });
    let tagged = 0;
    for (const p of owned) {
      const exists = await prisma.prospectTag.findUnique({
        where: { prospectId_tagId: { prospectId: p.id, tagId } },
      });
      if (!exists) {
        await prisma.prospectTag.create({ data: { prospectId: p.id, tagId } });
        tagged++;
      }
    }
    revalidatePath("/prospects");
    return { tagged };
  });
}

export async function createTagAction(name: string): Promise<ActionResult<{ id: string }>> {
  return act(async (workspaceId) => {
    const clean = z.string().trim().min(1).max(40).parse(name);
    const tag = await prisma.tag.upsert({
      where: { workspaceId_name: { workspaceId, name: clean } },
      create: { workspaceId, name: clean },
      update: {},
    });
    revalidatePath("/prospects");
    return { id: tag.id };
  });
}

export async function completeTaskAction(taskId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const owned = await prisma.task.count({ where: { id: taskId, workspaceId } });
    if (!owned) throw toAppError(new Error("Task not found."));
    await completeTask(taskId);
    revalidatePath("/pipeline");
    return undefined;
  });
}

export async function createTaskAction(
  prospectId: string | null,
  title: string,
  dueInDays: number,
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const clean = z.string().trim().min(1).max(160).parse(title);
    const days = z.coerce.number().int().min(0).max(365).parse(dueInDays);
    await prisma.task.create({
      data: {
        workspaceId,
        prospectId,
        title: clean,
        kind: "manual",
        dueAt: new Date(Date.now() + days * 86_400_000),
      },
    });
    revalidatePath("/pipeline");
    if (prospectId) revalidatePath(`/prospects/${prospectId}`);
    return undefined;
  });
}

/* ---------------------------------------------------------------- settings */

export async function updateSettingsAction(patch: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const schema = z.object({
      scoringWeights: z
        .object(Object.fromEntries(SCORING_FACTORS.map((f) => [f, z.coerce.number().min(0).max(1)])) as never)
        .optional(),
      costMode: z.enum(["economy", "balanced", "quality"]).optional(),
      discoveryProvider: z.string().nullable().optional(),
      outreachRequiresApproval: z.boolean().optional(),
      maxQaIterations: z.coerce.number().int().min(1).max(10).optional(),
      senderName: z.string().max(80).optional(),
      senderRole: z.string().max(80).optional(),
    });
    const parsed = schema.parse(patch);
    await updateSettings(workspaceId, parsed as never);
    revalidatePath("/settings");
    revalidatePath("/radar");
    return undefined;
  });
}

export async function updateRoutingAction(
  capability: string,
  provider: string,
  model: string,
  fallbackProvider: string | null,
  fallbackModel: string | null,
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const cap = z.enum(AI_CAPABILITIES).parse(capability);
    const prov = z.enum(AI_PROVIDERS).parse(provider);
    const mdl = z.string().min(1).max(80).parse(model);
    await prisma.aIProviderConfig.upsert({
      where: { workspaceId_capability: { workspaceId, capability: cap } },
      create: {
        workspaceId,
        capability: cap,
        provider: prov,
        model: mdl,
        fallbackProvider,
        fallbackModel,
      },
      update: { provider: prov, model: mdl, fallbackProvider, fallbackModel },
    });
    revalidatePath("/ai");
    return undefined;
  });
}

export async function retryJobAction(jobId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const job = await prisma.aIJob.findFirst({ where: { id: jobId, workspaceId } });
    if (!job) throw toAppError(new Error("Job not found."));
    if (!job.entityId) throw toAppError(new Error("This job has no entity to retry against."));

    if (job.type === "opportunity.analyze") await analyseOpportunity(workspaceId, job.entityId);
    else if (job.type === "website.brief") await generateBrief(workspaceId, job.entityId);
    else {
      throw toAppError(
        new Error(`Retrying "${job.type}" from here is not supported; rerun it from the prospect.`),
      );
    }
    revalidatePath("/ai");
    return undefined;
  });
}

export async function markNotificationsReadAction(): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await prisma.notification.updateMany({
      where: { workspaceId, readAt: null },
      data: { readAt: new Date() },
    });
    revalidatePath("/");
    return undefined;
  });
}

/* ------------------------------------------------------------------ export */

export async function exportProspectsCsvAction(): Promise<ActionResult<{ csv: string }>> {
  return act(async (workspaceId) => {
    const prospects = await prisma.prospect.findMany({
      where: { workspaceId },
      include: {
        business: true,
        tags: { include: { tag: true } },
        notes: { orderBy: { createdAt: "desc" }, take: 1 },
      },
      orderBy: { opportunityScore: "desc" },
    });

    const header = [
      "Business", "Category", "City", "Area", "Phone", "Email", "Website",
      "Rating", "Reviews", "Website Score", "Opportunity", "Contactability",
      "Stage", "Estimated Value", "Tags", "Last Contact", "Latest Note", "Source", "Demo Data",
    ];

    const cell = (v: unknown) => {
      const s = v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const rows = prospects.map((p) =>
      [
        p.business.name, p.business.category, p.business.city, p.business.area ?? "",
        p.business.phone ?? "", p.business.email ?? "", p.business.website ?? "",
        p.business.rating ?? "", p.business.reviewCount ?? "",
        p.websiteScore ?? "", p.opportunityScore ?? "", p.contactabilityScore ?? "",
        p.stage, p.estimatedValue ?? "",
        p.tags.map((t) => t.tag.name).join("; "),
        p.lastContactAt?.toISOString() ?? "",
        p.notes[0]?.body ?? "",
        p.leadSource ?? "",
        p.business.isMock ? "yes" : "no",
      ].map(cell).join(","),
    );

    return { csv: [header.join(","), ...rows].join("\n") };
  });
}

export async function saveViewAction(
  name: string,
  scope: string,
  config: unknown,
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const clean = z.string().trim().min(1).max(60).parse(name);
    await prisma.savedView.upsert({
      where: { workspaceId_scope_name: { workspaceId, scope, name: clean } },
      create: { workspaceId, scope, name: clean, configJson: toJson(config) },
      update: { configJson: toJson(config) },
    });
    revalidatePath("/prospects");
    return undefined;
  });
}

export async function deleteViewAction(id: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await prisma.savedView.deleteMany({ where: { id, workspaceId } });
    revalidatePath("/prospects");
    return undefined;
  });
}

/* ------------------------------------------------------------- integrations */

export async function testIntegrationAction(
  itemId: string,
): Promise<ActionResult<{ ok: boolean; detail: string }>> {
  return act(async (workspaceId) => {
    // Messaging transports know how to verify themselves against the live API.
    const transport = listMessagingProviders().find((p) => p.id === itemId);
    if (transport) {
      const result = await transport.testConnection(workspaceId);
      revalidatePath("/settings");
      return result;
    }

    if (itemId === "imap") return testImapConnection();

    if (itemId === "companies-house") return companiesHouse.testConnection();

    if (itemId === "database") {
      // A real round-trip, not a config read: the one check that can prove the
      // connection rather than infer it.
      const started = Date.now();
      await prisma.$queryRaw`SELECT 1`;
      return { ok: true, detail: `Query round-trip in ${Date.now() - started}ms.` };
    }

    if (itemId === "lighthouse-psi") {
      const key = appConfig.audit.pagespeed;
      if (!key) return { ok: false, detail: "PAGESPEED_API_KEY is not set." };
      const res = await fetch(
        `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=https%3A%2F%2Fexample.com&key=${encodeURIComponent(key)}&category=performance`,
      );
      return res.ok
        ? { ok: true, detail: "PageSpeed accepted the key." }
        : { ok: false, detail: `PageSpeed returned HTTP ${res.status}.` };
    }

    if (itemId === "google-places") {
      const key = appConfig.businessData.googlePlaces;
      if (!key) return { ok: false, detail: "GOOGLE_PLACES_API_KEY is not set." };
      const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": "places.id",
        },
        body: JSON.stringify({ textQuery: "coffee", pageSize: 1 }),
      });
      return res.ok
        ? { ok: true, detail: "Places accepted the key." }
        : { ok: false, detail: `Places returned HTTP ${res.status}. Check the key restrictions.` };
    }

    if (itemId === "vercel") {
      const token = appConfig.deployment.vercelToken;
      if (!token) return { ok: false, detail: "VERCEL_TOKEN is not set." };
      const res = await fetch("https://api.vercel.com/v2/user", {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) return { ok: false, detail: `Vercel returned HTTP ${res.status}.` };
      const data = (await res.json()) as { user?: { username?: string } };
      return { ok: true, detail: `Authenticated as ${data.user?.username ?? "unknown user"}.` };
    }

    if (["anthropic", "openai", "gemini"].includes(itemId)) {
      const key =
        itemId === "anthropic"
          ? appConfig.ai.anthropic
          : itemId === "openai"
            ? appConfig.ai.openai
            : appConfig.ai.gemini;
      if (!key) return { ok: false, detail: `No key configured for ${itemId}.` };

      // Deliberately a metadata call, not a completion: testing a connection
      // should never cost the user money.
      const url =
        itemId === "anthropic"
          ? "https://api.anthropic.com/v1/models"
          : itemId === "openai"
            ? "https://api.openai.com/v1/models"
            : `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`;
      const headers: Record<string, string> =
        itemId === "anthropic"
          ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
          : itemId === "openai"
            ? { authorization: `Bearer ${key}` }
            : {};

      const res = await fetch(url, { headers });
      return res.ok
        ? { ok: true, detail: "The key was accepted." }
        : { ok: false, detail: `Provider returned HTTP ${res.status}.` };
    }

    return {
      ok: false,
      detail: "This integration has no automated test. Verify its configuration by hand.",
    };
  });
}

export async function listIntegrationsAction() {
  return read(async (workspaceId) => getIntegrationGroups(workspaceId));
}

/* ---------------------------------------------------------------- WhatsApp */

const whatsappSchema = z.object({
  metaAppId: z.string().trim().max(64).nullable().optional(),
  businessAccountId: z.string().trim().max(64).nullable().optional(),
  phoneNumberId: z.string().trim().max(64).nullable().optional(),
  displayPhoneNumber: z.string().trim().max(32).nullable().optional(),
  apiVersion: z
    .string()
    .trim()
    .regex(/^v\d+\.\d+$/, "Use a Graph API version such as v21.0")
    .default("v21.0"),
  webhookVerifyToken: z.string().trim().max(120).nullable().optional(),
});

export async function saveWhatsAppAction(raw: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const input = whatsappSchema.parse(raw);
    const data = {
      metaAppId: input.metaAppId || null,
      businessAccountId: input.businessAccountId || null,
      phoneNumberId: input.phoneNumberId || null,
      displayPhoneNumber: input.displayPhoneNumber || null,
      apiVersion: input.apiVersion,
      webhookVerifyToken: input.webhookVerifyToken || null,
      tokenConfigured: Boolean(appConfig.whatsapp.accessToken),
      // Saving configuration is not a connection. Only a passing test is.
      status: "not-configured",
      lastError: null,
    };
    await prisma.whatsAppAccount.upsert({
      where: { workspaceId },
      create: { workspaceId, ...data },
      update: data,
    });
    revalidatePath("/settings");
    return undefined;
  });
}

/* --------------------------------------------------------------- Instagram */

const instagramSchema = z.object({
  metaAppId: z.string().trim().max(64).nullable().optional(),
  igBusinessId: z.string().trim().max(64).nullable().optional(),
  pageId: z.string().trim().max(64).nullable().optional(),
  username: z.string().trim().max(64).nullable().optional(),
});

export async function saveInstagramAction(raw: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const input = instagramSchema.parse(raw);
    const data = {
      metaAppId: input.metaAppId || null,
      igBusinessId: input.igBusinessId || null,
      pageId: input.pageId || null,
      username: input.username?.replace(/^@/, "") || null,
      tokenConfigured: Boolean(appConfig.instagram.accessToken),
      status: "not-configured",
      lastError: null,
    };
    await prisma.instagramAccount.upsert({
      where: { workspaceId },
      create: { workspaceId, ...data },
      update: data,
    });
    revalidatePath("/settings");
    return undefined;
  });
}

/* ------------------------------------------------------------------- voice */

const voiceSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(60),
  isDefault: z.boolean(),
  tone: z.enum([
    "professional",
    "friendly",
    "casual",
    "direct",
    "premium",
    "consultative",
    "bold",
  ]),
  length: z.enum(["short", "medium", "detailed"]),
  salesIntensity: z.enum(["soft", "balanced", "direct"]),
  formality: z.enum(["low", "medium", "high"]),
  personality: z.array(z.string().max(40)).max(8),
  customInstructions: z.string().max(1200).nullable(),
  exampleMessages: z.array(z.string().max(4000)).max(10),
});

export async function saveVoiceAction(raw: unknown): Promise<ActionResult<{ id: string }>> {
  return act(async (workspaceId) => {
    const input = voiceSchema.parse(raw);
    const voice = await saveVoice(
      workspaceId,
      input as Omit<Voice, "id" | "analysis" | "analysedAt"> & { id?: string },
    );
    revalidatePath("/outreach");
    revalidatePath("/settings");
    return { id: voice.id };
  });
}

export async function deleteVoiceAction(id: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await deleteVoice(workspaceId, id);
    revalidatePath("/outreach");
    return undefined;
  });
}

export async function analyseStyleAction(
  voiceId: string,
  samples: string[],
): Promise<ActionResult<{ isMock: boolean; summary: string }>> {
  return act(async (workspaceId) => {
    const clean = z.array(z.string().max(4000)).max(10).parse(samples);
    const { profile, isMock } = await analyseStyle(workspaceId, voiceId, clean);
    revalidatePath("/outreach");
    return { isMock, summary: profile.summary };
  });
}

/* --------------------------------------------------------- outreach revise */

export async function refineMessageAction(
  messageId: string,
  refinement: string,
): Promise<ActionResult<{ changed: string; isMock: boolean }>> {
  return act(async (workspaceId) => {
    const parsed = z
      .enum(["shorten", "warmer", "more-direct", "less-salesy", "use-my-voice", "regenerate"])
      .parse(refinement);
    const result = await refineMessage(workspaceId, messageId, parsed);
    revalidatePath("/outreach");
    return { changed: result.changed, isMock: result.isMock };
  });
}

export async function draftSequenceAction(
  prospectId: string,
  channel: string,
): Promise<ActionResult<{ created: number; failed: number }>> {
  return act(async (workspaceId) => {
    const ch = z
      .enum(["email", "whatsapp", "instagram", "linkedin", "generic"])
      .parse(channel) as OutreachChannel;

    let created = 0;
    let failed = 0;
    // Sequential on purpose: each draft is a paid model call, and a partial
    // sequence is more useful than a burst that trips a rate limit. An email
    // follow-up is written once the first email has gone, from what it said,
    // so for email the sequence starts with the first message alone.
    const variants =
      ch === "email" ? (["normal"] as const) : (["normal", "followup1", "followup2", "final"] as const);
    for (const variant of variants) {
      try {
        await draftOutreach(workspaceId, prospectId, ch, variant);
        created++;
      } catch {
        failed++;
      }
    }
    revalidatePath(`/prospects/${prospectId}`);
    revalidatePath("/outreach");
    return { created, failed };
  });
}

/* ---------------------------------------------------------------- opt-outs */

export async function recordOptOutAction(
  channel: string,
  identifier: string,
  reason?: string,
): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const ch = z
      .enum(["email", "whatsapp", "instagram", "linkedin", "generic", "all"])
      .parse(channel);
    await recordOptOut(workspaceId, ch, identifier, { reason, source: "manual" });
    revalidatePath("/settings");
    revalidatePath("/outreach");
    return undefined;
  });
}

export async function removeOptOutAction(id: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await removeOptOut(workspaceId, id);
    revalidatePath("/settings");
    return undefined;
  });
}

export async function listOptOutsAction() {
  return read(async (workspaceId) => {
    const rows = await listOptOuts(workspaceId);
    return rows.map((r) => ({
      id: r.id,
      channel: r.channel,
      identifier: r.identifier,
      reason: r.reason,
      at: r.at.toISOString(),
    }));
  });
}

/* --------------------------------------------------------------- workspace */

export async function updateWorkspaceAction(patch: {
  name?: string;
  currency?: string;
  timezone?: string;
}): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        currency: z.string().trim().length(3).optional(),
        timezone: z.string().trim().max(64).optional(),
      })
      .parse(patch);
    await prisma.workspace.update({ where: { id: workspaceId }, data: parsed });
    revalidatePath("/settings");
    revalidatePath("/");
    return undefined;
  });
}

export async function dismissSetupStepAction(stepId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const settings = await getSettings(workspaceId);
    await updateSettings(workspaceId, {
      dismissedSetupSteps: [...new Set([...settings.dismissedSetupSteps, stepId])],
    });
    revalidatePath("/");
    return undefined;
  });
}

/* -------------------------------------------------------------- estimation */

export async function estimateCampaignCostAction(input: {
  prospectCount: number;
  autoAudit: boolean;
  autoAnalyse: boolean;
}): Promise<
  ActionResult<{
    lowUsd: number | null;
    highUsd: number | null;
    calls: number;
    assumptions: string[];
    priced: boolean;
  }>
> {
  return read(async (workspaceId) => {
    const parsed = z
      .object({
        prospectCount: z.coerce.number().int().min(1).max(200),
        autoAudit: z.boolean(),
        autoAnalyse: z.boolean(),
      })
      .parse(input);

    const analysis = await resolveRoute(workspaceId, "analysis");

    const tasks: { type: string; count: number; provider: AIProviderId; model: string }[] = [];
    if (parsed.autoAnalyse) {
      tasks.push({
        type: "opportunity.analyze",
        count: parsed.prospectCount,
        provider: analysis.provider.id,
        model: analysis.model,
      });
    }

    const estimate = estimateCost(tasks);
    // Auditing costs no tokens: it is an HTTP fetch plus local parsing.
    if (parsed.autoAudit) {
      estimate.assumptions.push(
        `${parsed.prospectCount} website audits — no AI tokens; one HTTP request each.`,
      );
    }
    if (tasks.length === 0) {
      estimate.assumptions.push("No AI calls selected, so this campaign costs nothing to run.");
    }
    return estimate;
  });
}

/**
 * Marks a prospect not interested and records a permanent opt-out for every
 * identifier they expose, so a later campaign cannot re-add and re-contact them.
 */
export async function optOutProspectAction(
  prospectId: string,
): Promise<ActionResult<{ recorded: number }>> {
  return act(async (workspaceId) => {
    const prospect = await prisma.prospect.findFirst({
      where: { id: prospectId, workspaceId },
      include: { business: true },
    });
    if (!prospect) throw toAppError(new Error("Prospect not found."));

    await optOut(workspaceId, prospectId);
    const recorded = await optOutBusiness(
      workspaceId,
      {
        email: prospect.business.email,
        phone: prospect.business.phone,
        instagram: prospect.business.instagram,
      },
      "Marked not interested",
    );
    revalidatePath(`/prospects/${prospectId}`);
    revalidatePath("/outreach");
    return { recorded };
  });
}

/* ------------------------------------------------------------------ research */

/**
 * Refreshes the crawl for one business.
 *
 * The explicit half of the caching rule: nothing re-fetches a site because a
 * page was opened. `force` is only ever true because a person pressed Refresh.
 */
export async function refreshResearchAction(
  prospectId: string,
): Promise<ActionResult<{ pages: number; requests: number; changed: boolean; status: string }>> {
  return act(async (workspaceId) => {
    const { prospect } = await requireProspectAccess(prospectId);
    assertRate(`research:${workspaceId}`, 30, 60_000, "research");

    const { record, changed } = await researchWebsite(workspaceId, prospect.businessId, {
      force: true,
    });

    revalidatePath(`/prospects/${prospectId}`);
    return {
      pages: record.data?.pageCount ?? 0,
      requests: record.requests,
      changed,
      status: record.status,
    };
  });
}

export async function getResearchAction(prospectId: string) {
  return read(async (workspaceId) => {
    const { prospect } = await requireProspectAccess(prospectId);
    return getResearch(workspaceId, prospect.businessId);
  });
}

/* -------------------------------------------------------------------- gmail */

export async function getGmailAction() {
  return read(async (workspaceId) => {
    const [connection, health] = await Promise.all([
      gmail.connection(workspaceId),
      gmail.health(workspaceId),
    ]);
    // `connection` is the redacted view: it reports whether a refresh token
    // exists, never the token. Nothing here can leak a credential to a client
    // component, because the credential never enters the returned object.
    return { connection, health, scopes: GOOGLE_SCOPES };
  });
}

export async function testGmailAction(): Promise<ActionResult<{ ok: boolean; detail: string }>> {
  return act(async (workspaceId) => {
    await requireWrite();
    return gmail.testConnection(workspaceId);
  });
}

export async function disconnectGmailAction(): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await requireWrite();
    await disconnectGmail(workspaceId);
    revalidatePath("/settings");
    return undefined;
  });
}

const gmailSettingsSchema = z.object({
  fromName: z.string().max(80).nullable(),
  replyTo: z.string().email().max(160).nullable().or(z.literal("")),
  signature: z.string().max(600).nullable(),
  dailyLimit: z.coerce.number().int().min(1).max(2000),
});

export async function updateGmailSettingsAction(raw: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await requireWrite();
    const patch = gmailSettingsSchema.parse(raw);
    const existing = await prisma.gmailAccount.findUnique({ where: { workspaceId } });
    if (!existing) {
      throw toAppError(new Error("No Gmail account is connected to this workspace."));
    }
    await prisma.gmailAccount.update({
      where: { workspaceId },
      data: {
        fromName: patch.fromName || null,
        replyTo: patch.replyTo || null,
        signature: patch.signature || null,
        dailyLimit: patch.dailyLimit,
      },
    });
    revalidatePath("/settings");
    return undefined;
  });
}

/* ------------------------------------------------------------ outreach queue */

const editSchema = z.object({
  messageId: z.string().min(1),
  subject: z.string().max(200).nullable().optional(),
  body: z.string().min(1).max(8000),
});

/**
 * Edits a draft. Editing an approved message withdraws its approval — see
 * `outreach-queue.ts` for why that is not negotiable.
 */
export async function editMessageAction(raw: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const patch = editSchema.parse(raw);
    await requireMessageAccess(patch.messageId);
    await editMessage(workspaceId, patch.messageId, {
      subject: patch.subject,
      body: patch.body,
    });
    revalidatePath("/outreach");
    return undefined;
  });
}

/** Approves a draft. Sends nothing. */
export async function approveForSendAction(messageId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await requireMessageAccess(messageId);
    await approveForSend(workspaceId, messageId);
    revalidatePath("/outreach");
    return undefined;
  });
}

/**
 * Sends one approved message.
 *
 * Separate from approval on purpose, and separate from any bulk operation:
 * this action sends exactly one message, and the caller has to have shown the
 * user the recipient first.
 */
export async function sendApprovedAction(messageId: string): Promise<
  ActionResult<{
    status: string;
    transport: string;
    detail: string;
    externalId: string | null;
  }>
> {
  return act(async (workspaceId) => {
    await requireMessageAccess(messageId);
    const result = await sendApproved(workspaceId, messageId);
    revalidatePath("/outreach");
    return result;
  });
}

export async function retryFailedAction(messageId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await requireMessageAccess(messageId);
    await retryFailed(workspaceId, messageId);
    revalidatePath("/outreach");
    return undefined;
  });
}

const bulkSendSchema = z.object({
  messageIds: z.array(z.string().min(1)).min(1).max(50),
  /**
   * Repeated back from the confirmation dialog. If it does not match the number
   * of ids the request is refused: that mismatch means the list changed between
   * the user reading the count and pressing the button, and sending a different
   * number of messages than someone agreed to is exactly the failure this whole
   * flow exists to prevent.
   */
  confirmedCount: z.number().int().min(1),
});

/**
 * Sends several already-approved messages.
 *
 * Bulk *generation* is fine and bulk *sending* is not, so this is the single
 * concession: it sends messages a human has already approved individually, one
 * at a time, stopping at the rate limit. It cannot approve anything, and it
 * cannot touch a draft.
 */
export async function bulkSendApprovedAction(
  raw: unknown,
): Promise<ActionResult<{ sent: number; manual: number; failed: number; held: number; details: string[] }>> {
  return act(async (workspaceId) => {
    const input = bulkSendSchema.parse(raw);
    if (input.confirmedCount !== input.messageIds.length) {
      throw toAppError(
        new Error(
          `The confirmation was for ${input.confirmedCount} message(s) but ${input.messageIds.length} were submitted. Nothing was sent.`,
        ),
      );
    }

    let sent = 0;
    let manual = 0;
    let failed = 0;
    const details: string[] = [];

    let held = 0;
    for (const [i, id] of input.messageIds.entries()) {
      try {
        await requireMessageAccess(id);
        const result = await sendApproved(workspaceId, id);
        if (result.status === "sent") sent += 1;
        else {
          manual += 1;
          details.push(result.detail);
        }
      } catch (e) {
        const err = toAppError(e);
        // The daily cap or the gap between sends: stop here and leave the
        // rest approved, rather than collecting a refusal for each of them.
        if (err.kind === "rate-limited") {
          held = input.messageIds.length - i;
          details.unshift(`${err.message} ${held} left approved, unsent. ${err.remedy}`);
          break;
        }
        failed += 1;
        details.push(err.message);
      }
    }

    revalidatePath("/outreach");
    return { sent, manual, failed, held, details: [...new Set(details)].slice(0, 5) };
  });
}

export async function getQueueAction(params: Record<string, string | string[] | undefined>) {
  return read(async (workspaceId) => {
    const filters = parseQueueFilters(params);
    return listQueue(workspaceId, filters);
  });
}

export async function getTimelineAction(prospectId: string) {
  return read(async (workspaceId) => {
    await requireProspectAccess(prospectId);
    return prospectTimeline(workspaceId, prospectId);
  });
}

/* ------------------------------------------------------- today's leads */

export async function getLeadPoolAction(): Promise<ActionResult<LeadPool>> {
  return read((workspaceId) => getLeadPool(workspaceId));
}

/**
 * Reads, checks and audits the best unprepared leads. Free work only (crawls,
 * Companies House, audits), a batch at a time so it finishes inside one
 * request; the button can be pressed again for the next batch.
 */
export async function prepareLeadsAction(limit?: number): Promise<ActionResult<PrepareResult>> {
  return act(async (workspaceId) => {
    const n = z.coerce.number().int().min(1).max(8).optional().parse(limit);
    const result = await prepareLeads(workspaceId, { limit: n });
    revalidatePath("/outreach");
    return result;
  });
}

export async function skipLeadAction(prospectId: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await requireProspectAccess(prospectId);
    await skipLead(workspaceId, prospectId);
    revalidatePath("/outreach");
    return undefined;
  });
}

/* ------------------------------------------------------------- replies */

export async function checkRepliesAction(): Promise<ActionResult<ReplyCheck>> {
  return act(async (workspaceId) => {
    assertRate(`replies:${workspaceId}`, 6, 60_000, "reply check");
    const result = await checkReplies(workspaceId);
    revalidatePath("/outreach");
    return result;
  });
}

/* ----------------------------------------------------------- legal form */

export async function verifyLegalFormAction(prospectId: string): Promise<ActionResult<LegalFormCheck>> {
  return act(async (workspaceId) => {
    const { prospect } = await requireProspectAccess(prospectId);
    const result = await verifyLegalForm(workspaceId, prospect.businessId);
    revalidatePath(`/prospects/${prospectId}`);
    revalidatePath("/outreach");
    return result;
  });
}

const legalFormSchema = z.object({
  prospectId: z.string().min(1),
  form: z.enum(LEGAL_FORMS),
  evidence: z.string().trim().max(300).nullable().optional(),
  companyNumber: z
    .string()
    .trim()
    .max(12)
    .regex(/^[A-Za-z0-9]*$/)
    .nullable()
    .optional(),
  entityName: z.string().trim().max(160).nullable().optional(),
  fromRegister: z.boolean().optional(),
});

export async function setLegalFormAction(raw: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const input = legalFormSchema.parse(raw);
    const { prospect } = await requireProspectAccess(input.prospectId);
    await setLegalForm(workspaceId, prospect.businessId, {
      form: input.form,
      evidence: input.evidence ?? null,
      companyNumber: input.companyNumber ?? null,
      entityName: input.entityName ?? null,
      fromRegister: input.fromRegister === true,
    });
    revalidatePath(`/prospects/${input.prospectId}`);
    revalidatePath("/outreach");
    return undefined;
  });
}

/** The name an email greets ("Dr Smith"). Blank greets with "Hi there,". */
export async function setContactNameAction(prospectId: string, contactName: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const { prospect } = await requireProspectAccess(prospectId);
    const name = z.string().trim().max(60).parse(contactName);
    await prisma.business.update({
      where: { id: prospect.businessId },
      data: { contactName: name || null },
    });
    await logActivity({
      workspaceId,
      prospectId,
      type: "prospect.note",
      message: name ? `Contact name set to ${name}.` : "Contact name cleared.",
    });
    revalidatePath(`/prospects/${prospectId}`);
    return undefined;
  });
}

/* --------------------------------------------------------------- sending */

export async function getSendingStatusAction(): Promise<ActionResult<SendingStatus>> {
  return read((workspaceId) => sendingStatus(workspaceId));
}

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour time, like 09:00.");

const sendingPolicySchema = z.object({
  timezone: z.string().min(1).max(60),
  // ISO weekdays: 1 is Monday, 7 is Sunday.
  days: z.array(z.number().int().min(1).max(7)).max(7),
  windowStart: clock,
  windowEnd: clock,
  minGapMinutes: z.coerce.number().int().min(1).max(120),
  maxGapMinutes: z.coerce.number().int().min(1).max(240),
  leadMultiplier: z.coerce.number().int().min(1).max(5),
  schedule: z
    .array(
      z.object({
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        cap: z.coerce.number().int().min(0).max(200),
        note: z.string().max(120).nullable().optional(),
      }),
    )
    .max(20),
});

export async function updateSendingPolicyAction(raw: unknown): Promise<ActionResult<SendingStatus>> {
  return act(async (workspaceId) => {
    const input = sendingPolicySchema.parse(raw);
    if (!isValidTimeZone(input.timezone)) {
      throw new AppError({
        kind: "invalid-input",
        message: `"${input.timezone}" is not a time zone.`,
        remedy: "Use a name like Europe/London or Asia/Kolkata.",
      });
    }
    if (input.windowEnd <= input.windowStart) {
      throw new AppError({
        kind: "invalid-input",
        message: "The window has to end after it starts.",
        remedy: "Set an end time later than the start, in the recipients' time zone.",
      });
    }
    const policy = normalisePolicy({
      ...input,
      maxGapMinutes: Math.max(input.minGapMinutes, input.maxGapMinutes),
      schedule: input.schedule.map((s) => ({ from: s.from, cap: s.cap, note: s.note || undefined })),
    });
    await updateSettings(workspaceId, { sendingPolicy: policy });
    revalidatePath("/settings");
    revalidatePath("/outreach");
    return sendingStatus(workspaceId);
  });
}

const senderSchema = z.object({
  senderName: z.string().trim().max(80),
  senderCompany: z.string().trim().max(80),
  senderWebsite: z.string().trim().max(120),
  senderIntro: z.string().trim().max(240),
  senderPostalAddress: z.string().trim().max(300),
  outreachOffer: z.string().trim().min(10).max(240),
  outreachCta: z.string().trim().min(10).max(240),
  optOutLine: z.string().trim().min(10).max(200),
});

/** The sender's own words: every email's frame. */
export async function updateOutreachSenderAction(raw: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const input = senderSchema.parse(raw);
    await updateSettings(workspaceId, input);
    revalidatePath("/settings");
    revalidatePath("/outreach");
    return undefined;
  });
}

export async function setCountryRuleAction(code: string, rule: string): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const c = z
      .string()
      .regex(/^[A-Z]{2}$/)
      .parse(code);
    const r = z.enum(["allow", "block", "default"]).parse(rule);
    const settings = await getSettings(workspaceId);
    const next = { ...settings.countryRules };
    if (r === "default") delete next[c];
    else next[c] = r;
    await updateSettings(workspaceId, { countryRules: next });
    revalidatePath("/settings");
    revalidatePath("/discover");
    revalidatePath("/outreach");
    return undefined;
  });
}

const band = z
  .object({ low: z.coerce.number().min(0).max(10_000_000), high: z.coerce.number().min(0).max(10_000_000) })
  .refine((b) => b.high >= b.low, "The high end must be at least the low end.");

const pricingSchema = z
  .object({
    currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, like USD."),
    starter: band,
    standard: band,
    premium: band,
    monthly: band.nullable().optional(),
  })
  .nullable();

export async function updatePricingBandsAction(raw: unknown): Promise<ActionResult> {
  return act(async (workspaceId) => {
    const bands = pricingSchema.parse(raw);
    await updateSettings(workspaceId, { pricingBands: bands ? { ...bands, monthly: bands.monthly ?? null } : null });
    revalidatePath("/settings");
    return undefined;
  });
}

/**
 * Sends one approved message, for the paced sender on the Outreach page.
 *
 * Returns how long to wait before the next one (a random gap inside the
 * policy's range, so the sends do not land on a machine-regular beat), or,
 * when the policy says not now, why and until when. The cap and the gap are
 * enforced again inside `sendApproved`; this only lets the page wait politely
 * instead of hammering a refusal.
 */
export async function sendOneApprovedAction(messageId: string): Promise<
  ActionResult<
    | { status: "sent"; detail: string; waitMs: number }
    | { status: "manual"; detail: string; waitMs: 0 }
    | { status: "paused"; detail: string; remedy: string; nextAllowedAt: string | null }
  >
> {
  return act(async (workspaceId) => {
    await requireMessageAccess(messageId);
    try {
      const result = await sendApproved(workspaceId, messageId);
      revalidatePath("/outreach");
      if (result.status === "sent") {
        const policy = await getSendingPolicy(workspaceId);
        return { status: "sent" as const, detail: result.detail, waitMs: pacedGapMs(policy) };
      }
      return { status: "manual" as const, detail: result.detail, waitMs: 0 as const };
    } catch (e) {
      const err = toAppError(e);
      if (err.kind === "rate-limited" || (err.kind === "conflict" && err.retryable)) {
        return {
          status: "paused" as const,
          detail: err.message,
          remedy: err.remedy,
          nextAllowedAt: err.detail ?? null,
        };
      }
      throw err;
    }
  });
}

/* ---------------------------------------------------------------- claude (mcp) */

/**
 * Generates the token Claude uses to reach this workspace over MCP, replacing
 * any earlier one. Returned once: only its hash is stored.
 */
export async function createMcpTokenAction(): Promise<ActionResult<{ token: string }>> {
  return act(async (workspaceId) => {
    const ctx = await getWorkspaceContext();
    assertRate(`mcp-token:${workspaceId}`, 5, 60_000, "token generation");
    const token = await createMcpToken(workspaceId, ctx.userId);
    revalidatePath("/settings");
    return { token };
  });
}

export async function revokeMcpTokenAction(): Promise<ActionResult> {
  return act(async (workspaceId) => {
    await revokeMcpToken(workspaceId);
    revalidatePath("/settings");
    return undefined;
  });
}
