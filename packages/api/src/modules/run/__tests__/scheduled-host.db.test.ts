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

// BRA-515 OTO-06: the scheduled run's real executor is the enrolled MOB-04
// executor that holds a live assignment; offline, revoked, unenrolled and
// unsettled are never shown as success.
describe.skipIf(!hasTestDb)("scheduled host verification", () => {
  it("reports only an enrolled live executor and never false success", { timeout: 60_000 }, async () => {
    vi.stubEnv("WORK_SESSIONS", "true");
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    const { changeWorkSession, joinWorkSession, readWorkSession } = await import("../../../lib/work-session");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { tenantTx } = await import("../../../lib/db");
    const { statement, computerIdFor } = await import("../executor-contract");
    const x = await import("../executor-dispatch");
    const { reserveComputer, reportComputer, computerLocation } = await import("../execution-assignment");
    const h = await import("../scheduled-host");
    const db = makeClient();
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "oto06");
    const userId = randomUUID();
    const viewerId = randomUUID();
    const actor = { tenantId, userId };
    const viewer = { tenantId, userId: viewerId };
    try {
      await db.user.createMany({ data: [
        { id: userId, tenantId, email: userId + "@example.test", role: "OWNER", emailVerifiedAt: new Date() },
        { id: viewerId, tenantId, email: viewerId + "@example.test", role: "MEMBER", emailVerifiedAt: new Date() },
      ] });
      await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
      const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
      const newRun = () => db.$transaction(async tx => {
        await joinWorkSession(tx, actor, companyId, sessionId);
        return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId,
          pipelineId, trigger: "manual", status: "PENDING" } });
      });
      const run = await newRun();
      const runId = run.id;
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const { id: stepId } = await db.runStep.create({ data: {
        runId, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING", startedAt: attempt, input: { a: 1 },
      } });
      const sessionNow = async (id = runId) => {
        const s = (await runWithTenant(tenantId, () => tenantTx(tx => readWorkSession(tx, actor, id))))!;
        return { sessionId: s.sessionId, revision: s.revision, closed: s.closed };
      };
      const snap = async (id = runId) => {
        const r = (await db.run.findUnique({ where: { id }, include: { steps: true } }))!;
        return { id: r.id, status: r.status, steps: r.steps.map(s => ({ id: s.id, status: s.status, startedAt: s.startedAt, output: s.output })) };
      };
      const binding = async () => ({ ...actor, runId, stepId, attempt, ...(await sessionNow()) });

      const k = await keypair();
      const c = { computerId: computerIdFor(actor, k.publicKey), keyId: "desk", connectionId: randomUUID() };
      const signed = async <T extends object>(make: (b: T & { issuedAtMs: number }) => string, body: T) => {
        const b = { ...body, issuedAtMs: Date.now() };
        return { ...b, signature: await k.sign(make(b)) };
      };

      // OFF: no projection at all; the router keeps its earlier behaviour.
      expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toBeNull();
      expect(await h.executorSettlement(actor, await snap())).toBeNull();
      vi.stubEnv("EXECUTOR_CONTRACT", "true");

      // Nothing claimed: unknown host, no executor, no settlement.
      expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "none" });
      expect(await h.executorSettlement(actor, await snap())).toBeNull();

      // Enrolled executor.
      expect(await x.enrollExecutor(actor, await signed(b => statement.enroll(actor, b),
        { computerId: c.computerId, keyId: c.keyId, publicKey: k.publicKey }))).toBeTruthy();

      // Assignments made through the bare, unsigned reserveComputer path are
      // "live" to computerLocation but are not a verified executor, whether the
      // computer is unenrolled or even an enrolled one.
      for (const computerId of [randomUUID(), c.computerId]) {
        const rogue = { ...actor, computerId, connectionId: randomUUID() };
        const rogueId = (await reserveComputer(await binding(), rogue))!;
        expect(await reportComputer(rogue, rogueId, 1, "running")).toBe(true);
        expect(await computerLocation(actor, await snap(), await sessionNow())).toMatchObject({ executionHost: "computer" });
        expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "unverified" });
        await db.executionAssignment.deleteMany({ where: { tenantId } });
      }

      // Signed claim; before acknowledgement it is not reachable.
      const b0 = await binding();
      const assignmentId = (await x.claimAssignment(actor, b0, await signed(b => statement.claim(b0, b), c)))!;
      expect(assignmentId).toBeTruthy();
      expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "offline" });

      // Acknowledged and live: the computer is reported, with the enrolled state.
      expect(await x.reportAssignment(actor, await signed(b => statement.report(actor, b),
        { ...c, assignmentId, sequence: 1, event: "running" }))).toBe(true);
      const online = await h.verifiedHost(actor, await snap(), await sessionNow());
      expect(online).toMatchObject({ executionHost: "computer", executorState: "online",
        executionAssignment: { runId, stepId, sessionId, computer: c.computerId.slice(-12) } });
      // Another tenant member never sees the owner's computer.
      expect(await h.verifiedHost(viewer, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "none" });
      // Without a session read the owner sees nothing either.
      expect(await h.verifiedHost(actor, await snap(), undefined)).toEqual({ executionHost: "unknown", executorState: "none" });
      // A revoked key with a still-live assignment (revocation landing between
      // the two reads) is revoked, never online.
      await db.executorCredential.update({ where: { computerId: c.computerId }, data: { revokedAt: new Date() } });
      expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "revoked" });
      await db.executorCredential.update({ where: { computerId: c.computerId }, data: { revokedAt: null } });

      // Effect dispatched, executor goes offline (heartbeat expired): unknown, never success,
      // even if the run row itself is later marked COMPLETED.
      const effect = (await x.dispatchEffect(actor, assignmentId))!;
      expect(effect).toBeTruthy();
      await db.executionAssignment.update({ where: { id: assignmentId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "offline" });
      expect(await h.executorSettlement(viewer, await snap())).toEqual({ executorSettlement: {
        steps: [{ stepId, attempt: attempt.toISOString(), status: "unknown" }], successVerified: false } });
      await db.executionAssignment.update({ where: { id: assignmentId }, data: { expiresAt: new Date(Date.now() + 10_000) } });

      // Failed settlement is not success; a new succeeded attempt after it is.
      const settle = (outcome: string) => signed(b => statement.settle(actor, { ...b, assignmentId, effectHash: effect.effectHash }),
        { ...c, effectId: effect.effectId, outcome, resultHash: "a".repeat(64) });
      expect(await x.settleEffect(actor, await settle("failed"))).toMatchObject({ status: "settled", outcome: "failed" });
      expect((await h.executorSettlement(actor, await snap()))!.executorSettlement.successVerified).toBe(false);
      const retry = new Date(attempt.getTime() + 7);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: retry } });
      const b1 = { ...(await binding()), attempt: retry };
      const second = (await x.claimAssignment(actor, b1, await signed(b => statement.claim(b1, b), c)))!;
      expect(await x.reportAssignment(actor, await signed(b => statement.report(actor, b),
        { ...c, assignmentId: second, sequence: 1, event: "running" }))).toBe(true);
      const e2 = (await x.dispatchEffect(actor, second))!;
      expect((await h.executorSettlement(actor, await snap()))!.executorSettlement.successVerified).toBe(false);
      expect(await x.settleEffect(actor, await signed(b => statement.settle(actor, { ...b, assignmentId: second, effectHash: e2.effectHash }),
        { ...c, effectId: e2.effectId, outcome: "succeeded", resultHash: "b".repeat(64) }))).toMatchObject({ outcome: "succeeded" });
      expect(await h.executorSettlement(actor, await snap())).toEqual({ executorSettlement: { steps: [
        { stepId, attempt: attempt.toISOString(), status: "failed" },
        { stepId, attempt: retry.toISOString(), status: "succeeded" },
      ], successVerified: false } });
      // Success is verified only once the run is COMPLETED, and only for the current attempt.
      await db.run.update({ where: { id: runId }, data: { status: "COMPLETED" } });
      expect((await h.executorSettlement(actor, await snap()))!.executorSettlement.successVerified).toBe(true);
      // Sent, and nobody saw what the app did with it: carried out, but no success that was verified.
      await db.runStep.update({ where: { id: stepId }, data: { output: { executor: { reaction: "not-checked" } } } });
      expect((await h.executorSettlement(actor, await snap()))!.executorSettlement).toMatchObject({ steps: [{}, { status: "succeeded" }], successVerified: false });
      await db.runStep.update({ where: { id: stepId }, data: { output: {} } });
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: new Date(retry.getTime() + 3) } });
      expect((await h.executorSettlement(actor, await snap()))!.executorSettlement.successVerified).toBe(false);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: retry } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });

      // Revocation: a later attempt on the revoked computer is reported as revoked, never online,
      // and is never success. MOB-04 one-effect-per-step: this step already
      // settled succeeded, so the later attempt gets no new effect.
      const third = new Date(retry.getTime() + 7);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: third } });
      const b2 = { ...(await binding()), attempt: third };
      const a3 = (await x.claimAssignment(actor, b2, await signed(b => statement.claim(b2, b), c)))!;
      expect(await x.reportAssignment(actor, await signed(b => statement.report(actor, b),
        { ...c, assignmentId: a3, sequence: 1, event: "running" }))).toBe(true);
      expect(await x.dispatchEffect(actor, a3)).toBeNull();
      expect(await x.revokeExecutor(actor, c.computerId)).toBe("revoked");
      expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "revoked" });
      expect((await h.executorSettlement(actor, await snap()))!.executorSettlement.successVerified).toBe(false);

      // Not running (e.g. scheduled run finished): no host claim.
      await db.run.update({ where: { id: runId }, data: { status: "COMPLETED" } });
      expect(await h.verifiedHost(actor, await snap(), await sessionNow())).toEqual({ executionHost: "unknown", executorState: "none" });
      expect((await h.executorSettlement(actor, await snap()))!.executorSettlement.successVerified).toBe(false);

      // A scheduled run outside the session of its schedule (schedule-session.ts)
      // cannot be claimed by an executor: the server is the only executor and
      // the projection stays unknown, never a computer.
      const sched = await db.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId,
        pipelineId, trigger: "scheduled", status: "RUNNING" } });
      const schedAt = new Date();
      const { id: schedStep } = await db.runStep.create({ data: {
        runId: sched.id, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING", startedAt: schedAt, input: {},
      } });
      expect(await runWithTenant(tenantId, () => tenantTx(tx => readWorkSession(tx, actor, sched.id)))).toBeFalsy();
      const k2 = await keypair();
      const c2 = { computerId: computerIdFor(actor, k2.publicKey), keyId: "desk-2", connectionId: randomUUID() };
      const e2body = { computerId: c2.computerId, keyId: c2.keyId, publicKey: k2.publicKey, issuedAtMs: Date.now() };
      expect(await x.enrollExecutor(actor, { ...e2body, signature: await k2.sign(statement.enroll(actor, e2body)) })).toBeTruthy();
      const sb = { ...actor, runId: sched.id, stepId: schedStep, attempt: schedAt, sessionId, revision: (await sessionNow()).revision };
      const cbody = { ...c2, issuedAtMs: Date.now() };
      expect(await x.claimAssignment(actor, sb, { ...cbody, signature: await k2.sign(statement.claim(sb, cbody)) })).toBeNull();
      expect(await h.verifiedHost(actor, await snap(sched.id), null)).toEqual({ executionHost: "unknown", executorState: "none" });
      expect(await h.executorSettlement(actor, await snap(sched.id))).toBeNull();

      // Tenant isolation: another tenant reads nothing for this run.
      expect(await h.executorSettlement({ tenantId: randomUUID() }, await snap())).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
