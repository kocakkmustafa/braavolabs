import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, forgetSpend, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
bindEnvToTestDb();

// EK1-04: a closed, covered work session gets one total, matched per call
// against the #731 ledger; retries, late settlements and repeats count once.
describe.skipIf(!hasTestDb)("work-session totals", () => {
  it("stays unknown until closed and covered, then matches each call once", async () => {
    vi.stubEnv("WORK_SESSIONS", "true");
    const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
    const { readWorkSessionUsage } = await import("../work-session-usage");
    const db = makeClient();
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "ek104");
    const other = await seedTenant(db, "ek104-other");
    const userId = randomUUID();
    const actor = { tenantId, userId };
    try {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.test" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
      const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
      const create = () => db.$transaction(async tx => {
        await joinWorkSession(tx, actor, companyId, sessionId);
        return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId,
          pipelineId, trigger: "manual", status: "PENDING" } });
      }).then(run => db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } }));
      const runA = await create();
      const runB = await create();
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const claimAt = new Date();
      const step = (runId: string) => db.runStep.create({ data: {
        runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt,
      } });
      const stepA = await step(runA.id);
      const stepB = await step(runB.id);
      const open = (runId: string, stepId: string) => db.spendHold.create({ data: {
        tenantId, callId: randomUUID(), binding: randomUUID(), companyId, projectId: pipelineId, runId,
        stepId, agentId: agent.id, model: "synthetic", claimAt, maximum: 1000n,
        payer: "tenant", keySource: "tenant", state: "open",
      } });
      const close = (callId: string, actual: bigint | null) => db.spendHold.updateMany({
        where: { tenantId, callId, state: "open" },
        data: { state: actual === null ? "cancelled" : "settled", actual, closedAt: new Date() },
      });
      const ledger = (runId: string, action: string, details: object, tenant = tenantId) =>
        db.activityLog.create({ data: { tenantId: tenant, actor: "system", resource: "run", resourceId: runId, action, details } });
      const settle = async (runId: string, stepId: string, callId: string, actual: bigint, tokens?: [number, number]) => {
        await close(callId, actual);
        await ledger(runId, "model.spend", { callId, runStepId: stepId, actualMicros: actual.toString() });
        if (tokens) await ledger(runId, "model.receipt.tokens", { callId, runStepId: stepId, inputTokens: tokens[0], outputTokens: tokens[1] });
      };
      const totals = async () => (await readWorkSessionUsage(actor, runA.id))?.totals;

      // Run A: turn 0 answered; the retried turn 1 answered too (two real calls).
      const a0 = await open(runA.id, stepA.id);
      await settle(runA.id, stepA.id, a0.callId, 400n, [40, 4]);
      const a1 = await open(runA.id, stepA.id);
      // Run B: a cut attempt proven no-charge, then a late result.
      const b0 = await open(runB.id, stepB.id);
      await close(b0.callId, null);
      const b1 = await open(runB.id, stepB.id);

      expect(await totals()).toMatchObject({ status: "unknown", reason: "open", totalMicroUsd: null });
      await db.$transaction(tx => changeWorkSession(tx, actor, companyId, sessionId));
      // Closed, but runs still live and holds open.
      expect(await totals()).toMatchObject({ status: "unknown", reason: "not-covered" });
      await settle(runA.id, stepA.id, a1.callId, 600n, [60, 6]);
      for (const [run, s] of [[runA.id, stepA.id], [runB.id, stepB.id]]) {
        await db.runStep.update({ where: { id: s }, data: { status: "COMPLETED" } });
        await db.run.update({ where: { id: run }, data: { status: "COMPLETED" } });
      }
      // The late result is still open: never counted, never zero.
      expect(await totals()).toMatchObject({ status: "unknown", reason: "not-covered" });
      await settle(runB.id, stepB.id, b1.callId, 250n, [25, 2]);
      // Recorded cost below the receipts (a recording gap): no total, never a sum.
      expect(await totals()).toMatchObject({ status: "unknown", reason: "not-covered", totalMicroUsd: null });
      await db.run.update({ where: { id: runA.id }, data: { costUsd: "0.001" } });
      await db.run.update({ where: { id: runB.id }, data: { costUsd: "0.00025" } });
      // Equal run totals alone are not enough: the steps recorded nothing, so nothing says this cost is theirs.
      expect(await totals()).toMatchObject({ status: "unknown", reason: "not-covered", totalMicroUsd: null });
      await db.runStep.update({ where: { id: stepA.id }, data: { costUsd: "0.001" } });
      await db.runStep.update({ where: { id: stepB.id }, data: { costUsd: "0.00025" } });
      const matched = { version: "work-session-totals.v1", status: "matched", final: true, totalMicroUsd: "1250", calls: 3,
        tokens: { inputTokens: 125, outputTokens: 12 } };
      expect(await totals()).toEqual(matched);
      // The anchor does not matter: every member reads the same total.
      expect((await readWorkSessionUsage(actor, runB.id))?.totals).toEqual(matched);
      // v1 fields unchanged for older clients.
      expect(await readWorkSessionUsage(actor, runA.id)).toMatchObject({ complete: false, totalMicroUsd: null, status: "unknown" });
      // Recorded run cost above the receipts is outside them: no total.
      await db.run.update({ where: { id: runA.id }, data: { costUsd: "0.002" } });
      expect(await totals()).toMatchObject({ status: "unknown", reason: "not-covered" });
      await db.run.update({ where: { id: runA.id }, data: { costUsd: "0.001" } });
      // A failed step can be rerun: still matched, but not final.
      await db.runStep.update({ where: { id: stepB.id }, data: { status: "FAILED" } });
      expect(await totals()).toEqual({ ...matched, final: false });
      await db.runStep.update({ where: { id: stepB.id }, data: { status: "COMPLETED" } });
      // Another tenant's ledger rows on the same run id never enter the total.
      await ledger(runA.id, "model.spend", { callId: a0.callId, runStepId: stepA.id, actualMicros: "999" }, other.tenantId);
      await ledger(runA.id, "model.hold.settled-worst-case", { callId: a0.callId, runStepId: stepA.id }, other.tenantId);
      expect(await totals()).toEqual(matched);
      // Only the system writes the ledger.
      await db.activityLog.create({ data: { tenantId, actor: userId, resource: "run", resourceId: runA.id, action: "model.spend",
        details: { callId: a0.callId, runStepId: stepA.id, actualMicros: "1" } } });
      expect(await totals()).toEqual(matched);
      // A repeated token row drops the tokens, never doubles them.
      const repeat = await ledger(runB.id, "model.receipt.tokens", { callId: b1.callId, runStepId: stepB.id, inputTokens: 25, outputTokens: 2 });
      expect(await totals()).toEqual({ ...matched, tokens: null });
      await forgetSpend(db, "activity_log", "id", repeat.id);
      // A hold closed by the worst-case sweep is an estimate, not a receipt.
      const swept = await ledger(runB.id, "model.hold.settled-worst-case", { callId: b1.callId, runStepId: stepB.id });
      expect(await totals()).toMatchObject({ status: "unknown", reason: "estimated", totalMicroUsd: null });
      await forgetSpend(db, "activity_log", "id", swept.id);
      expect(await totals()).toEqual(matched);
      // A second posting for a counted call is a mismatch (the ledger writes one per settlement).
      await ledger(runB.id, "model.spend", { callId: b1.callId, runStepId: stepB.id, actualMicros: "250" });
      expect(await totals()).toMatchObject({ status: "mismatch", totalMicroUsd: null });

      // Outsiders read nothing.
      expect(await readWorkSessionUsage({ tenantId, userId: randomUUID() }, runA.id)).toBeNull();
      expect(await readWorkSessionUsage({ tenantId: other.tenantId, userId }, runA.id)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId, other.tenantId]);
      await db.$disconnect();
    }
  }, 30_000);
});
