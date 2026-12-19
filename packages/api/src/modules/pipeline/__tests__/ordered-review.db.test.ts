import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { recordOrderedReview, reviewHash } from "../ordered-review";

it.skipIf(!hasTestDb)("serializes named decisions and invalidates stale authority without granting execution", async () => {
  const db = makeClient();
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "ordered");
  try {
    const owner = randomUUID(), first = randomUUID(), second = randomUUID(), other = randomUUID();
    for (const userId of [owner, first, second, other]) {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid",
        emailVerifiedAt: new Date(), role: "ADMIN" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId } });
    }
    const act = (userId: string, raw: unknown, tenant = tenantId) =>
      db.$transaction(tx => recordOrderedReview(tx, { tenantId: tenant, userId }, raw));
    async function setup(reviewers = [first, second], starter = owner) {
      const steps = [{ name: "check", agentRole: "writer", config: { orderedApprovers: reviewers } }];
      await db.pipeline.updateMany({ where: { id: pipelineId, company: { tenantId } }, data: { steps } });
      const run = await db.run.create({ data: { tenantId, pipelineId, workspaceId: companyId,
        ownerUserId: owner, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
        deadline: new Date(Date.now() + 60000), resumeCursor: 0 } });
      await db.activityLog.create({ data: { tenantId, actor: starter, action: "run.start",
        resource: "run", resourceId: run.id } });
      return { runId: run.id, planVersion: 1, companyId, stepIndex: 0, actionHash: reviewHash(steps),
        kind: "select", reviewers };
    }
    await expect(act(owner, await setup([owner]))).rejects.toThrow();
    await expect(act(owner, await setup([first, first]))).rejects.toThrow();
    await expect(act(owner, await setup([first], first))).rejects.toThrow();
    const select = await setup();
    const { reviewers, ...scope } = select;
    await expect(act(other, select)).rejects.toThrow();
    await expect(act(owner, { ...select, reviewers: [other] })).rejects.toThrow();
    const vote = { ...scope, kind: "decide", decision: "APPROVED", position: 0,
      challenge: (await act(owner, select)).challenge };
    for (const actor of [other, second, owner]) await expect(act(actor, vote)).rejects.toThrow();
    await expect(act(first, vote, randomUUID())).rejects.toThrow();
    for (const delta of [{ stepIndex: 1 }, { position: 1 }, { planVersion: 2 }, { companyId: other },
      { actionHash: "0".repeat(64) }, { challenge: randomUUID() }]) {
      await expect(act(first, { ...vote, ...delta })).rejects.toThrow();
    }
    const race = await Promise.allSettled([act(first, vote), act(first, vote)]);
    const successes = race.filter(r => r.status === "fulfilled");
    expect(successes).toHaveLength(1);
    const next = { ...vote, position: 1, challenge: successes[0].value.challenge };
    await expect(act(first, vote)).rejects.toThrow();
    await db.user.updateMany({ where: { tenantId, id: first }, data: { role: "MEMBER" } });
    await expect(act(second, next)).rejects.toThrow();
    await db.user.updateMany({ where: { tenantId, id: first }, data: { role: "ADMIN" } });
    expect(await act(second, next)).toEqual({ closed: true });
    await expect(act(second, next)).rejects.toThrow();
    const row = await db.orderedStepReview.findFirstOrThrow({ where: { tenantId, runId: scope.runId } });
    expect(row.decisions).toMatchObject([{ userId: first, decision: "APPROVED" }, { userId: second, decision: "APPROVED" }]);
    expect(await db.approval.count({ where: { tenantId } })).toBe(0);

    for (const scenario of ["reject", "cancel", "expire", "remove", "edit"]) {
      const request = await setup();
      const reject = { ...vote, runId: request.runId, challenge: (await act(owner, request)).challenge, decision: "REJECTED" };
      const where = { id: request.runId, tenantId };
      if (scenario === "reject") {
        expect(await act(first, reject)).toEqual({ closed: true });
        expect((await db.orderedStepReview.findFirstOrThrow({ where: { tenantId, runId: request.runId } })).decisions)
          .toMatchObject([{ userId: first, decision: "REJECTED" }]);
      }
      if (scenario === "cancel") await db.run.updateMany({ where, data: { status: "CANCELLED", state: "CANCELLED" } });
      if (scenario === "expire") await db.run.updateMany({ where, data: { deadline: new Date(0) } });
      if (scenario === "remove") {
        const member = { tenantId, companyId, userId: first };
        await db.companyMember.deleteMany({ where: member });
        await expect(act(first, reject)).rejects.toThrow();
        await db.companyMember.create({ data: member });
      }
      if (scenario === "edit") await db.pipeline.updateMany({ where: { id: pipelineId, company: { tenantId } }, data: { steps: [] } });
      await expect(act(first, reject)).rejects.toThrow();
    }
  } finally {
    await dropTenants(db, [tenantId]);
    await db.$disconnect();
  }
});
