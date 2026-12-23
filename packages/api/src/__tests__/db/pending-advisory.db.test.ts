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
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();

const TIERS = vi.hoisted(() => ({ paid: true }));
vi.mock("../../modules/agent/tool-policy-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/tool-policy-config")>();
  // the real table has paid:false on every plan (a founder decision): open here, one check uses the real one
  const tiers = new Proxy(actual.TOOL_TIERS_BY_PLAN as object, {
    get: (t, k) => (TIERS.paid && k === "INDIVIDUAL" ? { ...((t as Record<string, object>)[k]), paid: true } : (t as Record<string, unknown>)[k as string]),
  });
  return { ...actual, TOOL_TIERS_BY_PLAN: tiers };
});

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
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "s", agentRole: "research", order: 0 }] } });
      const { encryptForTenant } = await import("../../lib/encryption");
      await db.integration.create({ data: { companyId: seed.companyId, provider: "OPENAI", status: "ACTIVE", credentials: encryptForTenant(JSON.stringify({ apiKey: "synthetic-only" }), seed.tenantId) } });
      const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "Agent", role: "research", systemPrompt: "test" } });
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      await db.run.update({ where: { id: runId }, data: { budgetUsd: "2.00" } });
      const step = await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "s", reasoning: "test", status: "COMPLETED", costUsd: "0.50" } });
      const card = await db.approval.create({ data: {
        runId, tenantId: seed.tenantId, type: "SPEND", status: "PENDING", description: "Approval required for tool: paid",
        amountUsd: "1.00", nonce: "N".repeat(32), actionHash: "v1:" + "a".repeat(64), expiresAt: new Date(Date.now() + 10 * 60_000),
        metadata: { toolName: "generate_image", moneyTouching: true, riskLevel: "medium", paidAgentStep: step.id } as never,
      } });
      const input = { companyId: seed.companyId, prompt: "a cat" };
      await db.approval.update({ where: { id: card.id }, data: { metadata: { toolName: "generate_image", input, moneyTouching: true, riskLevel: "medium", paidAgentStep: step.id } } });
      /** The audited setter's two writes (agent-budget-router.ts). */
      const setLimit = async (usd: number | null) => {
        await db.agent.update({ where: { id: agent.id }, data: { monthlyBudgetUsd: usd } });
        await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "agent.budget.update", resource: "agent", resourceId: agent.id, details: { monthlyBudgetUsd: usd } } });
      };
      const read = (actor = userId, id: unknown = card.id) =>
        runWithTenant(seed.tenantId, () => readPendingAdvice({ tenantId: seed.tenantId, userId: actor }, id));

      // Flag OFF by default: nothing is read.
      delete process.env.PENDING_ADVISORY_READ;
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      process.env.PENDING_ADVISORY_READ = "true";
      process.env.EXACT_ACTION_APPROVAL = "true";
      for (const flag of ["PROVIDER_SPEND_CAP", "RUN_BUDGET_SOURCE", "RUN_TASK_EFFECTS"]) delete process.env[flag];

      // Within budget: limit 2.00, seed 0.50 (completed step), estimate 1.00.
      const within = await read();
      expect(within).toMatchObject({
        authority: "none", approvalId: card.id, restriction: "require-approval", agent: "limit_unset",
        budget: { state: "within", limitMicros: "2000000", remainingMicros: "1500000", estimateMicros: "1000000" },
        refusedBy: [], unchecked: ["agent_tool_list", "run_stops"], agentMonth: { state: "no_limit", limitMicros: null, usedMicros: "500000" },
      });
      expect(within.advisory.flags).toEqual(["SPEND", "UNKNOWN_TRANSFER", "APPROVAL_REQUIRED"]);

      // Recorded paid spend on the run counts on top of the seed: now over budget, restriction narrows to deny.
      await db.activityLog.create({ data: {
        tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId,
        details: { estimatedMicros: 600_000 } as never,
      } });
      const over = await read();
      expect(over).toMatchObject({ restriction: "deny", refusedBy: ["run_budget"], budget: { state: "over", remainingMicros: "900000" }, agentMonth: { usedMicros: "1100000" } });
      expect(over.advisory.flags).toContain("POLICY_DENIED");
      await db.activityLog.deleteMany({ where: { tenantId: seed.tenantId, resourceId: runId } });

      // Another tenant's spend row on the same run id is not counted.
      await db.activityLog.create({ data: {
        tenantId: other.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId,
        details: { estimatedMicros: 999_000_000 } as never,
      } });
      expect((await read()).budget.state).toBe("within");

      // Paid calls off for the agent (stored 0): deny. A positive limit is reported, not relaxed.
      await setLimit(0);
      expect(await read()).toMatchObject({ agent: "paid_off", restriction: "deny", refusedBy: ["agent_paid_off", "agent_month"] });
      await setLimit(25);
      expect(await read()).toMatchObject({ agent: "limit_set", restriction: "require-approval", refusedBy: [], agentMonth: { state: "within", limitMicros: "25000000", usedMicros: "500000" } });

      // The agent's month: used 0.50 + 1.00 is more than 1.49 and exactly 1.50. Another run of the same agent counts too.
      await setLimit(1.49);
      expect(await read()).toMatchObject({ restriction: "deny", refusedBy: ["agent_month"], agentMonth: { state: "over", limitMicros: "1490000" } });
      await setLimit(1.5);
      expect((await read()).refusedBy).toEqual([]);
      const elsewhere = await seedRun(db, seed, "COMPLETED");
      const paidBefore = await db.runStep.create({ data: { runId: elsewhere, agentId: agent.id, stepIndex: 0, name: "s", reasoning: "test", status: "COMPLETED", costUsd: "0.25", completedAt: new Date() } });
      expect(await read()).toMatchObject({ refusedBy: ["agent_month"], agentMonth: { state: "over", usedMicros: "750000" } });
      await db.runStep.delete({ where: { id: paidBefore.id } });
      // A limit that did not come from its audited setter proves nothing: refused, never guessed.
      await db.agent.update({ where: { id: agent.id }, data: { monthlyBudgetUsd: "900.00" } });
      expect(await read()).toMatchObject({ refusedBy: ["agent_month"], agentMonth: { state: "unknown", limitMicros: null, usedMicros: "500000" } });
      await setLimit(null);

      // The step's share: a parallel step that still has to run halves what is left (1.50 to 0.75); a finished one does not.
      const steps = [{ name: "s", agentRole: "research", order: 0 }, { name: "t", agentRole: "research", order: 0 }];
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps } });
      expect(await read()).toMatchObject({ restriction: "deny", refusedBy: ["step_allowance"], budget: { state: "within" } });
      const twin = await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 1, name: "t", reasoning: "test", status: "COMPLETED", costUsd: "0" } });
      expect((await read()).refusedBy).toEqual([]);
      await db.runStep.delete({ where: { id: twin.id } });
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ ...steps[0] }, { ...steps[1], order: 1 }] } });
      expect((await read()).refusedBy).toEqual([]);

      // Plan, provider key and the per-minute limits, by the executor's own functions.
      TIERS.paid = false;
      expect((await read()).refusedBy).toEqual(["plan"]);
      TIERS.paid = true;
      await db.integration.updateMany({ where: { companyId: seed.companyId }, data: { status: "EXPIRED" } });
      expect((await read()).refusedBy).toEqual(["provider_key"]);
      await db.integration.updateMany({ where: { companyId: seed.companyId }, data: { status: "ACTIVE" } });
      const minute = (tenantId: string) => db.activityLog.createMany({ data: Array.from({ length: 5 }, () => ({
        tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: elsewhere, details: { toolName: "generate_image", estimatedMicros: 1 },
      })) });
      await minute(other.tenantId);
      expect((await read()).refusedBy).toEqual([]);
      await minute(seed.tenantId);
      expect((await read()).refusedBy).toEqual(["rate_limit"]);
      await db.activityLog.deleteMany({ where: { resourceId: elsewhere } });

      // Task effect: the same action was already requested in this run; another run's or tenant's does not count.
      const { runEffectKey } = await import("../../lib/task-effects");
      const effectKey = runEffectKey("generate_image", input);
      await db.taskEffect.create({ data: { tenantId: seed.tenantId, runId: elsewhere, effectKey } });
      process.env.RUN_TASK_EFFECTS = "true";
      expect((await read()).refusedBy).toEqual([]);
      await db.taskEffect.create({ data: { tenantId: seed.tenantId, runId, effectKey } });
      expect((await read()).refusedBy).toEqual(["task_effect"]);
      delete process.env.RUN_TASK_EFFECTS;
      expect((await read()).refusedBy).toEqual([]);

      // The switches that close every paid call, and the monthly limits when they are read (a project limit below the price).
      process.env.PROVIDER_SPEND_CAP = "true";
      expect((await read()).refusedBy).toEqual(["paid_calls_off"]);
      delete process.env.PROVIDER_SPEND_CAP;
      process.env.EXACT_ACTION_APPROVAL = "false";
      expect((await read()).refusedBy).toEqual(["paid_calls_off"]);
      process.env.EXACT_ACTION_APPROVAL = "true";
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { config: { monthlyBudgetUsd: 1 } } });
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "pipeline.budget.update", resource: "pipeline", resourceId: seed.pipelineId, details: { monthlyBudgetUsd: 1 } } });
      expect((await read()).refusedBy).toEqual([]);
      process.env.RUN_BUDGET_SOURCE = "true";
      expect((await read()).refusedBy).toEqual(["monthly_limit"]);
      delete process.env.RUN_BUDGET_SOURCE;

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
      await db.approval.update({ where: { id: card.id }, data: { metadata: { toolName: "generate_image", paidAgentStep: foreignStep.id } as never } });
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      // No trusted agent source at all (a legacy paid card): no advice.
      await db.approval.update({ where: { id: card.id }, data: { metadata: { toolName: "generate_image" } as never } });
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      await db.approval.update({ where: { id: card.id }, data: { metadata: { toolName: "generate_image", paidAgentStep: step.id } as never } });
      expect((await read()).approvalId).toBe(card.id);

      // Not waiting any more, decided, consumed, expired or unstamped: no advice.
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL" } });
      for (const data of [
        { status: "APPROVED" as const }, { consumedAt: new Date() }, { expiresAt: new Date(Date.now() - 1000) }, { nonce: null },
      ]) {
        const { metadata, ...saved } = await db.approval.findUniqueOrThrow({
          where: { id: card.id }, select: { status: true, consumedAt: true, expiresAt: true, nonce: true, decidedAt: true, metadata: true },
        });
        await db.approval.update({ where: { id: card.id }, data });
        await expect(read()).rejects.toMatchObject({ statusCode: 404 });
        // Test files share one database and run in parallel: while the card is expired, another file's expiry sweep may
        // close it and cancel its run. Put back all it writes, the card first (its row lock waits for that transaction).
        await db.approval.update({ where: { id: card.id }, data: { ...saved, metadata: metadata as never } });
        await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL", completedAt: null } });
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
