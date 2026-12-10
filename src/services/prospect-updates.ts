import type { PipelineStage } from "@/config/pipeline";
import { prisma } from "@/db/client";
import { AppError } from "@/lib/errors";
import { logActivity } from "./activity";
import { refreshSuggestedTask } from "./opportunity";

/**
 * Moves a prospect to a sales stage, for the UI and for Claude over MCP alike.
 *
 * Records when a meeting actually happened, so the build gate can tell "we
 * spoke" from "we guessed". Changing the stage does NOT start a build,
 * generate a brief, draft a message or call any provider.
 */
export async function setProspectStage(
  workspaceId: string,
  prospectId: string,
  stage: PipelineStage,
  by?: string,
): Promise<{ from: string; to: PipelineStage }> {
  const prospect = await prisma.prospect.findFirst({
    where: { id: prospectId, workspaceId },
    select: { stage: true, meetingAt: true },
  });
  if (!prospect) {
    throw new AppError({ kind: "not-found", message: "Prospect not found.", remedy: "Refresh the prospect list." });
  }
  if (prospect.stage === stage) return { from: stage, to: stage };

  const meetingAt = stage === "meeting-completed" && !prospect.meetingAt ? new Date() : prospect.meetingAt;
  await prisma.prospect.update({ where: { id: prospectId }, data: { stage, meetingAt } });
  await logActivity({
    workspaceId,
    prospectId,
    type: "prospect.stage-changed",
    message: `Stage changed from ${prospect.stage} to ${stage}${by ? ` by ${by}` : ""}.`,
    meta: { from: prospect.stage, to: stage },
  });
  await refreshSuggestedTask(workspaceId, prospectId);
  return { from: prospect.stage, to: stage };
}
