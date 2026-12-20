import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

vi.mock("../../../lib/redis", () => ({ redis: {} }));
bindEnvToTestDb();

async function keypair() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  const sign = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    k.privateKey, new TextEncoder().encode(input))).toString("base64url");
  return { publicKey, sign };
}

describe.skipIf(!hasTestDb)("executor contract", () => {
  it("authenticates one executor per attempt, dispatches one exact effect and settles once", async () => {
    vi.stubEnv("WORK_SESSIONS", "true");
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    const { changeWorkSession, joinWorkSession, readWorkSession } = await import("../../../lib/work-session");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { tenantTx } = await import("../../../lib/db");
    const { statement, effectHash } = await import("../executor-contract");
    const x = await import("../executor-dispatch");
    const db = makeClient();
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "executor");
    const other = await seedTenant(db, "executor-other");
    const userId = randomUUID();
    const strangerId = randomUUID();
    const actor = { tenantId, userId };
    const stranger = { tenantId, userId: strangerId };
    try {
      await db.user.createMany({ data: [
        { id: userId, tenantId, email: userId + "@example.test" },
        { id: strangerId, tenantId, email: strangerId + "@example.test" },
      ] });
      await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
      const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
      const run = await db.$transaction(async tx => {
        await joinWorkSession(tx, actor, companyId, sessionId);
        return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId,
          pipelineId, trigger: "manual", status: "RUNNING" } });
      });
      const runId = run.id;
      const attempt = new Date();
      const input = { path: "notes.md", text: "hello" };
      const { id: stepId } = await db.runStep.create({ data: {
        runId, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING", startedAt: attempt, input,
      } });
      const revisionNow = async () => (await runWithTenant(tenantId, () =>
        tenantTx(tx => readWorkSession(tx, actor, runId))))!.revision;
      const binding = { ...actor, runId, stepId, attempt, sessionId, revision: await revisionNow() };

      const a = await keypair();
      const b = await keypair();
      const ca = { computerId: randomUUID(), keyId: "desk-a", connectionId: randomUUID() };
      const cb = { computerId: randomUUID(), keyId: "cli-b", connectionId: randomUUID() };
      const enrollBody = async (k: typeof a, c: typeof ca, who = actor) => {
        const body = { computerId: c.computerId, keyId: c.keyId, publicKey: k.publicKey, issuedAtMs: Date.now() };
        return { ...body, signature: await k.sign(statement.enroll(who, body)) };
      };
      const claimBody = async (k: typeof a, c: typeof ca, at = binding) => {
        const body = { ...c, issuedAtMs: Date.now() };
        return { ...body, signature: await k.sign(statement.claim(at, body)) };
      };
      const reportBody = async (k: typeof a, c: typeof ca, assignmentId: string, sequence: number, event = "running") => {
        const body = { ...c, assignmentId, sequence, event, issuedAtMs: Date.now() };
        return { ...body, signature: await k.sign(statement.report(actor, body)) };
      };
      const settleBody = async (k: typeof a, c: typeof ca, d: { effectId: string; assignmentId: string; effectHash: string },
        outcome = "succeeded") => {
        const body = { ...c, effectId: d.effectId, outcome, resultHash: "a".repeat(64), issuedAtMs: Date.now() };
        return { ...body, signature: await k.sign(statement.settle(actor, { ...body, ...d })) };
      };

      // OFF by default: nothing is enrolled, claimed or dispatched.
      expect(await x.enrollExecutor(actor, await enrollBody(a, ca))).toBeNull();
      vi.stubEnv("EXECUTOR_CONTRACT", "true");

      // Enrollment requires possession of the key and the authenticated owner.
      expect(await x.enrollExecutor(actor, { ...await enrollBody(a, ca), signature: (await enrollBody(b, ca)).signature })).toBeNull();
      expect(await x.enrollExecutor(actor, { ...await enrollBody(a, ca), issuedAtMs: Date.now() - 60_000 })).toBeNull();
      expect(await x.enrollExecutor({ tenantId: other.tenantId, userId }, await enrollBody(a, ca))).toBeNull();
      expect(await x.enrollExecutor(actor, await enrollBody(a, ca))).toEqual({ computerId: ca.computerId, keyId: ca.keyId });
      expect(await x.enrollExecutor(actor, await enrollBody(a, ca))).toBeNull();
      expect(await x.enrollExecutor(actor, await enrollBody(b, cb))).toEqual({ computerId: cb.computerId, keyId: cb.keyId });

      // Claim: exact attempt, enrolled key, same owner. Not the stranger, not a forged key.
      expect(await x.claimAssignment(stranger, { ...binding, userId: strangerId }, await claimBody(a, ca,
        { ...binding, userId: strangerId }))).toBeNull();
      expect(await x.claimAssignment(actor, binding, await claimBody(b, ca))).toBeNull();
      expect(await x.claimAssignment(actor, binding, await claimBody(a, ca, { ...binding, revision: binding.revision + 1 }))).toBeNull();
      expect(await x.claimAssignment(actor, { ...binding, revision: binding.revision + 1 },
        await claimBody(a, ca, { ...binding, revision: binding.revision + 1 }))).toBeNull();
      // Two computers race for one attempt: exactly one wins, no reassignment.
      const raced = await Promise.all([
        x.claimAssignment(actor, binding, await claimBody(a, ca)),
        x.claimAssignment(actor, binding, await claimBody(b, cb)),
      ]);
      expect(raced.filter(Boolean)).toHaveLength(1);
      await db.executionAssignment.deleteMany({ where: { tenantId } });
      const assignmentId = (await x.claimAssignment(actor, binding, await claimBody(a, ca)))!;
      expect(assignmentId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await x.claimAssignment(actor, binding, await claimBody(b, cb))).toBeNull();
      expect(await x.claimAssignment(actor, binding, await claimBody(a, ca))).toBeNull();

      // No dispatch before the executor acknowledges the assignment.
      expect(await x.dispatchEffect(actor, assignmentId)).toBeNull();
      expect(await x.reportAssignment(actor, await reportBody(b, ca, assignmentId, 1))).toBe(false);
      expect(await x.reportAssignment(actor, await reportBody(b, cb, assignmentId, 1))).toBe(false);
      expect(await x.reportAssignment(actor, await reportBody(a, ca, assignmentId, 1))).toBe(true);
      const replay = await reportBody(a, ca, assignmentId, 1);
      expect(await x.reportAssignment(actor, replay)).toBe(false);

      // Exactly one effect, hashed from the server step snapshot.
      expect(await x.dispatchEffect(stranger, assignmentId)).toBeNull();
      const effect = (await x.dispatchEffect(actor, assignmentId))!;
      expect(effect).toMatchObject({ assignmentId, computerId: ca.computerId, runId, stepId, sessionId,
        attempt: attempt.toISOString(), step: { stepIndex: 0, name: "write", input } });
      expect(effect.effectHash).toBe(effectHash({ ...binding, revision: effect.revision }, { stepIndex: 0, name: "write", input }));
      expect(await x.dispatchEffect(actor, assignmentId)).toBeNull();
      expect(await x.readSettlement(actor, effect.effectId)).toMatchObject({ status: "unknown", effectHash: effect.effectHash });
      expect(await x.readSettlement(stranger, effect.effectId)).toBeNull();

      // Settlement only by the assigned computer, key and connection over the server effect hash.
      const d = { effectId: effect.effectId, assignmentId, effectHash: effect.effectHash };
      expect(await x.settleEffect(actor, await settleBody(b, cb, d))).toBeNull();
      expect(await x.settleEffect(actor, await settleBody(b, ca, d))).toBeNull();
      expect(await x.settleEffect(actor, await settleBody(a, { ...ca, connectionId: randomUUID() }, d))).toBeNull();
      expect(await x.settleEffect(actor, await settleBody(a, ca, { ...d, effectHash: "b".repeat(64) }))).toBeNull();
      const signedFailed = await settleBody(a, ca, d, "failed");
      expect(await x.settleEffect(actor, { ...signedFailed, outcome: "succeeded" })).toBeNull();
      const settled = await x.settleEffect(actor, await settleBody(a, ca, d));
      expect(settled).toMatchObject({ status: "settled", outcome: "succeeded", resultHash: "a".repeat(64),
        effectHash: effect.effectHash, assignmentId, computerId: ca.computerId, runId, stepId });
      expect(await x.settleEffect(actor, await settleBody(a, ca, d, "failed"))).toBeNull();
      expect(await x.readSettlement(actor, effect.effectId)).toEqual(settled);
      expect((await db.executionAssignment.findFirst({ where: { id: assignmentId } }))!.ended).toBe(true);
      expect(await x.reportAssignment(actor, await reportBody(a, ca, assignmentId, 2))).toBe(false);

      // Revocation ends the live assignment; the unsettled effect stays unknown and is never redispatched.
      const retry = new Date(attempt.getTime() + 1);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: retry } });
      const next = { ...binding, attempt: retry, revision: await revisionNow() };
      const second = (await x.claimAssignment(actor, next, await claimBody(a, ca, next)))!;
      expect(await x.reportAssignment(actor, await reportBody(a, ca, second, 1))).toBe(true);
      const effect2 = (await x.dispatchEffect(actor, second))!;
      expect(effect2.effectHash).not.toBe(effect.effectHash);
      expect(await x.revokeExecutor(stranger, ca.computerId)).toBe(false);
      expect(await x.revokeExecutor(actor, ca.computerId)).toBe(true);
      expect(await x.revokeExecutor(actor, ca.computerId)).toBe(false);
      expect((await db.executionAssignment.findFirst({ where: { id: second } }))!.ended).toBe(true);
      expect(await x.settleEffect(actor, await settleBody(a, ca,
        { effectId: effect2.effectId, assignmentId: second, effectHash: effect2.effectHash }))).toBeNull();
      expect(await x.readSettlement(actor, effect2.effectId)).toMatchObject({ status: "unknown" });
      expect(await x.dispatchEffect(actor, second)).toBeNull();
      const last = new Date(retry.getTime() + 1);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: last } });
      const after = { ...binding, attempt: last, revision: await revisionNow() };
      expect(await x.claimAssignment(actor, after, await claimBody(a, ca, after))).toBeNull();
      expect(await x.enrollExecutor(actor, await enrollBody(a, ca))).toBeNull();

      // A closed session invalidates claims even for a live key.
      await db.$transaction(tx => changeWorkSession(tx, actor, companyId, sessionId));
      expect(await x.claimAssignment(actor, after, await claimBody(b, cb, after))).toBeNull();
      expect(await x.readSettlement(actor, randomUUID())).toBeNull();
      expect(await x.dispatchEffect(actor, "not-a-uuid")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId, other.tenantId]);
      await db.$disconnect();
    }
  });
});
