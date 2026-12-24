import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

const byId = <T extends { agentId: string }>(list: T[]) => [...list].sort((x, y) => (x.agentId < y.agentId ? -1 : 1));

// GOZ-04: #731 settled receipts matched step by step against recorded run,
// step and agent cost, read in the same transaction as the receipts.
describe.skipIf(!hasTestDb)("run receipt match", () => {
  it("matches per agent, shows a step-level gap equal totals hide, and waits for a finished run", async () => {
    const { readReceiptUsage } = await import("../receipt-usage");
    const db = makeClient();
    const seed = await seedTenant(db, "receipt-match");
    const { tenantId, companyId, pipelineId } = seed;
    try {
      const runId = await seedRun(db, seed, "RUNNING");
      const read = () => readReceiptUsage(tenantId, runId);
      const agent = (name: string) => db.agent.create({ data: { companyId, name, role: "test", systemPrompt: "" } });
      const manager = await agent("manager");
      const worker = await agent("worker");
      // A real hierarchical pipeline: the manager row is recognised structurally, not by its name.
      await db.pipeline.update({ where: { id: pipelineId }, data: { pipelineType: "HIERARCHICAL", managerAgentId: manager.id } });
      const claimAt = new Date();
      const row = (agentId: string, name: string, stepIndex: number) =>
        db.runStep.create({
          data: {
            runId,
            agentId,
            name,
            stepIndex,
            reasoning: "test",
            status: "RUNNING",
            startedAt: claimAt,
          },
        });
      const dispatch = await row(manager.id, "manager:dispatch", 0);
      const work = await row(worker.id, "delegate", 1);
      const settle = async (stepId: string, agentId: string, actual: bigint) => {
        const callId = randomUUID();
        await db.spendHold.create({
          data: {
            tenantId,
            callId,
            binding: randomUUID(),
            companyId,
            projectId: pipelineId,
            runId,
            stepId,
            agentId,
            model: "synthetic",
            claimAt,
            maximum: 100n,
            payer: "tenant",
            keySource: "tenant",
            state: "open",
          },
        });
        await db.spendHold.updateMany({
          where: { tenantId, callId, state: "open" },
          data: { state: "settled", actual, closedAt: new Date() },
        });
        await db.activityLog.create({
          data: {
            tenantId,
            actor: "system",
            resource: "run",
            resourceId: runId,
            action: "model.spend",
            details: { callId, runStepId: stepId, actualMicros: actual.toString() },
          },
        });
      };
      await settle(dispatch.id, manager.id, 12n);
      await settle(work.id, worker.id, 30n);
      await settle(work.id, worker.id, 5n);
      // Live run: receipts only, nothing compared yet.
      expect((await read()).match).toMatchObject({ status: "pending", settledMicroUsd: "47", runRecordedMicroUsd: null });

      // Finished hierarchical run: the manager's cost is on the run only, the worker's on its row.
      await db.runStep.updateMany({ where: { runId }, data: { status: "COMPLETED" } });
      await db.runStep.update({ where: { id: work.id }, data: { costUsd: "0.000035" } });
      await db.run.update({ where: { id: runId }, data: { status: "COMPLETED", costUsd: "0.000047" } });
      expect((await read()).match).toEqual({
        version: "run-receipt-match.v1",
        status: "matched",
        settledMicroUsd: "47",
        runRecordedMicroUsd: "47",
        unassignedMicroUsd: "0",
        stepsOverRunMicroUsd: "0",
        agents: byId([
          { agentId: manager.id, settledMicroUsd: "12", recordedMicroUsd: "12", outsideMicroUsd: "0", shortMicroUsd: "0", matched: true },
          { agentId: worker.id, settledMicroUsd: "35", recordedMicroUsd: "35", outsideMicroUsd: "0", shortMicroUsd: "0", matched: true },
        ]),
      });
      // MAL-03 coverage agrees on totals; the match is additive and leaves the revision alone.
      expect(await read()).toMatchObject({ revision: 6, coverage: { outsideMicroUsd: "0", covered: true } });

      // Same run total, worker row records 5 more than its receipts: the manager then looks 5 short.
      await db.runStep.update({ where: { id: work.id }, data: { costUsd: "0.00004" } });
      const shifted = await read();
      // The totals are equal, but 5 of the worker's cost has no receipt: coverage says so (it read "covered" before).
      expect(shifted.coverage).toMatchObject({ outsideMicroUsd: "5", covered: false });
      expect(shifted.match).toMatchObject({
        status: "differs",
        unassignedMicroUsd: "0",
        agents: byId([
          { agentId: manager.id, recordedMicroUsd: "7", shortMicroUsd: "5", matched: false },
          { agentId: worker.id, recordedMicroUsd: "40", outsideMicroUsd: "5", matched: false },
        ]),
      });

      // A step left RUNNING after a stop can still record cost: back to pending.
      await db.runStep.update({ where: { id: work.id }, data: { status: "RUNNING" } });
      expect((await read()).match).toMatchObject({ status: "pending" });
      await db.runStep.update({ where: { id: work.id }, data: { status: "COMPLETED", costUsd: "0.000035" } });

      // A receipt whose step now names another agent is not attributed to either.
      await db.runStep.update({ where: { id: work.id }, data: { agentId: manager.id } });
      expect((await read()).match).toMatchObject({ status: "conflict", runRecordedMicroUsd: null });
      await db.runStep.update({ where: { id: work.id }, data: { agentId: worker.id } });
      expect((await read()).match).toMatchObject({ status: "matched" });

      // The reader itself is tenant-scoped: another tenant gets nothing, even with this run's holds in hand.
      const { readRunMatch } = await import("../receipt-match");
      const { tenantTx } = await import("../../../lib/db");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const other = await seedTenant(db, "receipt-match-other");
      try {
        const holds = await db.spendHold.findMany({ where: { tenantId, runId } });
        expect(await runWithTenant(other.tenantId, () => tenantTx((tx) => readRunMatch(tx, other.tenantId, runId, holds)))).toBeNull();
      } finally {
        await dropTenants(db, [other.tenantId]);
      }
      // Another tenant never sees the run, its receipts or its match.
      expect(await readReceiptUsage(randomUUID(), runId)).toMatchObject({ status: "unknown", settled: null });
      expect(await readReceiptUsage(randomUUID(), runId)).not.toHaveProperty("match");
    } finally {
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  }, 20_000);
});
