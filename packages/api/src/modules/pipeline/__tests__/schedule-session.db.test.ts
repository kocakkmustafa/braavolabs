/**
 * BRA-515 OTO-06, the whole path with its switches ON, on real Postgres and Redis: a person sets a schedule up over
 * the API, the tick and the run worker are the real ones, and the person's enrolled computer (a test daemon with the
 * real signed contract) does the step. Nobody approves anything. No model is called.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, buyTeam, dropTenants, hasTestDb, makeClient, moveSeats, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithoutTenant } from "../../../lib/tenant-context";

const workers = vi.hoisted(() => new Map<string, (job: unknown) => Promise<void>>());
vi.mock("../../../lib/queue", () => ({
  runQueue: { add: vi.fn(async () => ({ id: "synthetic" })) },
  createWorker: (name: string, fn: (job: unknown) => Promise<void>) => workers.set(name, fn),
  scheduleQueue: { getJobSchedulers: vi.fn(async () => []), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
bindEnvToTestDb();

const until = <T>(f: () => Promise<T | null | undefined | false>) => vi.waitFor(async () => {
  const v = await f();
  if (!v) throw new Error("not yet");
  return v;
}, { timeout: 15_000, interval: 25 });

const onComputer = { name: "write", agentRole: "worker", order: 0, config: { executionHost: "computer" } };
const onServer = { name: "write", agentRole: "worker", order: 0 };
type Person = { userId: string; headers: Record<string, string> };

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("a schedule on a person's computer", { timeout: 60_000 }, () => {
  let db: ReturnType<typeof makeClient>;
  let server: Server;
  let url: string;
  let seed: Awaited<ReturnType<typeof seedTenant>>;
  let ada: Person;
  let bo: Person;
  let slot = 0;

  const person = async (): Promise<Person> => {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, role: "ADMIN", email: userId + "@example.invalid", emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "MEMBER" } });
    return { userId, headers: { "Content-Type": "application/json",
      Authorization: "Bearer " + jwt.sign({ tenantId: seed.tenantId, userId, role: "ADMIN" }, process.env.JWT_SECRET!) } };
  };
  const http = async (who: Person, method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: who.headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const schedule = async (who: Person, steps: unknown[] = [onComputer]) => {
    const r = await http(who, "POST", "/pipelines", { companyId: seed.companyId, name: "daily", trigger: "SCHEDULED", schedule: "0 9 * * *", steps });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const sessions = (pipelineId: string) => db.workSession.findMany({ where: { tenantId: seed.tenantId, schedulePipelineId: pipelineId } });
  const live = async (pipelineId: string) => (await sessions(pipelineId)).filter(s => !s.closed);
  const why = async (sessionId: string) => (await db.activityLog.findFirst({ where: { tenantId: seed.tenantId,
    action: "schedule_session.close", resourceId: sessionId } }))?.details;
  /** The real tick; the run it made, if any. */
  const tick = async (pipelineId: string) => {
    const before = await db.run.findMany({ where: { pipelineId }, select: { id: true } });
    await runWithoutTenant("worker:pipeline-schedules", () => workers.get("pipeline-schedules")!({
      name: "scheduled-run", data: { pipelineId }, timestamp: ++slot, opts: { delay: 0 } }));
    return db.run.findFirst({ where: { pipelineId, id: { notIn: before.map(r => r.id) } } });
  };
  const over = (id: string) => db.run.update({ where: { id }, data: { status: "CANCELLED", completedAt: new Date() } });
  const work = (runId: string) => runWithoutTenant("worker:pipeline-runs", () =>
    workers.get("pipeline-runs")!({ id: runId, data: { runId, tenantId: seed.tenantId }, opts: {}, attemptsMade: 0 }));

  beforeAll(async () => {
    db = makeClient();
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const name of ["RUN_RECEIPT_USAGE", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "WORK_SESSIONS", "EXECUTOR_CONTRACT"]) vi.stubEnv(name, "true");
    vi.stubEnv("EXECUTOR_POLL_MS", "25");
    vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "10000");
    const { pipelineRouter } = await import("../router");
    const { runRouter } = await import("../../run/router");
    const { approvalRouter } = await import("../../approval/router");
    const { errorHandler } = await import("../../../middleware/error");
    const { initPipelineRunner, initScheduledTickWorker } = await import("../runner");
    initPipelineRunner();
    initScheduledTickWorker();
    slot = Date.now() + 60_000;
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use("/approvals", approvalRouter);
    app.use("/agents", (await import("../../agent/version-router")).agentVersionRouter);
    app.use("/ab-tests", (await import("../../ab-test/router")).abTestRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    seed = await seedTenant(db, "oto06s");
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "s", tools: [],
      autonomy: "AUTONOMOUS" } });
    ada = await person();
    bo = await person();
  }, 60_000);
  beforeEach(() => { vi.stubEnv("EXECUTOR_CONTRACT", "true"); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.close();
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  it("set up once, runs on the owner's computer without an approval, and only a signed result counts as proven", async () => {
    const x = await import("../../run/executor-dispatch");
    const { statement, computerIdFor } = await import("../../run/executor-contract");
    const { computerOffers } = await import("../../run/executor-worker");
    const actor = { tenantId: seed.tenantId, userId: ada.userId };
    const pipelineId = await schedule(ada);
    const [session] = await live(pipelineId);
    expect(session).toMatchObject({ ownerId: ada.userId, companyId: seed.companyId });

    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const sign = async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
      new TextEncoder().encode(text))).toString("base64url");
    const me = { computerId: computerIdFor(actor, publicKey), keyId: "desk", connectionId: randomUUID() };
    const enroll = { computerId: me.computerId, keyId: me.keyId, publicKey, issuedAtMs: Date.now() };
    expect(await x.enrollExecutor(actor, { ...enroll, signature: await sign(statement.enroll(actor, enroll)) })).toBeTruthy();

    const run = (await tick(pipelineId))!;
    expect(run).toMatchObject({ trigger: "scheduled", ownerUserId: ada.userId, status: "PENDING", tenantId: seed.tenantId });
    expect(await db.workSessionRun.findUnique({ where: { runId: run.id } })).toMatchObject({ sessionId: session.id });
    const done = work(run.id);
    const offer = (await until(async () => (await computerOffers(actor, run.id))[0]))!;
    expect(await computerOffers({ ...actor, userId: bo.userId }, run.id)).toEqual([]);
    const { about: _about, ...attempt } = offer;
    const binding = { ...actor, ...attempt };
    const claim = { ...me, issuedAtMs: Date.now() };
    const assignmentId = (await x.claimAssignment(actor, binding, { ...claim, signature: await sign(statement.claim(binding, claim)) }))!;
    const report = { ...me, assignmentId, sequence: 1, event: "running", issuedAtMs: Date.now() };
    expect(await x.reportAssignment(actor, { ...report, signature: await sign(statement.report(actor, report)) })).toBe(true);
    const job = await until(() => x.readAssignedWork(actor, assignmentId, me.computerId));
    // While it runs, the owner sees their computer; a colleague sees none.
    expect((await http(ada, "GET", "/runs/" + run.id)).body).toMatchObject({ executionHost: "computer", executorState: "online",
      executorSettlement: { successVerified: false } });
    expect((await http(bo, "GET", "/runs/" + run.id)).body).toMatchObject({ executionHost: "unknown", executorState: "none" });
    const result = { ...me, effectId: job.effectId, outcome: "succeeded", resultHash: "d".repeat(64), issuedAtMs: Date.now() };
    await x.settleEffect(actor, { ...result, signature: await sign(statement.settle(actor, { ...result, assignmentId, effectHash: job.effectHash })) });
    await done;
    expect((await http(ada, "GET", "/runs/" + run.id)).body).toMatchObject({ status: "COMPLETED", executorSettlement: { successVerified: true } });
    expect(await db.approval.count({ where: { runId: run.id } })).toBe(0);

    // The schedule list leads its owner, and nobody else, to that run.
    const listed = async (who: Person) => ((await http(who, "GET", "/pipelines/scheduled?companyId=" + seed.companyId)).body as unknown as
      { id: string; computerRun: string | null }[]).find(p => p.id === pipelineId)?.computerRun;
    expect([await listed(ada), await listed(bo)]).toEqual([run.id, null]);

    // A newer run without her computer: her older one is not offered as the last one.
    const newer = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId, trigger: "scheduled", status: "CANCELLED" } });
    expect(await listed(ada)).toBeNull();
    await db.run.delete({ where: { id: newer.id } });

    // A later attempt that took the result over is proven too; one that names no effect of this step is not.
    const [step] = await db.runStep.findMany({ where: { runId: run.id } });
    await db.runStep.update({ where: { id: step.id }, data: { startedAt: new Date(step.startedAt!.getTime() + 5) } });
    expect((await http(ada, "GET", "/runs/" + run.id)).body.executorSettlement.successVerified).toBe(true);
    await db.runStep.update({ where: { id: step.id }, data: { output: { executor: { effectId: randomUUID() } } } });
    expect((await http(ada, "GET", "/runs/" + run.id)).body.executorSettlement.successVerified).toBe(false);
  });

  it("the owner's own provider key never pays for the schedule", async () => {
    const { encryptForTenant } = await import("../../../lib/encryption");
    const { planHash } = await import("../../../services/run-consent");
    const { memberKeyLink } = await import("../../../services/member-key-route");
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    try {
      const pipelineId = await schedule(ada);
      const membership = await db.companyMember.findFirstOrThrow({ where: { tenantId: seed.tenantId, userId: ada.userId } });
      await db.memberProviderKey.create({ data: { tenantId: seed.tenantId, membershipId: membership.id, provider: "ANTHROPIC", ciphertext: encryptForTenant(randomUUID(), seed.tenantId, "test") } });
      const run = (await tick(pipelineId))!;
      const scope = { tenantId: seed.tenantId, companyId: seed.companyId, runId: run.id };
      expect(await memberKeyLink(scope, undefined)).toBeNull();
      const manual = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId, ownerUserId: ada.userId,
        trigger: "manual", status: "COMPLETED", ownerConsentUserId: ada.userId, ownerConsentPlanHash: planHash([onComputer]) } });
      expect(await memberKeyLink({ ...scope, runId: manual.id }, undefined)).toMatchObject({ userId: ada.userId });
    } finally {
      vi.stubEnv("PROVIDER_SPEND_CAP", "");
    }
  });

  it("belongs to who set it up last, and ends when it no longer needs a computer", async () => {
    const pipelineId = await schedule(ada);
    const [first] = await live(pipelineId);
    // A new name asks nobody anything; the owner's own edit keeps the session.
    await http(bo, "PATCH", "/pipelines/" + pipelineId, { name: "other name" });
    await http(ada, "PATCH", "/pipelines/" + pipelineId, { schedule: "0 10 * * *" });
    // Neither does a save by somebody else that changes nothing.
    expect((await http(bo, "PATCH", "/pipelines/" + pipelineId, { name: "daily", enabled: true, steps: [onComputer], schedule: "0 10 * * *" })).status).toBe(200);
    expect((await live(pipelineId)).map(s => s.id)).toEqual([first.id]);
    const run = (await tick(pipelineId))!;
    expect(run.ownerUserId).toBe(ada.userId);
    await over(run.id);
    expect((await http(ada, "POST", `/pipelines/${pipelineId}/schedule/pause`)).status).toBe(200);
    expect(await tick(pipelineId)).toBeNull();
    // Who switches it on again lends their own computer, not the one of who paused it.
    expect((await http(bo, "POST", `/pipelines/${pipelineId}/schedule/resume`)).status).toBe(200);
    expect((await live(pipelineId)).map(s => s.ownerId)).toEqual([bo.userId]);
    expect(await why(first.id)).toMatchObject({ reason: "owner_changed", pipelineId });
    // Resuming what already runs changes nothing.
    expect((await http(ada, "POST", `/pipelines/${pipelineId}/schedule/resume`)).status).toBe(200);
    expect((await live(pipelineId)).map(s => s.ownerId)).toEqual([bo.userId]);
    await http(bo, "PATCH", "/pipelines/" + pipelineId, { steps: [onServer] });
    expect(await live(pipelineId)).toEqual([]);
    expect((await tick(pipelineId))!.ownerUserId).toBeNull();
  });

  it("a schedule changed behind the owner's back, or an owner who left: the run goes on without a computer", async () => {
    const changed = await schedule(ada);
    const [one] = await live(changed);
    await db.pipeline.update({ where: { id: changed }, data: { steps: [{ ...onComputer, name: "something else" }] } });
    const run = (await tick(changed))!;
    expect(run.ownerUserId).toBeNull();
    expect(await db.workSessionRun.count({ where: { runId: run.id } })).toBe(0);
    expect(await why(one.id)).toMatchObject({ reason: "definition_changed" });
    // Allowing or taking back what one step may ask for is no yes to a step that runs on a computer; a save is.
    const { bindSchedule } = await import("../schedule-session");
    const saved = await db.pipeline.findUniqueOrThrow({ where: { id: changed } });
    for (const act of ["allow", "withdraw"] as const) await bindSchedule({ tenantId: seed.tenantId, userId: bo.userId }, saved, act);
    expect(await live(changed)).toEqual([]);
    await bindSchedule({ tenantId: seed.tenantId, userId: ada.userId }, saved, "keep");
    expect((await live(changed)).map(s => s.ownerId)).toEqual([ada.userId]);

    const cy = await person();
    const left = await schedule(cy);
    const [two] = await live(left);
    await db.companyMember.deleteMany({ where: { tenantId: seed.tenantId, userId: cy.userId } });
    expect((await tick(left))!.ownerUserId).toBeNull();
    expect(await why(two.id)).toMatchObject({ reason: "owner_unavailable" });
  });

  describe("the agents of a schedule", () => {
    const agentId = async () => (await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "worker" } })).id;
    /** Over the shared writer of every edit, as this person. */
    const edit = async (who: Person, data: object) => {
      const { updateAgentWithHistory } = await import("../../company/agent-update");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      return runWithTenant(seed.tenantId, async () => updateAgentWithHistory({ tenantId: seed.tenantId, companyId: seed.companyId, agentId: await agentId(),
        actor: who.userId, data, kind: "update", toolActor: { role: "ADMIN" } }));
    };
    const owner = async (pipelineId: string) => {
      const run = (await tick(pipelineId))!;
      await over(run.id);
      return run.ownerUserId;
    };

    it.each([["instructions", { systemPrompt: "do something else" }], ["model", { model: "claude-haiku-5-5" }], ["settings", { maxTokens: 77 }]])(
      "other %s by a colleague end the session at the next run, until the owner saves again", async (_what, data) => {
        const pipelineId = await schedule(ada);
        const [session] = await live(pipelineId);
        expect(await owner(pipelineId)).toBe(ada.userId);
        await edit(bo, data);
        expect(await owner(pipelineId)).toBeNull();
        expect(await live(pipelineId)).toEqual([]);
        expect(await why(session.id)).toMatchObject({ reason: "agent_changed" });
        expect((await http(ada, "PATCH", "/pipelines/" + pipelineId, { steps: [onComputer] })).status).toBe(200);
        expect(await owner(pipelineId)).toBe(ada.userId);
      });

    it("the owner's own edit and rollback keep the session, but take over nothing a colleague changed before", async () => {
      const pipelineId = await schedule(ada);
      const [session] = await live(pipelineId);
      const { version } = await edit(ada, { systemPrompt: "her own words" });
      expect(await owner(pipelineId)).toBe(ada.userId);
      expect((await http(ada, "POST", `/agents/${await agentId()}/rollback`, { targetVersion: version })).status).toBe(200);
      expect(await owner(pipelineId)).toBe(ada.userId);
      expect((await live(pipelineId)).map(s => s.id)).toEqual([session.id]);
      await edit(bo, { systemPrompt: "his words" });
      await edit(ada, { maxTokens: 78 });
      expect(await owner(pipelineId)).toBeNull();
      expect(await why(session.id)).toMatchObject({ reason: "agent_changed" });
    });

    it("the winner of a test, put on the agent by the owner, keeps the session; by a colleague it ends", async () => {
      const pipelineId = await schedule(ada);
      const [session] = await live(pipelineId);
      const promote = async (who: Person, systemPrompt: string) => {
        const { id } = await db.abTest.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, agentId: await agentId(), name: "t", status: "COMPLETED" } });
        const { id: winnerVariantId } = await db.abTestVariant.create({ data: { testId: id, name: "A", config: { systemPrompt } } });
        await db.abTest.update({ where: { id }, data: { winnerVariantId } });
        expect((await http(who, "POST", `/ab-tests/${id}/promote-winner`, {})).status).toBe(200);
      };
      await promote(ada, "her variant");
      expect(await owner(pipelineId)).toBe(ada.userId);
      expect((await live(pipelineId)).map(s => s.id)).toEqual([session.id]);
      await promote(bo, "his variant");
      expect(await owner(pipelineId)).toBeNull();
      expect(await why(session.id)).toMatchObject({ reason: "agent_changed" });
    });

    it("a step that may only ask: allowing it again agrees to the agents as they are now, taking a permission back does not", async () => {
      const { bindSchedule } = await import("../schedule-session");
      const { scopesKey } = await import("../public-pipeline");
      const pipelineId = await schedule(ada, [onServer]);
      const saved = await db.pipeline.update({ where: { id: pipelineId }, data: { config: { [scopesKey]: { [ada.userId]: { write: { apps: ["com.example.notes"] } } } } } });
      const bind = (act: "allow" | "withdraw") => bindSchedule({ tenantId: seed.tenantId, userId: ada.userId }, saved, act);
      await bind("allow");
      const [session] = await live(pipelineId);
      await edit(bo, { maxTokens: 79 });
      await bind("allow");
      expect(await owner(pipelineId)).toBe(ada.userId);
      expect((await live(pipelineId)).map(s => s.id)).toEqual([session.id]);
      await edit(bo, { maxTokens: 80 });
      await bind("withdraw");
      expect(await owner(pipelineId)).toBeNull();
    });

    it("another agent that takes the step, or another name of the company, ends it; an agent no step names does not", async () => {
      const one = await schedule(ada);
      const spare = await db.agent.create({ data: { companyId: seed.companyId, name: "Spare", role: "spare", systemPrompt: "s", tools: [] } });
      expect(await owner(one)).toBe(ada.userId);
      await db.agent.update({ where: { id: spare.id }, data: { systemPrompt: "t" } });
      expect(await owner(one)).toBe(ada.userId);
      const { name } = await db.company.findUniqueOrThrow({ where: { id: seed.companyId } });
      await db.company.update({ where: { id: seed.companyId }, data: { name: "Another name" } });
      expect(await owner(one)).toBeNull();
      await db.company.update({ where: { id: seed.companyId }, data: { name } });
      const two = await schedule(ada);
      const id = await agentId();
      await db.agent.update({ where: { id }, data: { role: "former" } });
      await db.agent.update({ where: { id: spare.id }, data: { role: "worker" } });
      expect(await owner(two)).toBeNull();
      await db.agent.delete({ where: { id: spare.id } });
      await db.agent.update({ where: { id }, data: { role: "worker" } });
    });
  });

  it("a long session, or one with a run given to somebody else, is replaced and the schedule keeps its owner", async () => {
    const pipelineId = await schedule(ada);
    const [first] = await live(pipelineId);
    const one = (await tick(pipelineId))!;
    await db.run.update({ where: { id: one.id }, data: { ownerUserId: bo.userId, status: "CANCELLED", completedAt: new Date() } });
    const two = (await tick(pipelineId))!;
    const [second] = await live(pipelineId);
    expect([two.ownerUserId, second.ownerId, second.id === first.id]).toEqual([ada.userId, ada.userId, false]);
    await over(two.id);
    for (let n = 1; n < 50; n++) await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.work_session', ${second.id}, true)`;
      const { id } = await tx.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId, ownerUserId: ada.userId,
        trigger: "scheduled", status: "PENDING" } });
      await tx.run.update({ where: { id }, data: { status: "CANCELLED", completedAt: new Date() } });
    });
    const three = (await tick(pipelineId))!;
    expect(three.ownerUserId).toBe(ada.userId);
    expect((await live(pipelineId)).map(s => s.id)).not.toContain(second.id);
    expect(await why(second.id)).toMatchObject({ reason: "renewed" });
  });

  it("two ticks at once make one run", async () => {
    const pipelineId = await schedule(ada);
    await Promise.all([tick(pipelineId), tick(pipelineId)]);
    expect(await db.run.count({ where: { pipelineId } })).toBe(1);
  });

  // EK4-04: the runs exist already when their owner loses the seat. Every way that starts one again, over the real routes.
  it("a run that exists: queued, approved later, retried or resumed by a colleague, it needs its owner's seat now", async () => {
    vi.stubEnv("TEAM_SEATS", "true");
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    try {
      const { computerOffers } = await import("../../run/executor-worker");
      const actor = { tenantId: seed.tenantId, userId: ada.userId };
      const boss = { tenantId: seed.tenantId, userId: bo.userId };
      await buyTeam(db, seed.tenantId, 2);
      // People of the tests above would be in line for a seat that gets free.
      const others = await db.user.findMany({ where: { tenantId: seed.tenantId, id: { notIn: [ada.userId, bo.userId] } }, select: { id: true } });
      await moveSeats(boss, ...others.map(o => ["revoke", o.id] as ["revoke", string]));
      await moveSeats(boss, ["assign", ada.userId], ["assign", bo.userId]);
      const why = /has no seat in this team any more/;
      const refused = async (id: string) => {
        await work(id);
        const run = await db.run.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { createdAt: "desc" } } } });
        expect(run).toMatchObject({ status: "FAILED", ownerUserId: ada.userId, trigger: "scheduled" });
        expect(run.steps[0]).toMatchObject({ status: "FAILED", completedAt: expect.any(Date), reasoning: expect.stringMatching(why) });
        expect(await db.executionAssignment.count({ where: { tenantId: seed.tenantId, runId: id } })).toBe(0);
        // A person reads the reason on the run.
        expect(JSON.stringify((await http(bo, "GET", "/runs/" + id)).body)).toMatch(why);
      };
      const queued = (await tick(await schedule(ada)))!;
      const parked = (await tick(await schedule(ada, [{ ...onComputer, config: { ...onComputer.config, needsApproval: true } }])))!;
      const paused = (await tick(await schedule(ada)))!;
      await work(parked.id);
      const approval = await db.approval.findFirstOrThrow({ where: { runId: parked.id, status: "PENDING" } });
      await db.run.update({ where: { id: paused.id }, data: { status: "PAUSED", state: "PAUSED" } });

      await moveSeats(boss, ["revoke", ada.userId]);
      await refused(queued.id);
      expect((await http(bo, "POST", `/approvals/${approval.id}/decide`, { decision: "APPROVED" })).status).toBe(200);
      await refused(parked.id);
      expect((await http(bo, "POST", `/runs/${queued.id}/retry`)).status).toBe(200);
      await refused(queued.id);
      expect((await http(bo, "POST", `/runs/${paused.id}/resume`)).status).toBe(200);
      await refused(paused.id);

      // With the seat back a retry reaches her computer again.
      await moveSeats(boss, ["assign", ada.userId]);
      expect((await http(bo, "POST", `/runs/${queued.id}/retry`)).status).toBe(200);
      const going = work(queued.id);
      expect(await until(async () => (await computerOffers(actor, queued.id))[0])).toMatchObject({ runId: queued.id });
      await over(queued.id);
      await going;

      // Another provider takes a failed run over (/continue): the end of its last try goes there too.
      const { tenantTx } = await import("../../../lib/db");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const { resumeToRunning, revertRunAfterEnqueueFailure } = await import("../../run/resume");
      const { completedAt } = await db.run.findUniqueOrThrow({ where: { id: parked.id } });
      expect(completedAt).toBeInstanceOf(Date);
      const started = await runWithTenant(seed.tenantId, () => tenantTx(tx => resumeToRunning(tx, parked.id, seed.tenantId, { rejectIfAlreadyRunning: true })));
      expect(await db.run.findUniqueOrThrow({ where: { id: parked.id } })).toMatchObject({ status: "RUNNING", completedAt: null });
      // No job could be made: two undoes at once, one of them puts the run back, with the end it had. Another tenant's does nothing.
      const undo = (tenantId: string) => runWithTenant(tenantId, () => tenantTx(tx =>
        revertRunAfterEnqueueFailure(tx, parked.id, tenantId, started.from, started.cleared)));
      expect(await undo(randomUUID())).toBe(false);
      expect((await Promise.all([undo(seed.tenantId), undo(seed.tenantId)])).sort()).toEqual([false, true]);
      expect(await db.run.findUniqueOrThrow({ where: { id: parked.id } })).toMatchObject({ status: "FAILED", state: "FAILED", completedAt });
    } finally {
      vi.stubEnv("TEAM_SEATS", "false");
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
      vi.stubEnv("STEP_APPROVAL_GATE", "false");
    }
  });

  it("switched off: no session, and a run without an owner, as before", async () => {
    const bound = await schedule(ada);
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    expect((await tick(bound))!.ownerUserId).toBeNull();
    const pipelineId = await schedule(ada);
    expect(await sessions(pipelineId)).toEqual([]);
    expect((await http(ada, "GET", "/pipelines/scheduled")).body[0]).not.toHaveProperty("computerRun");
    expect((await tick(pipelineId))!.ownerUserId).toBeNull();
  });
});
