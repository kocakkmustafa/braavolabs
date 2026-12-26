/**
 * BRA-261 (review of #372): the NL-edit preview knows the TENANT's connector (mcp_) tools too, so "add <connector tool>"
 * keeps working as it did on main (apply validated it against the tenant's connector list), while a tool the actor may
 * not assign is still dropped and reported. Policy = the real tool-policy; only the DB and the connector list are faked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ plan: vi.fn(), tenantFind: vi.fn(), connectors: vi.fn(), warn: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: { tenant: { findUnique: h.tenantFind } }, tenantTx: vi.fn() }));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: h.plan }));
vi.mock("../../marketplace/dynamic-tools", () => ({ listConnectorToolsForTenant: h.connectors }));

import { previewNaturalLanguageEdit } from "../nl-edit-preview";
import type { AgentConfig } from "../nl-editor";

const base: AgentConfig = { name: "A", role: "writer", systemPrompt: "base", model: "claude-haiku-5-5", temperature: 0.7, maxTokens: 1024, tools: ["web_search"] };
const LOW = { name: "mcp_github_Create-Issue", meta: { riskLevel: "low", moneyTouching: false } };
const NO_META = { name: "mcp_github_Delete-Repo", meta: undefined };
const run = (instruction: string, role = "OWNER", tools = base.tools) =>
  previewNaturalLanguageEdit({ instruction, currentConfig: { ...base, tools }, tenantId: "t1", role });

beforeEach(() => {
  vi.clearAllMocks();
  h.tenantFind.mockResolvedValue({ plan: "TEAM" });
  h.plan.mockResolvedValue("TEAM");
  h.connectors.mockResolvedValue([LOW, NO_META]);
});

it("the model the preview shows is the one it hands over to be saved", async () => {
  const r = await run("use sonnet");
  expect(r.changes).toMatchObject([{ field: "model", oldValue: base.model }]);
  expect(r.changes[0].newValue).toBe(r.updatedConfig.model);
  expect(r.changes[0].reason).toContain(r.updatedConfig.model);
});

describe("connector (mcp_) tools through the preview", () => {
  it("an enabled, low-risk connector tool typed in lower case is added under its REAL name (case kept) — even for a MEMBER", async () => {
    const r = await run("add mcp_github_create-issue tool", "MEMBER");
    expect(r.updatedConfig.tools).toEqual(["web_search", "mcp_github_Create-Issue"]);
    expect(r.droppedTools).toEqual([]);
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0].newValue).toEqual(["web_search", "mcp_github_Create-Issue"]);
  });
  it("a connector tool without a derived risk meta is elevated: a MEMBER's preview drops it and says so; an OWNER keeps it", async () => {
    const m = await run("add mcp_github_delete-repo tool and use sonnet", "MEMBER");
    expect(m.updatedConfig.tools).toEqual(["web_search"]);
    expect(m.droppedTools).toEqual(["mcp_github_Delete-Repo"]);
    expect(m.updatedConfig.model).toBe("claude-sonnet-5-5");
    const o = await run("add mcp_github_delete-repo tool", "OWNER");
    expect(o.updatedConfig.tools).toEqual(["web_search", "mcp_github_Delete-Repo"]);
  });
  it("a connector the tenant has not enabled is NOT added and is reported (not an available tool)", async () => {
    h.connectors.mockResolvedValue([]);
    const r = await run("add mcp_github_create-issue tool");
    expect(r.updatedConfig.tools).toEqual(["web_search"]);
    expect(r.droppedTools).toEqual(["mcp_github_create-issue"]);
  });
  it("an unreadable connector list fails closed: the connector tool is not added (reported), static tools still work", async () => {
    h.connectors.mockRejectedValue(new Error("db down"));
    const r = await run("add mcp_github_create-issue tool and add linkedin posting tool");
    expect(r.updatedConfig.tools).not.toContain("mcp_github_Create-Issue");
    expect((await run("add linkedin posting tool")).updatedConfig.tools).toEqual(["web_search", "social_create_post"]);
  });
  it("the connector list is read only when the instruction names an mcp_ tool (no extra query for ordinary edits)", async () => {
    await run("use sonnet");
    await run("add linkedin posting tool");
    expect(h.connectors).not.toHaveBeenCalled();
  });
  // BRA-227 PR-1b(b) (#372 lows)
  it("re-adding a connector tool the agent already has, typed in lower case, shows it ONCE (no duplicate in the config or in the change)", async () => {
    const r = await run("add mcp_github_create-issue tool", "OWNER", ["web_search", "mcp_github_Create-Issue"]);
    expect(r.updatedConfig.tools.filter((t) => t === "mcp_github_Create-Issue")).toHaveLength(1);
    expect(new Set(r.updatedConfig.tools).size).toBe(r.updatedConfig.tools.length);
    for (const c of r.changes.filter((x) => x.field === "tools")) {
      const nv = c.newValue as string[];
      expect(new Set(nv).size).toBe(nv.length);
    }
  });
  // BRA-266 D1
  it("re-adding a connector tool the agent already holds is a no-op: no tools change, no fake 'Added' summary", async () => {
    const held = ["web_search", "mcp_github_Create-Issue"];
    const r = await run("add mcp_github_create-issue tool", "OWNER", held);
    expect(r.updatedConfig.tools).toEqual(held);
    expect(r.changes.filter((c) => c.field === "tools")).toEqual([]);
    expect(r.summary).not.toMatch(/Added/);
  });
  it("an unreadable connector list is logged (warn) and treated as 'no connector tools' (fail-closed, unchanged)", async () => {
    h.connectors.mockRejectedValue(new Error("connector store down"));
    const r = await run("add mcp_github_create-issue tool");
    expect(r.droppedTools).toEqual(["mcp_github_create-issue"]);
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect((h.warn.mock.calls[0][0] as { err: Error }).err.message).toBe("connector store down");
  });
});
