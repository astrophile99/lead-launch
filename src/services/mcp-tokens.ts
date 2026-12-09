import { randomBytes } from "node:crypto";
import { prisma } from "@/db/client";
import type { WorkspaceContext } from "@/db/workspace";
import { sha256 } from "@/lib/crypto";
import { fromJson, toJson } from "@/lib/json";

/**
 * The token that lets Claude reach one workspace over MCP.
 *
 * One per workspace, shown once, stored only as a hash: a copy of the database
 * does not hand anyone a working token. The hash is in the Setting key itself,
 * so finding the workspace for a token is one indexed lookup with no secret to
 * compare. Generating a new one replaces the old one, which stops working.
 *
 * The token acts as the user who generated it, with that user's role. It does
 * not widen anything: the MCP tools cannot send, approve or build.
 */

const PREFIX = "mcp.token:";
const TOKEN_PREFIX = "llmcp_";

type Stored = { userId: string; createdAt: string; lastUsedAt: string | null; hint: string };

export type McpTokenStatus = { exists: false } | { exists: true; hint: string; createdAt: string; lastUsedAt: string | null };

export async function mcpTokenStatus(workspaceId: string): Promise<McpTokenStatus> {
  const row = await prisma.setting.findFirst({
    where: { workspaceId, key: { startsWith: PREFIX } },
    select: { valueJson: true },
  });
  const v = row ? fromJson<Stored | null>(row.valueJson, null) : null;
  return v ? { exists: true, hint: v.hint, createdAt: v.createdAt, lastUsedAt: v.lastUsedAt } : { exists: false };
}

/** Replaces the workspace's token and returns the new one. Shown once. */
export async function createMcpToken(workspaceId: string, userId: string): Promise<string> {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const stored: Stored = {
    userId,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    hint: `${token.slice(0, TOKEN_PREFIX.length + 4)}…${token.slice(-4)}`,
  };
  await prisma.$transaction([
    prisma.setting.deleteMany({ where: { workspaceId, key: { startsWith: PREFIX } } }),
    prisma.setting.create({ data: { workspaceId, key: `${PREFIX}${sha256(token)}`, valueJson: toJson(stored) } }),
  ]);
  return token;
}

export async function revokeMcpToken(workspaceId: string): Promise<void> {
  await prisma.setting.deleteMany({ where: { workspaceId, key: { startsWith: PREFIX } } });
}

/**
 * The workspace context a bearer token stands for, or null. Null for anything
 * malformed, unknown or revoked, and for a user who has since left the
 * workspace.
 */
export async function contextForMcpToken(raw: string | null | undefined): Promise<WorkspaceContext | null> {
  const token = (raw ?? "").trim();
  if (!token.startsWith(TOKEN_PREFIX) || token.length < 40 || token.length > 100) return null;

  const row = await prisma.setting.findFirst({
    where: { key: `${PREFIX}${sha256(token)}` },
    select: { id: true, workspaceId: true, valueJson: true },
  });
  const stored = row ? fromJson<Stored | null>(row.valueJson, null) : null;
  if (!row || !stored) return null;

  const user = await prisma.user.findFirst({
    where: { id: stored.userId, workspaceId: row.workspaceId },
    select: { id: true, name: true, email: true, role: true, workspace: { select: { name: true } } },
  });
  if (!user) return null;

  // Recorded at most hourly, so a busy session is not a write per call.
  const now = Date.now();
  if (!stored.lastUsedAt || now - Date.parse(stored.lastUsedAt) > 3_600_000) {
    await prisma.setting.update({
      where: { id: row.id },
      data: { valueJson: toJson({ ...stored, lastUsedAt: new Date(now).toISOString() }) },
    });
  }

  return {
    workspaceId: row.workspaceId,
    workspaceName: user.workspace.name,
    userId: user.id,
    userName: user.name,
    userEmail: user.email,
    role: user.role as WorkspaceContext["role"],
    guest: false,
  };
}
