/**
 * BRA-428 G21 worker integration on real Postgres: a pipeline step configured
 * for a computer runs through the real executeStep, which waits for the
 * owner's enrolled computer to claim and acknowledge the attempt, dispatches
 * exactly one effect through dispatchEffect and completes only on the
 * computer's signed settlement. The "computer" below is a test daemon that
 * uses the same contract functions the HTTP route calls. No model is called.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, buyTeam, dropTenants, hasTestDb, makeClient, moveSeats, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../lib/runEvents", async importOriginal => ({
  ...await importOriginal<typeof import("../../../lib/runEvents")>(), publishRunEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", async importOriginal => ({
  ...await importOriginal<typeof import("../../agent/claude")>(), runAgentLoop: (...a: unknown[]) => loopMock(...a),
}));
bindEnvToTestDb();

async function keypair() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  const sign = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    k.privateKey, new TextEncoder().encode(input))).toString("base64url");
  return { publicKey, sign };
}
const until = async <T>(f: () => Promise<T | null | undefined | false>, ms = 4000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 20));
  }
};

const STEP = { name: "write", agentRole: "worker", order: 0, config: { executionHost: "computer" } };

describe.skipIf(!hasTestDb)("executor worker integration", { timeout: 30_000 }, () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let actor: { tenantId: string; userId: string };
  let sessionId: string;
  let x: typeof import("../executor-dispatch");
  let c: typeof import("../executor-contract");
  let w: typeof import("../executor-worker");
  let executeStep: typeof import("../../pipeline/executor").executeStep;
  let runWithTenant: typeof import("../../../lib/tenant-context").runWithTenant;
  let joinWorkSession: typeof import("../../../lib/work-session").joinWorkSession;
  let changeWorkSession: typeof import("../../../lib/work-session").changeWorkSession;
  let key: Awaited<ReturnType<typeof keypair>>;
  let me: { computerId: string; keyId: string; connectionId: string };

  const newRun = async () => {
    const run = await db.$transaction(async tx => {
      await joinWorkSession(tx, actor, seed.companyId, sessionId);
      return tx.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: userId,
        pipelineId: seed.pipelineId, trigger: "manual", status: "PENDING", budgetUsd: 5 } });
    });
    await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
    return run.id;
  };
  const step = (runId: string, input: unknown) =>
    runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, input));
  // The computer: take the offer, sign the exact server binding, acknowledge.
  const claim = async (runId: string) => {
    const offer = (await until(async () => (await w.computerOffers(actor, runId))[0]))!;
    const { about: _about, ...attempt } = offer;
    const binding = { ...actor, ...attempt };
    const body = { ...me, issuedAtMs: Date.now() };
    const assignmentId = (await x.claimAssignment(actor, binding, { ...body, signature: await key.sign(c.statement.claim(binding, body)) }))!;
    expect(assignmentId).toBeTruthy();
    const report = { ...me, assignmentId, sequence: 1, event: "running", issuedAtMs: Date.now() };
    expect(await x.reportAssignment(actor, { ...report, signature: await key.sign(c.statement.report(actor, report)) })).toBe(true);
    return { assignmentId, offer };
  };
  const settle = async (work: { effectId: string; assignmentId: string; effectHash: string }, outcome: string, resultHash: string) => {
    const body = { ...me, effectId: work.effectId, outcome, resultHash, issuedAtMs: Date.now() };
    return x.settleEffect(actor, { ...body, signature: await key.sign(c.statement.settle(actor, { ...body, ...work })) });
  };

  beforeAll(async () => {
    vi.stubEnv("WORK_SESSIONS", "true");
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    vi.stubEnv("EXECUTOR_POLL_MS", "25");
    db = makeClient();
    seed = await seedTenant(db, "executor-worker");
    userId = randomUUID();
    actor = { tenantId: seed.tenantId, userId };
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: userId + "@example.test", role: "OWNER",
      emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "OWNER" } });
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Worker", role: "worker",
      systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [STEP] as never } });
    ({ changeWorkSession, joinWorkSession } = await import("../../../lib/work-session"));
    ({ runWithTenant } = await import("../../../lib/tenant-context"));
    ({ executeStep } = await import("../../pipeline/executor"));
    x = await import("../executor-dispatch");
    c = await import("../executor-contract");
    w = await import("../executor-worker");
    ({ sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, seed.companyId)));
    key = await keypair();
    me = { computerId: c.computerIdFor(actor, key.publicKey), keyId: "desk", connectionId: randomUUID() };
    const enroll = { computerId: me.computerId, keyId: me.keyId, publicKey: key.publicKey, issuedAtMs: Date.now() };
    expect(await x.enrollExecutor(actor, { ...enroll, signature: await key.sign(c.statement.enroll(actor, enroll)) }))
      .toEqual({ computerId: me.computerId, keyId: me.keyId });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => {
    loopMock.mockReset();
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "5000");
    vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "5000");
  });

  it("dispatches the real step's one effect to the claiming computer and completes on its signed settlement", async () => {
    const runId = await newRun();
    const input = { path: "notes.md", text: "hello" };
    const running = step(runId, input);
    const { assignmentId, offer } = await claim(runId);
    // The owner reads names only. A step that is no supervised effect says so.
    expect(offer.about).toEqual({ task: expect.any(String), step: STEP.name, effect: null });
    expect(JSON.stringify(offer)).not.toContain("hello");
    // Only this owner sees the offer, and only once: it is now claimed.
    expect(await w.computerOffers({ ...actor, userId: randomUUID() }, runId)).toEqual([]);
    expect(await w.computerOffers(actor, runId)).toEqual([]);
    // BIL-02: this read never signs, also with a dispatch key configured. Only
    // the execution gate signs, under a consumed grant (execution-gate.db.test.ts).
    const dk = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    vi.stubEnv("EXECUTOR_DISPATCH_KEY", Buffer.from(await crypto.subtle.exportKey("pkcs8", dk.privateKey)).toString("base64url"));
    vi.stubEnv("EXECUTOR_DISPATCH_KID", "test-1");
    const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
    expect(work).toMatchObject({ status: "unknown", runId, stepId: offer.stepId, step: { stepIndex: 0, name: "write", input } });
    expect(work).not.toHaveProperty("proof");
    vi.stubEnv("EXECUTOR_DISPATCH_KEY", "");
    const settled = await settle(work, "succeeded", "d".repeat(64));
    expect(settled).toMatchObject({ status: "settled", outcome: "succeeded" });
    const r = await running;
    expect(loopMock).not.toHaveBeenCalled();
    expect(r).toMatchObject({ status: "COMPLETED", costUsd: 0,
      output: { effectId: work.effectId, effectHash: work.effectHash, resultHash: "d".repeat(64) } });
    const row = (await db.runStep.findFirst({ where: { id: offer.stepId } }))!;
    expect(row.status).toBe("COMPLETED");
    expect(row.reasoning).toMatch(/signed settlement reports success/);
    expect(row.output).toMatchObject({ executor: { effectId: work.effectId, resultHash: "d".repeat(64) } });
    // Exactly one effect for the attempt; the assignment ended with the settlement.
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { stepId: offer.stepId } } })).toBe(1);
    expect((await db.executionAssignment.findFirst({ where: { id: assignmentId } }))!.ended).toBe(true);
  });

  it("a failed settlement fails the step", async () => {
    const runId = await newRun();
    const running = step(runId, { n: 1 });
    const { assignmentId } = await claim(runId);
    const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
    await settle(work, "failed", "e".repeat(64));
    const r = await running;
    expect(r.status).toBe("FAILED");
    expect(r.reasoning).toMatch(/settled this step as failed/);
  });

  it("a supervised effect in the old form fails at once with its reason and dispatches nothing", async () => {
    const runId = await newRun();
    const old = { kind: "computer.effect", approvalId: "p16_1", actionHash: "v1:" + "a".repeat(64), app: "com.apple.Notes",
      op: "click", x: 1, y: 2, value: "1" };
    const began = Date.now();
    const r = await step(runId, old);
    expect(r.status).toBe("FAILED");
    expect(r.reasoning).toMatch(/not in the current form/);
    expect(Date.now() - began).toBeLessThan(5000); // not the claim wait
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId } } })).toBe(0);
    expect(loopMock).not.toHaveBeenCalled();
  });

  it("off, unclaimed: fails closed without dispatching or calling a model", async () => {
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    const off = await step(await newRun(), {});
    expect(off.status).toBe("FAILED");
    expect(off.reasoning).toMatch(/not available/);
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "150");
    const runId = await newRun();
    const unclaimed = await step(runId, {});
    expect(unclaimed.status).toBe("FAILED");
    expect(unclaimed.reasoning).toMatch(/No enrolled computer claimed/);
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId } } })).toBe(0);
    expect(loopMock).not.toHaveBeenCalled();
  });

  it("an unknown effect fails the step and blocks the whole run until abandoned; a later success is adopted, never rerun", async () => {
    vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "800");
    const runId = await newRun();
    const input = { k: "v" };
    const running = step(runId, input);
    const { assignmentId } = await claim(runId);
    const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
    const r = await running;
    expect(r.status).toBe("FAILED");
    expect(r.reasoning).toMatch(/effect is unknown/);
    // The FAILED step ended the assignment; the effect stays unknown.
    expect((await db.executionAssignment.findFirst({ where: { id: assignmentId } }))!.ended).toBe(true);
    expect(await x.readSettlement(actor, work.effectId)).toMatchObject({ status: "unknown" });

    // A retry opens a NEW row (real executeStep path): no offer is made and
    // nothing is dispatched while an effect of the run is unknown.
    vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "500");
    const blocked = await step(runId, input);
    expect(blocked.stepId).not.toBe(r.stepId);
    expect(blocked.status).toBe("FAILED");
    expect(blocked.reasoning).toMatch(/still unknown/);
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId } } })).toBe(1);

    // Owner abandons the unknown effect; the next attempt is dispatched and completes.
    expect(await x.abandonEffect(actor, work.effectId, { effectHash: work.effectHash })).toMatchObject({ status: "abandoned" });
    vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "5000");
    vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "5000");
    const again = step(runId, input);
    const { assignmentId: next } = await claim(runId);
    const work2 = await until(() => x.readAssignedWork(actor, next, me.computerId));
    expect(work2.effectHash).not.toBe(work.effectHash);
    await settle(work2, "succeeded", "f".repeat(64));
    expect(await again).toMatchObject({ status: "COMPLETED" });

    // Once the step succeeded, a later attempt adopts that success and dispatches nothing.
    const third = await step(runId, input);
    expect(third).toMatchObject({ status: "COMPLETED", output: { effectId: work2.effectId, resultHash: "f".repeat(64) } });
    expect(third.reasoning).toMatch(/not run again/);
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId } } })).toBe(2);
  });

  it("a late success after the step gave up is adopted by the retry and cannot be abandoned", async () => {
    vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "600");
    const runId = await newRun();
    const running = step(runId, {});
    const { assignmentId } = await claim(runId);
    const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
    expect((await running).status).toBe("FAILED");
    expect(await settle(work, "succeeded", "1".repeat(64))).toMatchObject({ status: "settled", outcome: "succeeded" });
    expect(await x.abandonEffect(actor, work.effectId, { effectHash: work.effectHash })).toBeNull();
    const retry = await step(runId, {});
    expect(retry).toMatchObject({ status: "COMPLETED", output: { effectId: work.effectId, resultHash: "1".repeat(64) } });
  });

  it("the stored definition decides: a caller that drops config never runs the step on the server", async () => {
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    const runId = await newRun();
    const { config: _dropped, ...bare } = STEP;
    const r = await runWithTenant(seed.tenantId, () => executeStep(runId, bare, 0, {}));
    expect(r.status).toBe("FAILED");
    expect(r.reasoning).toMatch(/not available/);
    expect(loopMock).not.toHaveBeenCalled();
  });

  it("a pause while waiting parks the step PENDING, a cancel ends it; a finished run fails at once; a replaced attempt is lost", async () => {
    const runId = await newRun();
    const running = step(runId, {});
    const { assignmentId, offer } = await claim(runId);
    await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
    await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
    const r = await running;
    expect(r.status).toBe("INTERRUPTED");
    const row = (await db.runStep.findFirst({ where: { id: offer.stepId } }))!;
    expect(row.status).toBe("PENDING");
    expect(row.reasoning).toMatch(/left RUNNING/);

    const cancelled = await newRun();
    const cut = step(cancelled, {});
    const { assignmentId: third, offer: o3 } = await claim(cancelled);
    await until(() => x.readAssignedWork(actor, third, me.computerId));
    await db.run.update({ where: { id: cancelled }, data: { status: "CANCELLED" } });
    expect((await cut).status).toBe("INTERRUPTED");
    expect(await db.runStep.findFirst({ where: { id: o3.stepId } })).toMatchObject({ status: "FAILED", error: "The run was cancelled." });

    const finished = await newRun();
    await db.run.update({ where: { id: finished }, data: { status: "FAILED" } });
    const rerun = await step(finished, {});
    expect(rerun.status).toBe("FAILED");
    expect(rerun.reasoning).toMatch(/Retry the run instead/);

    const run2 = await newRun();
    const running2 = step(run2, {});
    const { offer: o2 } = await claim(run2);
    await db.runStep.update({ where: { id: o2.stepId }, data: { startedAt: new Date(Date.now() + 5) } });
    expect((await running2).lostOwnership).toBe(true);
  });

  it("an unknown effect holds up only its own step; duplicate computer step names fail closed", async () => {
    const READ = { name: "read", agentRole: "worker", order: 1, config: { executionHost: "computer" } };
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [STEP, READ] as never } });
    try {
      vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "600");
      const runId = await newRun();
      const a = step(runId, {});
      const { assignmentId } = await claim(runId);
      await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
      expect((await a).reasoning).toMatch(/effect is unknown/);
      // Another computer step of the same run is offered, dispatched and completes.
      vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "5000");
      const b = runWithTenant(seed.tenantId, () => executeStep(runId, READ, 1, { q: 1 }));
      const { assignmentId: bId } = await claim(runId);
      const workB = await until(() => x.readAssignedWork(actor, bId, me.computerId));
      expect(workB.step).toMatchObject({ stepIndex: 1, name: "read" });
      await settle(workB, "succeeded", "2".repeat(64));
      expect(await b).toMatchObject({ status: "COMPLETED" });

      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [STEP, { ...STEP, order: 1 }] as never } });
      const dup = await step(await newRun(), {});
      expect(dup.status).toBe("FAILED");
      expect(dup.reasoning).toMatch(/unique name/);
    } finally {
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [STEP] as never } });
    }
  });

  // ONY-05. Only the latch row, as if the fan-out had missed the run: a run it cancelled is refused by its status already.
  describe("a global Stop", () => {
    const stop = () => db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "governance.global_stop",
      resource: "company", resourceId: seed.companyId, details: {} } });
    const refusals = (runId: string) => db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "governance.scope_stop" } });
    beforeEach(() => vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true"));
    afterEach(async () => {
      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "false");
      await db.activityLog.deleteMany({ where: { tenantId: seed.tenantId,
        action: { in: ["governance.global_stop", "governance.global_resume"] } } });
    });

    it("engaged while a step waits for its computer: no offer, no claim, and the step ends with the reason", async () => {
      const runId = await newRun();
      const running = step(runId, {});
      const { about: _about, ...attempt } = (await until(async () => (await w.computerOffers(actor, runId))[0]))!;
      await stop();
      expect(await w.computerOffers(actor, runId)).toEqual([]);
      const binding = { ...actor, ...attempt };
      const body = { ...me, issuedAtMs: Date.now() };
      expect(await x.claimAssignment(actor, binding, { ...body, signature: await key.sign(c.statement.claim(binding, body)) })).toBeNull();
      expect(await running).toMatchObject({ status: "FAILED", reasoning: expect.stringContaining("Global stop is engaged (company)") });
      expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId } } })).toBe(0);
      expect(await refusals(runId)).toBe(1);
    });

    it("engaged after the claim: nothing is dispatched", async () => {
      const runId = await newRun();
      vi.stubEnv("EXECUTOR_POLL_MS", "10000"); // the claim and the stop both land before the step looks again, also on a slow machine
      const running = step(runId, {});
      try {
        const { assignmentId } = await claim(runId);
        await stop();
        expect(await x.dispatchEffect(actor, assignmentId)).toBeNull();
        expect(await x.readDispatch(actor, assignmentId)).toBeNull();
        expect(await running).toMatchObject({ status: "FAILED", reasoning: expect.stringContaining("Global stop is engaged (company)") });
      } finally { vi.stubEnv("EXECUTOR_POLL_MS", "25"); }
    });

    it("engaged after the dispatch: the work is not handed out any more, but what a computer already did is settled", async () => {
      const runId = await newRun();
      const running = step(runId, {});
      const { assignmentId } = await claim(runId);
      const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
      await stop();
      const { releaseAssignedWork } = await import("../execution-gate");
      expect(await x.readAssignedWork(actor, assignmentId, me.computerId)).toBeNull();
      expect(await releaseAssignedWork(actor, assignmentId, { computerId: me.computerId })).toBeNull();
      expect(await settle(work, "succeeded", "3".repeat(64))).toMatchObject({ status: "settled", outcome: "succeeded" });
      expect(await running).toMatchObject({ status: "COMPLETED" });
    });

    it("another company's stop, a released one and the switch off change nothing", async () => {
      const completes = async (resultHash: string) => {
        const runId = await newRun();
        const running = step(runId, {});
        const { assignmentId } = await claim(runId);
        const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
        await settle(work, "succeeded", resultHash);
        expect(await running).toMatchObject({ status: "COMPLETED" });
        expect(await refusals(runId)).toBe(0);
      };
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "governance.global_stop",
        resource: "company", resourceId: randomUUID(), details: {} } });
      const { id } = await stop();
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "governance.global_resume",
        resource: "company", resourceId: seed.companyId, details: { releases: [id] } } });
      await completes("4".repeat(64));
      // Off before the step begins: a check that began with the switch on may still see a stop written while it reads.
      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "false");
      await stop();
      await completes("5".repeat(64));
    });
  });

  // EK4-04. One seat in the team: the owner of the runs has it, or a colleague.
  describe("a run that began by itself, whose owner loses the Team seat", () => {
    const why = /has no seat in this team any more/;
    let colleague: string;
    let other: Seed;
    const lose = () => moveSeats(actor, ["revoke", userId], ["assign", colleague]);
    const regain = () => moveSeats(actor, ["revoke", colleague], ["assign", userId]);
    const scheduledRun = async () => {
      const session = await db.workSession.findFirstOrThrow({ where: { tenantId: seed.tenantId, schedulePipelineId: seed.pipelineId, closed: false } });
      const { id } = await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('app.work_session', ${session.id}, true)`;
        return tx.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: userId,
          pipelineId: seed.pipelineId, trigger: "scheduled", status: "PENDING" } });
      });
      await db.run.update({ where: { id }, data: { status: "RUNNING" } });
      return id;
    };
    const effects = (runId: string) => db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId } } });
    const assignments = (runId: string) => db.executionAssignment.count({ where: { tenantId: seed.tenantId, runId } });
    const completes = async (runId: string, resultHash: string) => {
      const running = step(runId, {});
      const { assignmentId } = await claim(runId);
      const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
      await settle(work, "succeeded", resultHash);
      expect(await running).toMatchObject({ status: "COMPLETED", output: { resultHash } });
    };

    beforeAll(async () => {
      colleague = randomUUID();
      await db.user.create({ data: { id: colleague, tenantId: seed.tenantId, email: colleague + "@example.test", role: "ADMIN", emailVerifiedAt: new Date() } });
      await buyTeam(db, seed.tenantId, 1);
      other = await seedTenant(db, "executor-worker-other");
      const { bindSchedule } = await import("../../pipeline/schedule-session");
      await bindSchedule(actor, await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *" } }));
    });
    beforeEach(async () => {
      vi.stubEnv("TEAM_SEATS", "true");
      const { readSeats } = await import("../../team-seats/store");
      const { match } = await runWithTenant(seed.tenantId, () => readSeats(seed.tenantId));
      if (!match.active.includes(userId)) await regain();
    });
    afterEach(() => { vi.stubEnv("TEAM_SEATS", "false"); vi.stubEnv("EXECUTOR_POLL_MS", "25"); });
    afterAll(() => dropTenants(db, [other.tenantId]));

    it("before the step starts: it fails at once with the reason and writes nothing; with the seat back a retry completes", async () => {
      const runId = await scheduledRun();
      await lose();
      const began = Date.now();
      const refused = await step(runId, {});
      expect(refused).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(why) });
      expect(Date.now() - began).toBeLessThan(4000); // not the claim wait
      expect(await db.runStep.findUniqueOrThrow({ where: { id: refused.stepId } })).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(why),
        completedAt: expect.any(Date) });
      expect([await assignments(runId), await effects(runId)]).toEqual([0, 0]);
      await regain();
      await completes(runId, "6".repeat(64));
      expect(await effects(runId)).toBe(1);
      expect(loopMock).not.toHaveBeenCalled();
    });

    it("while the step waits for a computer: no offer, no claim, and the step ends with the reason", async () => {
      const runId = await scheduledRun();
      vi.stubEnv("EXECUTOR_POLL_MS", "10000"); // the loss lands before the step looks again
      const running = step(runId, {});
      const { about: _about, ...attempt } = (await until(async () => (await w.computerOffers(actor, runId))[0]))!;
      await lose();
      expect(await w.computerOffers(actor, runId)).toEqual([]);
      // A run started by hand, left over from a test above, may still be offered.
      expect((await w.computerOffers(actor)).filter(o => o.runId === runId)).toEqual([]);
      const binding = { ...actor, ...attempt };
      const body = { ...me, issuedAtMs: Date.now() };
      expect(await x.claimAssignment(actor, binding, { ...body, signature: await key.sign(c.statement.claim(binding, body)) })).toBeNull();
      expect(await running).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(why) });
      expect([await assignments(runId), await effects(runId)]).toEqual([0, 0]);
    });

    it("after the claim: nothing is dispatched", async () => {
      const runId = await scheduledRun();
      vi.stubEnv("EXECUTOR_POLL_MS", "10000");
      const running = step(runId, {});
      const { assignmentId } = await claim(runId);
      await lose();
      expect(await x.dispatchEffect(actor, assignmentId)).toBeNull();
      expect(await x.readDispatch(actor, assignmentId)).toBeNull();
      expect(await running).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(why) });
      expect(await effects(runId)).toBe(0);
      expect(await db.executionAssignment.findUniqueOrThrow({ where: { id: assignmentId } })).toMatchObject({ ended: true });
    });

    it("after the work was handed out: it is not handed out again, but what the computer did is settled and the step completes", async () => {
      const runId = await scheduledRun();
      const running = step(runId, {});
      const { assignmentId } = await claim(runId);
      const work = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
      await lose();
      const { releaseAssignedWork } = await import("../execution-gate");
      expect(await x.readAssignedWork(actor, assignmentId, me.computerId)).toBeNull();
      expect(await releaseAssignedWork(actor, assignmentId, { computerId: me.computerId })).toBeNull();
      // Without grants nobody can tell whether it was read: never taken back.
      expect(await x.takeBackEffect(actor, work.effectId, assignmentId)).toBe(false);
      await new Promise(r => setTimeout(r, 300)); // the step looks a few times more and goes on waiting
      expect(await x.readSettlement(actor, work.effectId)).toMatchObject({ status: "unknown" });
      expect(await settle(work, "succeeded", "7".repeat(64))).toMatchObject({ status: "settled", outcome: "succeeded" });
      expect(await running).toMatchObject({ status: "COMPLETED", output: { resultHash: "7".repeat(64) } });
    });

    it("handed out and never settled: the step ends as unknown, and a retry is blocked by that, not by the seat", async () => {
      vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "600");
      const runId = await scheduledRun();
      const running = step(runId, {});
      const { assignmentId } = await claim(runId);
      await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
      await lose();
      expect(await running).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/effect is unknown/) });
      vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "300");
      expect(await step(runId, {})).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/still unknown/) });
      expect(await effects(runId)).toBe(1);
    });

    it("unchanged: a run started by hand, the switch off, and a seat lost in another tenant", async () => {
      await lose();
      await completes(await newRun(), "8".repeat(64)); // by hand, without a seat
      const scheduled = await scheduledRun();
      expect(await x.withoutSeat(actor, scheduled)).toBe(true);
      vi.stubEnv("TEAM_SEATS", "false");
      await completes(scheduled, "9".repeat(64));
      vi.stubEnv("TEAM_SEATS", "true");
      await regain();

      const stranger = { tenantId: other.tenantId, userId: randomUUID() };
      await db.user.create({ data: { id: stranger.userId, tenantId: other.tenantId, email: stranger.userId + "@example.test", role: "OWNER", emailVerifiedAt: new Date() } });
      await buyTeam(db, other.tenantId, 1);
      await moveSeats(stranger, ["revoke", stranger.userId]);
      const here = await scheduledRun();
      // The person without a seat there reaches nothing here, not even through the run of somebody with one.
      expect([await x.withoutSeat(stranger, here), await x.withoutSeat(actor, here)]).toEqual([true, false]);
      await completes(here, "a".repeat(64));
    });
  });
});
