import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceContext } from "@/db/workspace";

/**
 * Claude over MCP: it must not be able to reach a workspace without the
 * token, and must not be able to send, approve or build with one.
 */

const ctxFor = vi.hoisted(() => ({ value: null as WorkspaceContext | null }));

vi.mock("@/services/mcp-tokens", async (orig) => ({
  ...(await orig<typeof import("@/services/mcp-tokens")>()),
  contextForMcpToken: vi.fn(async (raw: string | undefined) => (raw === "llmcp_good" ? ctxFor.value : null)),
}));

const { POST, GET } = await import("@/app/api/mcp/route");
const { MCP_TOOLS, listMcpTools } = await import("@/services/mcp");
const { contextForMcpToken: realContext } = await vi.importActual<typeof import("@/services/mcp-tokens")>(
  "@/services/mcp-tokens",
);

const owner: WorkspaceContext = {
  workspaceId: "ws_1",
  workspaceName: "Northwind",
  userId: "u_1",
  userName: "Sam",
  userEmail: "sam@northwind.example",
  role: "owner",
  guest: false,
};

function rpc(body: unknown, token?: string) {
  return POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  ctxFor.value = owner;
});

describe("MCP authentication", () => {
  it("refuses a request with no token, or a wrong one, with 401", async () => {
    for (const token of [undefined, "llmcp_wrong"]) {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    }
  });

  it("rejects a malformed token before looking anything up", async () => {
    for (const t of [null, "", "Bearer x", "sk_live_abc", "llmcp_short"]) {
      expect(await realContext(t)).toBeNull();
    }
  });

  it("answers initialize, and has no event stream", async () => {
    const res = await rpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      "llmcp_good",
    );
    const json = await res.json();
    expect(json.result.protocolVersion).toBe("2025-06-18");
    expect(json.result.capabilities.tools).toBeDefined();
    expect(GET().status).toBe(405);
  });

  it("acknowledges a notification without a body", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, "llmcp_good");
    expect(res.status).toBe(202);
  });
});

describe("what Claude can do", () => {
  it("has no tool that sends, approves, builds, deploys or discovers", () => {
    const names = MCP_TOOLS.map((t) => t.name);
    for (const n of names) expect(n).not.toMatch(/send|approve|build|deploy|discover|campaign|delete|run/i);
    expect(MCP_TOOLS.filter((t) => t.writes).map((t) => t.name).sort()).toEqual([
      "add_note",
      "audit_prospect",
      "complete_task",
      "create_task",
      "mark_reply",
      "prepare_leads",
      "propose_search",
      "save_draft",
      "set_stage",
      "tag_prospects",
      "update_prospect",
    ]);
  });

  it("cannot even import the functions that send, build or run a paid search", () => {
    const source = readFileSync(path.resolve(import.meta.dirname, "../src/services/mcp.ts"), "utf8");
    expect(source).not.toMatch(/\b(sendApproved|approveForSend|sendMessage|approveMessage|startBuild|bulkSend|runCampaign)\b/);
    // Taking a tag off is the only deletion. Records are never removed.
    const deletions = source.match(/prisma\.\w+\.delete\w*/g) ?? [];
    expect(deletions).toEqual(["prisma.prospectTag.deleteMany"]);
  });

  it("publishes a JSON schema for every tool", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, "llmcp_good");
    const { result } = await res.json();
    expect(result.tools).toHaveLength(listMcpTools().length);
    for (const t of result.tools) expect(t.inputSchema.type).toBe("object");
  });

  it("refuses a write from a read-only role, as a tool error Claude can read", async () => {
    ctxFor.value = { ...owner, role: "viewer" };
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "add_note", arguments: { prospectId: "p_1", body: "Called, left a message." } },
      },
      "llmcp_good",
    );
    const { result } = await res.json();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/read-only/i);
  });

  it("reports invalid arguments instead of running the tool", async () => {
    const res = await rpc(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "save_draft", arguments: { prospectId: "p_1" } } },
      "llmcp_good",
    );
    const { result } = await res.json();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/body/);
  });

  it("says so when a tool does not exist", async () => {
    const res = await rpc(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "send_email", arguments: {} } },
      "llmcp_good",
    );
    const { result } = await res.json();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/no tool called/i);
  });
});
