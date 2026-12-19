/**
 * BRA-214(a): the four paid outside-call tools (meta.paidExternalCall) are refused by executeTool in EVERY loop,
 * sequential included, whatever EXACT_ACTION_APPROVAL says, before any approval row, handler or provider call.
 * Live (v0.2.7 / v0.2.8) ran them without approval in sequential runs for BALANCED / AUTONOMOUS agents.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const approvalCreate = vi.hoisted(() => vi.fn());
const toolCallCreate = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    approval: { create: (...a: unknown[]) => approvalCreate(...a), deleteMany: vi.fn() },
    run: { findFirst: async () => ({ status: "RUNNING" }), updateMany: async () => ({ count: 1 }) },
    activityLog: { create: vi.fn().mockResolvedValue({}) },
    toolCall: { create: (...a: unknown[]) => toolCallCreate(...a), count: vi.fn().mockResolvedValue(0) },
    company: { findUnique: vi.fn(), findFirst: vi.fn() },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

import { executeTool } from "../tool-executor";
import { getTool, getToolNames } from "../registry";

const PAID = ["generate_image", "generate_video", "text_to_speech", "web_research_deep"] as const;
const AUTONOMIES = ["SUPERVISED", "BALANCED", "AUTONOMOUS"] as const;
const base = { runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: "tenant-a" };

let saved: string | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  saved = process.env.EXACT_ACTION_APPROVAL;
});
afterEach(() => {
  if (saved === undefined) delete process.env.EXACT_ACTION_APPROVAL; else process.env.EXACT_ACTION_APPROVAL = saved;
});

describe("paid outside-call tools: refused in every loop", () => {
  it("the paid set in the registry is exactly the four tools (a fifth must be added here on purpose)", () => {
    const flagged = getToolNames().filter((n) => getTool(n)?.meta?.paidExternalCall).sort();
    expect(flagged).toEqual([...PAID].sort());
  });

  it("does not lift refusal for estimated costs under the provider cap", async () => {
    const { createPaidSpend } = await import("../../approval/paid-spend");
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    try {
      const spend = createPaidSpend({ limitMicros: 1000000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: vi.fn() });
      for (const name of PAID) {
        const handler = vi.spyOn(getTool(name)!, "handler").mockRejectedValue(new Error("unexpected dispatch"));
        try {
          const result = await executeTool(name, {}, { ...base, sequential: true, spend });
          expect(result.error).toMatch(/not available/);
          expect(handler).not.toHaveBeenCalled();
        } finally { handler.mockRestore(); }
      }
      expect(approvalCreate).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  for (const flag of ["unset", "true"]) {
    for (const autonomy of AUTONOMIES) {
      for (const hierarchical of [undefined, "worker", "manager"] as const) {
        it(`EXACT_ACTION_APPROVAL ${flag} · ${autonomy} · ${hierarchical ?? "sequential"}: all four refused, no approval, no handler`, async () => {
          if (flag === "unset") delete process.env.EXACT_ACTION_APPROVAL; else process.env.EXACT_ACTION_APPROVAL = flag;
          for (const name of PAID) {
            const handler = vi.spyOn(getTool(name)!, "handler");
            const r = await executeTool(name, { companyId: "company-a", prompt: "p", text: "t", query: "q" },
              { ...base, autonomy, ...(hierarchical ? { hierarchical } : {}) });
            expect(r.status, name).toBe("FAILED");
            expect(r.error, name).toMatch(/not available/);
            expect(handler, name).not.toHaveBeenCalled();
            handler.mockRestore();
          }
          expect(approvalCreate).not.toHaveBeenCalled();
        });
      }
    }
  }

  it("the sequential refusal names the reason, the hierarchical one keeps its text", async () => {
    const seq = await executeTool("generate_image", { companyId: "company-a", prompt: "p" }, base);
    expect(seq.error).toMatch(/approval grant that is not enabled/);
    const hier = await executeTool("generate_image", { companyId: "company-a", prompt: "p" }, { ...base, hierarchical: "worker" });
    expect(hier.error).toMatch(/not available in hierarchical runs/);
  });
});
