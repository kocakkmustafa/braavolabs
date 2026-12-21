/**
 * BRA-503 ONY-07 on a real database (and under the restricted runtime role when
 * TEST_RUNTIME_DATABASE_URL is set): the #587 advisory snapshot for a pending
 * paid card is read from server state only. Agent from the card's persisted
 * step, paid-agent condition from the agent's stored budget, remaining budget
 * from the waiting run and its spend record, policy revision from the ONY-06
 * epoch. Any gate that refuses turns the restriction into deny; a stale,
 * foreign or incomplete card gives no advice. Nothing returned is authority.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("ONY-07 pending advisory binding", () => {
  it("binds agent, restriction, budget and epoch, and refuses stale or foreign cards", async () => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { readPendingAdvice } = await import("../../modules/approval/pending-advisory");
    const db = makeClient();
    const seed = await seedTenant(db, "ony07");
    const other = await seedTenant(db, "ony07o");
    const env = { ...process.env };
    try {
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId: seed.tenantId, role: "ADMIN", email: userId + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId } });
      const outsider = randomUUID();
      await db.user.create({ data: { id: outsider, tenantId: seed.tenantId, role: "ADMIN", email: outsider + "@example.invalid" } });
      const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "Agent", role: "research", systemPrompt: "test" } });
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      await db.run.update({ where: { id: runId }, data: { budgetUsd: "2.00" } });
      const step = await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "s", reasoning: "test", status: "COMPLETED", costUsd: "0.50" } });
      const card = await db.approval.create({ data: {
        runId, tenantId: seed.tenantId, type: "SPEND", status: "PENDING", description: "Approval required for tool: paid",
        amountUsd: "1.00", nonce: "N".repeat(32), actionHash: "v1:" + "a".repeat(64), expiresAt: new Date(Date.now() + 10 * 60_000),
        metadata: { toolName: "paid_tool", moneyTouching: true, riskLevel: "medium", paidAgentStep: step.id } as never,
      } });
      const read = (actor = userId, id: unknown = card.id) =>
        runWithTenant(seed.tenantId, () => readPendingAdvice({ tenantId: seed.tenantId, userId: actor }, id));

      // Flag OFF by default: nothing is read.
      delete process.env.PENDING_ADVISORY_READ;
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      process.env.PENDING_ADVISORY_READ = "true";

      // Within budget: limit 2.00, seed 0.50 (completed step), estimate 1.00.
      const within = await read();
      expect(within).toMatchObject({
        authority: "none", approvalId: card.id, restriction: "require-approval", agent: "limit_unset",
        budget: { state: "within", limitMicros: "2000000", remainingMicros: "1500000", estimateMicros: "1000000" },
      });
      expect(within.advisory.flags).toEqual(["SPEND", "UNKNOWN_TRANSFER", "APPROVAL_REQUIRED"]);

      // Recorded paid spend on the run counts on top of the seed: now over budget, restriction narrows to deny.
      await db.activityLog.create({ data: {
        tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId,
        details: { estimatedMicros: 600_000 } as never,
      } });
      const over = await read();
      expect(over).toMatchObject({ restriction: "deny", budget: { state: "over", remainingMicros: "900000" } });
      expect(over.advisory.flags).toContain("POLICY_DENIED");
      await db.activityLog.deleteMany({ where: { tenantId: seed.tenantId, resourceId: runId } });

      // Another tenant's spend row on the same run id is not counted.
      await db.activityLog.create({ data: {
        tenantId: other.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId,
        details: { estimatedMicros: 999_000_000 } as never,
      } });
      expect((await read()).budget.state).toBe("within");

      // Paid calls off for the agent (stored 0): deny. A positive limit is reported, not relaxed.
      await db.agent.update({ where: { id: agent.id }, data: { monthlyBudgetUsd: "0" } });
      expect(await read()).toMatchObject({ agent: "paid_off", restriction: "deny" });
      await db.agent.update({ where: { id: agent.id }, data: { monthlyBudgetUsd: "25.00" } });
      expect(await read()).toMatchObject({ agent: "limit_set", restriction: "require-approval" });

      // No run budget: unknown, deny (an undefined budget is never unlimited).
      await db.run.update({ where: { id: runId }, data: { budgetUsd: null } });
      expect(await read()).toMatchObject({ restriction: "deny", budget: { state: "unknown" } });
      await db.run.update({ where: { id: runId }, data: { budgetUsd: "2.00" } });

      // A membership change moves the epoch: a client pinning the revision sees it move.
      const { tenantTx } = await import("../../lib/db");
      const { pendingBindingIn } = await import("../../modules/approval/pending-advisory");
      const revision = async () => (await runWithTenant(seed.tenantId, () =>
        tenantTx(tx => pendingBindingIn(tx, { tenantId: seed.tenantId, userId }, card.id))))!.snapshot.policyRevision;
      const before = await revision();
      expect(before).toBeGreaterThan(0);
      const extra = randomUUID();
      await db.user.create({ data: { id: extra, tenantId: seed.tenantId, role: "MEMBER", email: extra + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: extra } });
      expect(await revision()).toBeGreaterThan(before);

      // Not a member of the run's company, another tenant, or a bad id: no advice.
      await expect(read(outsider)).rejects.toMatchObject({ statusCode: 404 });
      await expect(runWithTenant(other.tenantId, () =>
        readPendingAdvice({ tenantId: other.tenantId, userId }, card.id))).rejects.toMatchObject({ statusCode: 404 });
      await expect(read(userId, "x y")).rejects.toMatchObject({ statusCode: 404 });

      // The step must belong to the run and name an agent of the run's company.
      const foreignRun = await seedRun(db, seed, "COMPLETED");
      const foreignStep = await db.runStep.create({ data: { runId: foreignRun, agentId: agent.id, stepIndex: 0, name: "s", reasoning: "test" } });
      await db.approval.update({ where: { id: card.id }, data: { metadata: { toolName: "paid_tool", paidAgentStep: foreignStep.id } as never } });
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      // No trusted agent source at all (a legacy paid card): no advice.
      await db.approval.update({ where: { id: card.id }, data: { metadata: { toolName: "paid_tool" } as never } });
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      await db.approval.update({ where: { id: card.id }, data: { metadata: { toolName: "paid_tool", paidAgentStep: step.id } as never } });
      expect((await read()).approvalId).toBe(card.id);

      // Not waiting any more, decided, consumed, expired or unstamped: no advice.
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL" } });
      for (const data of [
        { status: "APPROVED" as const }, { consumedAt: new Date() }, { expiresAt: new Date(Date.now() - 1000) }, { nonce: null },
      ]) {
        const saved = await db.approval.findUniqueOrThrow({ where: { id: card.id }, select: { status: true, consumedAt: true, expiresAt: true, nonce: true } });
        await db.approval.update({ where: { id: card.id }, data });
        await expect(read()).rejects.toMatchObject({ statusCode: 404 });
        await db.approval.update({ where: { id: card.id }, data: saved });
      }
      expect((await read()).approvalId).toBe(card.id);
      // The read wrote nothing to the card.
      const after = await db.approval.findUniqueOrThrow({ where: { id: card.id } });
      expect(after).toMatchObject({ status: "PENDING", consumedAt: null, decidedBy: null, decidedAt: null });
    } finally {
      process.env = env;
      await db.activityLog.deleteMany({ where: { tenantId: { in: [seed.tenantId, other.tenantId] } } });
      await dropTenants(db, [seed.tenantId, other.tenantId]);
      await db.$disconnect();
    }
  }, 60_000);
});
