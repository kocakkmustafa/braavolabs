// MAL-01 c: the step lookup behind a member's report carries the tenant.
import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { recordUsageReport } from "../usage-report-store";

describe("a member's report naming an agent", () => {
  it("looks the step up through run > pipeline > company of the tenant", async () => {
    const found = { findFirst: async () => ({ id: "x" }) };
    const findFirst = vi.fn(async (_args: unknown) => null);
    const tx = { company: found, pipeline: found, agent: found, run: found, companyMember: found,
      runStep: { findFirst } } as unknown as Prisma.TransactionClient;
    expect(await recordUsageReport(tx, "t1", { userId: "u1", reach: "own" }, {
      version: "client-usage-report.v1", callId: "c", route: "tenant-key", provider: "DEEPSEEK", model: "deepseek-chat",
      inputTokens: 1, outputTokens: 1, reportedAt: "2026-12-21T09:00:00.000Z",
      scope: { companyId: "c1", projectId: "p1", agentId: "a1", runId: "r1" } })).toEqual({ status: "unknown-scope" });
    expect(findFirst.mock.calls[0][0]).toMatchObject({
      where: { runId: "r1", agentId: "a1", run: { pipeline: { companyId: "c1", company: { tenantId: "t1" } } } } });
  });
});
