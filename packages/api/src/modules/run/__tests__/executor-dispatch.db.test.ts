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
    const { statement, effectHash, computerIdFor, abandonedResultHash } = await import("../executor-contract");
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
        { id: userId, tenantId, email: userId + "@example.test", role: "OWNER", emailVerifiedAt: new Date() },
        { id: strangerId, tenantId, email: strangerId + "@example.test", role: "MEMBER", emailVerifiedAt: new Date() },
      ] });
      await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
      const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
      const run = await db.$transaction(async tx => {
        await joinWorkSession(tx, actor, companyId, sessionId);
        return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId,
          pipelineId, trigger: "manual", status: "PENDING" } });
      });
      const runId = run.id;
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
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
      // The computer id is derived from tenant, user and key, never chosen.
      const ca = { computerId: computerIdFor(actor, a.publicKey), keyId: "desk-a", connectionId: randomUUID() };
      const cb = { computerId: computerIdFor(actor, b.publicKey), keyId: "cli-b", connectionId: randomUUID() };
      expect(ca.computerId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const enrollBody = async (k: typeof a, c: typeof ca, who = actor, issuedAtMs = Date.now()) => {
        const body = { computerId: c.computerId, keyId: c.keyId, publicKey: k.publicKey, issuedAtMs };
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
      // Validly signed but stale, a foreign-tenant actor, an ineligible member, an uppercase id.
      expect(await x.enrollExecutor(actor, await enrollBody(a, ca, actor, Date.now() - 60_000))).toBeNull();
      const foreign = { tenantId: other.tenantId, userId };
      expect(await x.enrollExecutor(foreign, await enrollBody(a, { ...ca, computerId: computerIdFor(foreign, a.publicKey) },
        foreign))).toBeNull();
      expect(await x.enrollExecutor(stranger, await enrollBody(a, { ...ca, computerId: computerIdFor(stranger, a.publicKey) },
        stranger))).toBeNull();
      // A chosen (non-derived) id is refused before anything is looked up, so a
      // failed enrollment says nothing about ids enrolled in other tenants.
      expect(await x.enrollExecutor(actor, await enrollBody(a, { ...ca, computerId: randomUUID() }))).toBeNull();
      // EK1-06: the app is part of what is signed: a name added, changed or taken away afterwards is refused.
      const named = async (app: string) => {
        const body = { computerId: cb.computerId, keyId: cb.keyId, publicKey: b.publicKey, issuedAtMs: Date.now(), app };
        return { ...body, signature: await b.sign(statement.enroll(actor, body)) };
      };
      expect(await x.enrollExecutor(actor, { ...await enrollBody(b, cb), app: "desktop" })).toBeNull();
      expect(await x.enrollExecutor(actor, { ...await named("cli"), app: "desktop" })).toBeNull();
      expect(await x.enrollExecutor(actor, { ...await named("cli"), app: undefined })).toBeNull();
      expect(await x.enrollExecutor(actor, await named("web"))).toBeNull();
      const upper = { ...ca, computerId: ca.computerId.toUpperCase() };
      expect(await x.enrollExecutor(actor, await enrollBody(a, upper))).toBeNull();
      expect(await x.enrollExecutor(actor, await enrollBody(a, ca))).toEqual({ computerId: ca.computerId, keyId: ca.keyId });
      expect(await x.enrollExecutor(actor, await enrollBody(a, ca))).toBeNull();
      expect(await x.enrollExecutor(actor, await named("cli"))).toEqual({ computerId: cb.computerId, keyId: cb.keyId });
      expect(await db.executorCredential.findMany({ where: { tenantId, revokedAt: null }, select: { keyId: true, app: true }, orderBy: { keyId: "asc" } }))
        .toEqual([{ keyId: "cli-b", app: "cli" }, { keyId: "desk-a", app: null }]);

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
      // BIL-02: a supervised effect in the old form (no version, no picture) is
      // never dispatched. The step's triggers are off so that only its input changes.
      const setInput = (value: object) => db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.runStep.update({ where: { id: stepId }, data: { input: value } });
      });
      await setInput({ kind: "computer.effect", approvalId: "p16_1", actionHash: "v1:" + "a".repeat(64), app: "com.apple.Notes",
        op: "click", x: 1, y: 2, value: "1" });
      expect(await x.dispatchEffect(actor, assignmentId)).toBeNull();
      await setInput(input);
      const effect = (await x.dispatchEffect(actor, assignmentId))!;
      expect(effect).toMatchObject({ assignmentId, computerId: ca.computerId, runId, stepId, sessionId,
        attempt: attempt.toISOString(), step: { stepIndex: 0, name: "write", input } });
      expect(effect.effectHash).toBe(effectHash({ ...binding, revision: effect.revision }, { stepIndex: 0, name: "write", input }));
      expect(await x.dispatchEffect(actor, assignmentId)).toBeNull();
      // A lost dispatch reply is recoverable by assignment, never by dispatching again.
      expect(await x.readDispatch(actor, assignmentId)).toMatchObject({ status: "unknown", effectId: effect.effectId });
      expect(await x.readDispatch(stranger, assignmentId)).toBeNull();
      expect(await x.readSettlement(actor, effect.effectId)).toMatchObject({ status: "unknown", effectHash: effect.effectHash });
      expect(await x.readSettlement(stranger, effect.effectId)).toBeNull();
      // The assigned computer reads its work with the exact server snapshot; nobody else does.
      expect(await x.readAssignedWork(actor, assignmentId, ca.computerId)).toMatchObject({ status: "unknown",
        effectId: effect.effectId, effectHash: effect.effectHash, step: { stepIndex: 0, name: "write", input } });
      expect(await x.readAssignedWork(actor, assignmentId, cb.computerId)).toBeNull();
      expect(await x.readAssignedWork(stranger, assignmentId, ca.computerId)).toBeNull();
      // The live computer still holds it: the owner cannot abandon it yet.
      expect(await x.abandonEffect(actor, effect.effectId, { effectHash: effect.effectHash })).toBeNull();

      // While this effect is unknown, a new attempt of the same step on another live computer gets no effect.
      const early = new Date(attempt.getTime() + 5);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: early } });
      const earlyAt = { ...binding, attempt: early, revision: await revisionNow() };
      const parallel = (await x.claimAssignment(actor, earlyAt, await claimBody(b, cb, earlyAt)))!;
      expect(parallel).toBeTruthy();
      expect(await x.reportAssignment(actor, await reportBody(b, cb, parallel, 1))).toBe(true);
      expect(await x.dispatchEffect(actor, parallel)).toBeNull();
      expect(await x.readDispatch(actor, parallel)).toBeNull();

      // Settlement only by the assigned computer, key and connection over the server effect hash.
      const d = { effectId: effect.effectId, assignmentId, effectHash: effect.effectHash };
      expect(await x.settleEffect(actor, await settleBody(b, cb, d))).toBeNull();
      expect(await x.settleEffect(actor, await settleBody(b, ca, d))).toBeNull();
      expect(await x.settleEffect(actor, await settleBody(a, { ...ca, connectionId: randomUUID() }, d))).toBeNull();
      expect(await x.settleEffect(actor, await settleBody(a, ca, { ...d, effectHash: "b".repeat(64) }))).toBeNull();
      const signedFailed = await settleBody(a, ca, d, "failed");
      expect(await x.settleEffect(actor, { ...signedFailed, outcome: "succeeded" })).toBeNull();
      // The reserved abandon hash can never come from a computer.
      const reserved = { ...ca, effectId: d.effectId, outcome: "failed", resultHash: abandonedResultHash, issuedAtMs: Date.now() };
      expect(await x.settleEffect(actor, { ...reserved, signature: await a.sign(statement.settle(actor, { ...reserved, ...d })) }))
        .toBeNull();
      // Settled as failed: a failed effect does not block its step position
      // (a succeeded one does, for good; see executor-worker.db.test.ts).
      const settled = await x.settleEffect(actor, await settleBody(a, ca, d, "failed"));
      expect(settled).toMatchObject({ status: "settled", outcome: "failed", resultHash: "a".repeat(64),
        effectHash: effect.effectHash, assignmentId, computerId: ca.computerId, runId, stepId });
      expect(await x.settleEffect(actor, await settleBody(a, ca, d))).toBeNull();
      expect(await x.readSettlement(actor, effect.effectId)).toEqual(settled);
      expect(await x.readAssignedWork(actor, assignmentId, ca.computerId)).toBeNull();
      expect(await x.abandonEffect(actor, effect.effectId, { effectHash: effect.effectHash })).toBeNull();

      // Positive control: once settled, the live parallel attempt gets its own effect,
      // and its settlement ends its still-live assignment.
      const effectP = (await x.dispatchEffect(actor, parallel))!;
      expect(effectP.effectHash).not.toBe(effect.effectHash);
      const live = async (id: string) => !(await db.executionAssignment.findFirst({ where: { id } }))!.ended;
      expect(await live(parallel)).toBe(true);
      const dp = { effectId: effectP.effectId, assignmentId: parallel, effectHash: effectP.effectHash };
      expect(await x.settleEffect(actor, await settleBody(b, cb, dp, "failed"))).toMatchObject({ status: "settled", outcome: "failed" });
      expect(await live(parallel)).toBe(false);
      expect(await x.reportAssignment(actor, await reportBody(b, cb, parallel, 2))).toBe(false);

      // Revocation ends the live assignment; the unsettled effect stays unknown and is never redispatched.
      const retry = new Date(attempt.getTime() + 10);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: retry } });
      const next = { ...binding, attempt: retry, revision: await revisionNow() };
      const second = (await x.claimAssignment(actor, next, await claimBody(a, ca, next)))!;
      expect(await x.reportAssignment(actor, await reportBody(a, ca, second, 1))).toBe(true);
      const effect2 = (await x.dispatchEffect(actor, second))!;
      expect(effect2.effectHash).not.toBe(effect.effectHash);
      expect(await x.revokeExecutor(stranger, ca.computerId)).toBe("absent");
      // Revocation racing a live heartbeat still lands.
      const [revoked] = await Promise.all([
        x.revokeExecutor(actor, ca.computerId),
        reportBody(a, ca, second, 2).then(r => x.reportAssignment(actor, r)),
      ]);
      expect(revoked).toBe("revoked");
      expect(await x.revokeExecutor(actor, ca.computerId)).toBe("absent");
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

      // Owner abandon: only the eligible owner, naming the exact effect hash,
      // once the computer can no longer report it (revoked here). Recorded
      // once; a late settlement loses; readback is "abandoned", never success.
      const abandon = { effectHash: effect2.effectHash };
      // EK2-04: the owner finds the effect to release by its run; nobody else does, and a settled one is not open.
      expect((await x.readOpenEffects(actor, binding.runId))!.map(e => [e.status, e.effectId, e.effectHash])).toEqual([["unknown", effect2.effectId, effect2.effectHash]]);
      expect(await x.readOpenEffects(stranger, binding.runId)).toEqual([]);
      expect(await x.readOpenEffects(actor, "another-run")).toEqual([]);
      expect(await x.abandonEffect(stranger, effect2.effectId, abandon)).toBeNull();
      expect(await x.abandonEffect(actor, effect2.effectId, { effectHash: "c".repeat(64) })).toBeNull();
      expect(await x.abandonEffect(actor, effect2.effectId, { ...abandon, extra: 1 })).toBeNull();
      const gaveUp = await x.abandonEffect(actor, effect2.effectId, abandon);
      expect(gaveUp).toMatchObject({ status: "abandoned", effectId: effect2.effectId, effectHash: effect2.effectHash });
      expect(gaveUp).not.toHaveProperty("outcome");
      expect(await x.abandonEffect(actor, effect2.effectId, abandon)).toBeNull();
      expect(await x.readOpenEffects(actor, binding.runId)).toEqual([]);
      expect(await x.readSettlement(actor, effect2.effectId)).toEqual(gaveUp);
      // Positive control: the step can be dispatched again on a live computer.
      const third = (await x.claimAssignment(actor, after, await claimBody(b, cb, after)))!;
      expect(third).toBeTruthy();
      expect(await x.reportAssignment(actor, await reportBody(b, cb, third, 1))).toBe(true);
      expect(await x.dispatchEffect(actor, third)).toMatchObject({ assignmentId: third, computerId: cb.computerId });

      // A closed session invalidates claims even for a live key.
      await db.$transaction(tx => changeWorkSession(tx, actor, companyId, sessionId));
      const closedAt = new Date(last.getTime() + 1);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: closedAt } });
      const closed = { ...binding, attempt: closedAt, revision: binding.revision };
      expect(await x.claimAssignment(actor, closed, await claimBody(b, cb, closed))).toBeNull();
      expect(await x.readSettlement(actor, randomUUID())).toBeNull();
      expect(await x.dispatchEffect(actor, "not-a-uuid")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId, other.tenantId]);
      await db.$disconnect();
    }
  });
});
