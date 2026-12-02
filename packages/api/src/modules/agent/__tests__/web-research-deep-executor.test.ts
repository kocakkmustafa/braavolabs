/**
 * BRA-213 — web_research_deep: the handler gets the calling run step through the tool-call context, so the research
 * session is tied to that step and stops when its run is cancelled. Without the context the session would have no
 * originating step and never be cancelled.
 *
 * BRA-214(a): executeTool now REFUSES every paid outside-call tool in every loop (sequential too), so the handler
 * behaviours are pinned by running the registered handler inside the same tool-call context executeTool sets up; the
 * refusal itself is pinned in tool-executor-paid-refusal.test.ts. Remove the refusal (BRA-214(b)) and these go back
 * through executeTool.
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
import { getTool } from "../registry";
import { runWithToolCallContext } from "../../../lib/tool-call-context";

const ctx = { runId: "run-1", runStepId: "step-7", companyId: "company-1", tenantId: "tenant-1" };

beforeEach(() => {
  vi.clearAllMocks();
  companyFindUnique.mockResolvedValue({ id: "company-1", tenantId: "tenant-1" });
  companyFindFirst.mockResolvedValue({ id: "company-1" });
  toolCallCreate.mockResolvedValue({});
  toolCallCount.mockResolvedValue(0);
  startResearch.mockResolvedValue({ sessionId: "sess-1" });
});

const handlerOf = () => getTool("web_research_deep")!.handler;
const inCtx = <T,>(fn: () => Promise<T>) =>
  runWithToolCallContext({ runId: "run-1", runStepId: "step-7", tenantId: "tenant-1", companyId: "company-1" }, fn);

describe("web_research_deep handler (inside the tool-call context)", () => {
  it("passes the calling run step to the research session and clamps the model's limits", async () => {
    await inCtx(() => handlerOf()(
      { companyId: "company-1", query: "what changed in the market", maxRounds: 40, maxSources: 900, maxCostUsd: 500 },
    ));
    expect(startResearch).toHaveBeenCalledWith(
      expect.objectContaining({ initiatedByRunStepId: "step-7", maxRounds: 6, maxSources: 40, maxCostUsd: 10 }),
    );
  });

  it("throws (a FAILED tool call, not a success) when no search provider key is configured", async () => {
    assertSearchProviderConfigured.mockImplementation(() => {
      throw new Error("No web-research search provider configured. Set WEB_RESEARCH_PROVIDER + the matching API key.");
    });
    await expect(inCtx(() => handlerOf()({ companyId: "company-1", query: "what changed in the market" })))
      .rejects.toThrow(/No web-research search provider configured/);
    expect(startResearch).not.toHaveBeenCalled();
  });
});

describe("executeTool → web_research_deep is refused in every loop (BRA-214(a))", () => {
  it("sequential: refused before the handler", async () => {
    const r = await executeTool("web_research_deep", { companyId: "company-1", query: "what changed in the market" }, ctx);
    expect(r.status).toBe("FAILED");
    expect(r.error).toMatch(/not available/);
    expect(startResearch).not.toHaveBeenCalled();
    expect(assertSearchProviderConfigured).not.toHaveBeenCalled();
  });

  it("hierarchical: refused before the handler/context (#330 paid-call guard)", async () => {
    const r = await executeTool(
      "web_research_deep",
      { companyId: "company-1", query: "what changed in the market" },
      { ...ctx, hierarchical: true },
    );
    expect(r.status).toBe("FAILED");
    expect(startResearch).not.toHaveBeenCalled();
    expect(assertSearchProviderConfigured).not.toHaveBeenCalled();
  });
});
