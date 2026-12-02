/**
 * BRA-213 — web_research_deep through the REAL executeTool: the executor hands
 * the calling run step to the handler (tool-call context), so the research
 * session is tied to that step and stops when its run is cancelled. Without the
 * context the session would have no originating step and never be cancelled.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const startResearch = vi.hoisted(() => vi.fn());
const assertSearchProviderConfigured = vi.hoisted(() => vi.fn());
const companyFindUnique = vi.hoisted(() => vi.fn());
const companyFindFirst = vi.hoisted(() => vi.fn());
const toolCallCreate = vi.hoisted(() => vi.fn());
const toolCallCount = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    company: {
      findUnique: (...a: unknown[]) => companyFindUnique(...a),
      findFirst: (...a: unknown[]) => companyFindFirst(...a),
    },
    toolCall: { create: (...a: unknown[]) => toolCallCreate(...a), count: (...a: unknown[]) => toolCallCount(...a) },
    activityLog: { create: vi.fn().mockResolvedValue({}) },
  },
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../research/research.service", () => ({
  startResearch: (...a: unknown[]) => startResearch(...a),
  assertSearchProviderConfigured: () => assertSearchProviderConfigured(),
}));

import { executeTool } from "../tool-executor";

const ctx = { runId: "run-1", runStepId: "step-7", companyId: "company-1", tenantId: "tenant-1" };

beforeEach(() => {
  vi.clearAllMocks();
  companyFindUnique.mockResolvedValue({ id: "company-1", tenantId: "tenant-1" });
  companyFindFirst.mockResolvedValue({ id: "company-1" });
  toolCallCreate.mockResolvedValue({});
  toolCallCount.mockResolvedValue(0);
  startResearch.mockResolvedValue({ sessionId: "sess-1" });
});

describe("executeTool → web_research_deep", () => {
  it("passes the calling run step to the research session and clamps the model's limits", async () => {
    const r = await executeTool(
      "web_research_deep",
      { companyId: "company-1", query: "what changed in the market", maxRounds: 40, maxSources: 900, maxCostUsd: 500 },
      ctx,
    );
    expect(r.status).toBe("COMPLETED");
    expect(startResearch).toHaveBeenCalledWith(
      expect.objectContaining({ initiatedByRunStepId: "step-7", maxRounds: 6, maxSources: 40, maxCostUsd: 10 }),
    );
  });

  it("is still refused in a hierarchical loop (#330 paid-call guard runs before the handler/context)", async () => {
    const r = await executeTool(
      "web_research_deep",
      { companyId: "company-1", query: "what changed in the market" },
      { ...ctx, hierarchical: true },
    );
    expect(r.status).toBe("FAILED");
    expect(startResearch).not.toHaveBeenCalled();
    expect(assertSearchProviderConfigured).not.toHaveBeenCalled();
  });

  it("is a FAILED tool call (not a success) when no search provider key is configured", async () => {
    assertSearchProviderConfigured.mockImplementation(() => {
      throw new Error("No web-research search provider configured. Set WEB_RESEARCH_PROVIDER + the matching API key.");
    });
    const r = await executeTool("web_research_deep", { companyId: "company-1", query: "what changed in the market" }, ctx);
    expect(r.status).toBe("FAILED");
    expect(r.error).toMatch(/No web-research search provider configured/);
    expect(startResearch).not.toHaveBeenCalled();
  });
});
