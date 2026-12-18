import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("run receipt snapshots", () => {
  it("keeps earlier claims, counts a late settlement once and never assumes a missing receipt is free", async () => {
    const { readReceiptUsage } = await import("../receipt-usage");
    const db = makeClient();
    const seed = await seedTenant(db, "snapshot");
    const { tenantId, companyId, pipelineId } = seed;
    try {
      const runId = await seedRun(db, seed, "RUNNING");
      const read = () => readReceiptUsage(tenantId, runId);
      expect(await read()).toMatchObject({ status: "unknown", settled: null });
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const claimAt = new Date();
      const step = await db.runStep.create({ data: {
        runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt,
      } });
      const open = (at: Date) => db.spendHold.create({ data: {
        tenantId, callId: randomUUID(), binding: randomUUID(), companyId, projectId: pipelineId, runId,
        stepId: step.id, agentId: agent.id, model: "synthetic", claimAt: at, maximum: 100n,
        payer: "tenant", keySource: "tenant", state: "open",
      } });
      const close = (callId: string, actual: bigint | null) => db.spendHold.updateMany({
        where: { tenantId, callId, state: "open" },
        data: { state: actual === null ? "cancelled" : "settled", actual, closedAt: new Date() },
      });
      const first = await open(claimAt);
      expect(await read()).toMatchObject({ revision: 1, pending: 1, settled: null });
      await close(first.callId, 0n);
      expect(await read()).toMatchObject({ revision: 2, settled: { calls: 1, totalMicroUsd: "0" } });
      const retry = new Date(claimAt.getTime() + 1);
      await db.runStep.update({ where: { id: step.id }, data: { startedAt: retry } });
      const second = await open(retry);
      const cut = await open(retry);
      await close(cut.callId, null);
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED" } });
      expect(await read()).toMatchObject({ revision: 5, pending: 1, cancelled: 1, settled: { calls: 1 } });
      const results = await Promise.all([close(second.callId, 73n), close(second.callId, 73n)]);
      expect(results.map(r => r.count).sort()).toEqual([0, 1]);
      expect(await read()).toMatchObject({ revision: 6, status: "partial", session: null, pending: 0,
        settled: { calls: 2, totalMicroUsd: "73", agents: [{ agentId: agent.id, microUsd: "73" }] } });
      expect(await readReceiptUsage(randomUUID(), runId)).toMatchObject({ status: "unknown", settled: null });
      await db.run.update({ where: { id: runId }, data: { workspaceId: randomUUID() } });
      expect(await read()).toMatchObject({ status: "unknown", settled: null });
    } finally {
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
