/**
 * BRA-230 / ONY-05 — global Stop and agent locks on a REAL Postgres (owner, and the restricted aicos_app role when
 * TEST_RUNTIME_DATABASE_URL is set). Real route stacks (flag gate, permission, handler), real tenantTx, real
 * runGovernanceChecks. Skips unless TEST_DATABASE_URL is set (db-harness.ts).
 *
 * Proves: a global Stop (tenant or company) and an agent lock cancel every stoppable run in scope (open approvals
 * closed), leave runs outside the scope and other tenants untouched, and keep refusing runs in scope at the
 * governance gate until released, which a single-run Stop never does.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn() }));

const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function routeStack(router: Router, method: string, path: string): Handler[] {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack.map((s) => s.handle);
}
// Runs the whole route stack (flag gate, permission, handler) the way Express does, with the tenant bound.
async function call(stack: Handler[], req: Record<string, unknown>, tenantId: string) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
  let err: { statusCode?: number; message?: string } | undefined;
  await runWithTenant(tenantId, async () => {
    for (const h of stack) {
      let advanced = false;
      await h({ body: {}, query: {}, params: {}, ...req }, res, (e?: unknown) => { advanced = !e; if (e) err = e as typeof err; });
      if (!advanced) break;
    }
  });
  return { status: err?.statusCode ?? res.statusCode, body: res.body as Record<string, unknown>, err };
}

d("global Stop and agent locks on a real Postgres (BRA-230 / ONY-05)", () => {
  let db: PrismaClient;
  let A: Seed; let B: Seed;
  let admin: string; let member: string; let outsider: string; let adminB: string;
  let engage: Handler[]; let release: Handler[]; let list: Handler[]; let singleStop: Handler[];
  let writerAgent: string; let salesAgent: string;
  let writerPipe: Seed; let salesPipe: Seed; let secondCompany: Seed;
  let gate: (runId: string, tenantId: string) => Promise<{ allowed: boolean; reason?: string }>;

  const authA = (userId = admin, role = "ADMIN") => ({ tenantId: A.tenantId, userId, role });
  const status = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
  const pipe = async (base: Seed, agentRole: string | null, companyId = base.companyId): Promise<Seed> => {
    const p = await db.pipeline.create({ data: { id: randomUUID(), companyId, name: `P-${agentRole}`, trigger: "MANUAL", steps: (agentRole ? [{ name: "s1", agentRole, order: 0 }] : []) as never } });
    return { ...base, companyId, pipelineId: p.id };
  };
  const user = async (tenantId: string, role: "ADMIN" | "MEMBER", companyId: string | null) => {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role } });
    if (companyId) await db.companyMember.create({ data: { tenantId, companyId, userId: id, role: "MEMBER" } });
    return id;
  };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    A = await seedTenant(db, "ony05a");
    B = await seedTenant(db, "ony05b");
    const co2 = await db.company.create({ data: { id: randomUUID(), tenantId: A.tenantId, name: "Co2", slug: `co2-${A.tenantId.slice(0, 8)}`, status: "ACTIVE" } });
    secondCompany = await pipe(A, null, co2.id);
    admin = await user(A.tenantId, "ADMIN", A.companyId);
    await db.companyMember.create({ data: { tenantId: A.tenantId, companyId: co2.id, userId: admin, role: "MEMBER" } });
    member = await user(A.tenantId, "MEMBER", A.companyId);
    outsider = await user(A.tenantId, "ADMIN", null);
    adminB = await user(B.tenantId, "ADMIN", B.companyId);
    writerAgent = (await db.agent.create({ data: { companyId: A.companyId, name: "Writer", role: "content_creator", systemPrompt: "x" } })).id;
    salesAgent = (await db.agent.create({ data: { companyId: A.companyId, name: "Seller", role: "sales_agent", systemPrompt: "x" } })).id;
    writerPipe = await pipe(A, "content_creator");
    salesPipe = await pipe(A, "sales_agent");
    const { governanceRouter } = await import("../../modules/governance/router");
    const { runRouter } = await import("../../modules/run/router");
    engage = routeStack(governanceRouter as Router, "post", "/scope-stop");
    release = routeStack(governanceRouter as Router, "post", "/scope-stop/release");
    list = routeStack(governanceRouter as Router, "get", "/scope-stop");
    singleStop = routeStack(runRouter as Router, "post", "/:id/stop");
    const { runGovernanceChecks } = await import("../../modules/governance/engine");
    const { runWithTenant } = await import("../../lib/tenant-context");
    gate = (runId, tenantId) => runWithTenant(tenantId, () => runGovernanceChecks(runId, tenantId, 0));
  });
  beforeEach(() => { process.env.GOVERNANCE_SCOPE_STOP = "true"; });
  afterEach(async () => {
    process.env.GOVERNANCE_SCOPE_STOP = "true";
    // Release whatever a test left engaged, so tests stay independent.
    for (const body of [{ scope: "tenant" }, { scope: "company", id: A.companyId }, { scope: "company", id: secondCompany.companyId }, { scope: "agent", id: writerAgent }, { scope: "agent", id: salesAgent }]) {
      await call(release, { auth: authA(), body }, A.tenantId);
    }
    delete process.env.GOVERNANCE_SCOPE_STOP;
  });
  afterAll(async () => {
    await dropTenants(db, [A.tenantId, B.tenantId]);
    await db.$disconnect();
  });

  it("flag OFF: every scope-stop route is 404 and the gate allows", async () => {
    delete process.env.GOVERNANCE_SCOPE_STOP;
    const run = await seedRun(db, A, "RUNNING");
    for (const stack of [engage, list]) {
      expect((await call(stack, { auth: authA(), body: { scope: "tenant" } }, A.tenantId)).status).toBe(404);
    }
    expect((await gate(run, A.tenantId)).allowed).toBe(true);
    expect(await status(run)).toBe("RUNNING");
    // Release is not flag-gated: a latch left from before the flag went off can still be cleared.
    expect((await call(release, { auth: authA(), body: { scope: "tenant" } }, A.tenantId)).status).toBe(200);
  });

  it("company global Stop: cancels every stoppable run of that company, closes approvals, spares other companies, tenants and ended runs; latch refuses later runs until released", async () => {
    const running = await seedRun(db, A, "RUNNING");
    const waiting = await seedRun(db, A, "WAITING_APPROVAL");
    const approval = await db.approval.create({ data: { id: randomUUID(), runId: waiting, type: "SPEND", status: "PENDING", description: "gate", tenantId: A.tenantId } });
    const done = await seedRun(db, A, "COMPLETED");
    const otherCompany = await seedRun(db, secondCompany, "RUNNING");
    const otherTenant = await seedRun(db, B, "RUNNING");

    const r = await call(engage, { auth: authA(), body: { scope: "company", id: A.companyId, reason: "drill" } }, A.tenantId);
    expect(r.status).toBe(200);
    expect(r.body.stopped).toEqual(expect.arrayContaining([running, waiting]));
    expect(r.body.failed).toEqual([]);
    expect(await status(running)).toBe("CANCELLED");
    expect(await status(waiting)).toBe("CANCELLED");
    expect((await db.approval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe("REJECTED");
    expect(await status(done)).toBe("COMPLETED");
    expect(await status(otherCompany)).toBe("RUNNING");
    expect(await status(otherTenant)).toBe("RUNNING");

    // A run started after the fan-out (in scope) is refused before its next step; out of scope is not.
    const late = await seedRun(db, A, "RUNNING");
    expect(await gate(late, A.tenantId)).toMatchObject({ allowed: false, stopType: "hard_stop" });
    expect((await gate(otherCompany, A.tenantId)).allowed).toBe(true);
    expect((await gate(otherTenant, B.tenantId)).allowed).toBe(true);

    const listed = await call(list, { auth: authA(member, "MEMBER") }, A.tenantId);
    expect((listed.body.latches as Array<{ id: string; scope: string }>).map((l) => [l.id, l.scope])).toEqual([[r.body.latchId, "company"]]);
    expect(((await call(list, { auth: { tenantId: B.tenantId, userId: adminB, role: "ADMIN" } }, B.tenantId)).body.latches as unknown[])).toEqual([]);

    const rel = await call(release, { auth: authA(), body: { scope: "company", id: A.companyId } }, A.tenantId);
    expect(rel.body.released).toEqual([r.body.latchId]);
    // A latch refusal is audited as governance.scope_stop, never as a per-run hard_stop, so after release the same
    // run (for example retried) passes again. Cancelled runs stay cancelled.
    expect(await db.activityLog.count({ where: { tenantId: A.tenantId, resourceId: late, action: "governance.scope_stop" } })).toBeGreaterThan(0);
    expect(await db.activityLog.count({ where: { tenantId: A.tenantId, resourceId: late, action: "governance.hard_stop" } })).toBe(0);
    expect((await gate(late, A.tenantId)).allowed).toBe(true);
    expect(await status(running)).toBe("CANCELLED");
  });

  it("ONY-06 e: both stops also end the run a site question's copy on the phone waits on, and no other", async () => {
    const ask = async (question: object) => {
      const run = await seedRun(db, A, "RUNNING");
      const anchorRunId = "pex_" + randomUUID();
      // In the other company, so that the scope stop itself never reaches it.
      await db.run.create({ data: { id: anchorRunId, tenantId: A.tenantId, pipelineId: secondCompany.pipelineId, workspaceId: secondCompany.companyId,
        ownerUserId: admin, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
      const authority = { tenantId: A.tenantId, userId: admin, companyId: A.companyId, agentId: writerAgent, runId: run, planVersion: 1, role: "ADMIN",
        toolName: "browser.read", origin: "https://example.org", authorizationRevision: "1", policyRevision: "1", mode: "auto", baseline: "inherit",
        restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
      const choice = { duration: "task", surface: "phone", actionHash: "v1:" + "4".repeat(64), expiresAt: Date.now() + 600_000 };
      await db.approval.create({ data: { runId: run, tenantId: A.tenantId, type: "INPUT", status: "PENDING", description: "Site permission",
        metadata: { toolName: "browser.read", scopedPermissionQuestion: { authority: { ...authority, ...question }, choice, anchorRunId } } } });
      return { run, anchorRunId };
    };
    const first = await ask({}), second = await ask({}), foreign = await ask({ tenantId: B.tenantId });
    expect((await call(singleStop, { auth: authA(), params: { id: first.run }, body: {} }, A.tenantId)).status).toBe(200);
    expect(await status(first.anchorRunId)).toBe("CANCELLED");
    expect(await status(second.anchorRunId)).toBe("WAITING_APPROVAL");
    expect((await call(engage, { auth: authA(), body: { scope: "company", id: A.companyId } }, A.tenantId)).status).toBe(200);
    expect(await status(second.anchorRunId)).toBe("CANCELLED");
    // A question that names another tenant ends nothing.
    expect(await status(foreign.run)).toBe("CANCELLED");
    expect(await status(foreign.anchorRunId)).toBe("WAITING_APPROVAL");
  });

  it("tenant global Stop: every company of the tenant, never another tenant", async () => {
    const a1 = await seedRun(db, A, "PAUSED");
    const a2 = await seedRun(db, secondCompany, "RUNNING");
    const b1 = await seedRun(db, B, "RUNNING");
    const r = await call(engage, { auth: authA(), body: { scope: "tenant" } }, A.tenantId);
    expect(r.status).toBe(200);
    expect(await status(a1)).toBe("CANCELLED");
    expect(await status(a2)).toBe("CANCELLED");
    expect(await status(b1)).toBe("RUNNING");
    expect((await gate(await seedRun(db, secondCompany, "RUNNING"), A.tenantId)).allowed).toBe(false);
    expect((await gate(b1, B.tenantId)).allowed).toBe(true);
  });

  it("SW-6: a call that belongs to no run is refused while its tenant or its company is stopped, and only then", async () => {
    const { refuseStoppedWork } = await import("../../modules/governance/stopped-work");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const may = (tenantId: string, companyId?: string) => runWithTenant(tenantId, () => refuseStoppedWork({ companyId })).then(() => true, () => false);
    expect(await may(A.tenantId, A.companyId)).toBe(true);
    await call(engage, { auth: authA(), body: { scope: "company", id: A.companyId } }, A.tenantId);
    expect([await may(A.tenantId, A.companyId), await may(A.tenantId, secondCompany.companyId), await may(A.tenantId)]).toEqual([false, true, true]);
    await call(engage, { auth: authA(), body: { scope: "tenant" } }, A.tenantId);
    expect([await may(A.tenantId, secondCompany.companyId), await may(A.tenantId), await may(B.tenantId, B.companyId)]).toEqual([false, false, true]);
    for (const body of [{ scope: "tenant" }, { scope: "company", id: A.companyId }]) await call(release, { auth: authA(), body }, A.tenantId);
    expect(await may(A.tenantId, A.companyId)).toBe(true);
  });

  it("agent lock: cancels only runs that can reach the agent and keeps refusing them; other agents' runs go on", async () => {
    const w = await seedRun(db, writerPipe, "RUNNING");
    const s = await seedRun(db, salesPipe, "RUNNING");
    const r = await call(engage, { auth: authA(), body: { scope: "agent", id: writerAgent } }, A.tenantId);
    expect(r.status).toBe(200);
    expect(r.body.stopped).toEqual([w]);
    expect(await status(w)).toBe("CANCELLED");
    expect(await status(s)).toBe("RUNNING");
    expect(await gate(await seedRun(db, writerPipe, "RUNNING"), A.tenantId)).toMatchObject({ allowed: false, reason: 'Agent "Writer" is locked' });
    expect((await gate(s, A.tenantId)).allowed).toBe(true);
  });

  it("single-run Stop is distinct: it cancels one run and leaves no latch", async () => {
    const one = await seedRun(db, writerPipe, "RUNNING");
    const stopped = await call(singleStop, { auth: authA(), params: { id: one } }, A.tenantId);
    expect(stopped.status).toBe(200);
    expect(await status(one)).toBe("CANCELLED");
    expect((await gate(await seedRun(db, writerPipe, "RUNNING"), A.tenantId)).allowed).toBe(true);
    expect(((await call(list, { auth: authA() }, A.tenantId)).body.latches as unknown[])).toEqual([]);
  });

  it("two engages of one scope are both released by one release; an engage after it stays active", async () => {
    const e1 = await call(engage, { auth: authA(), body: { scope: "agent", id: salesAgent } }, A.tenantId);
    const e2 = await call(engage, { auth: authA(), body: { scope: "agent", id: salesAgent } }, A.tenantId);
    const rel = await call(release, { auth: authA(), body: { scope: "agent", id: salesAgent } }, A.tenantId);
    expect((rel.body.released as string[]).sort()).toEqual([e1.body.latchId, e2.body.latchId].sort());
    const e3 = await call(engage, { auth: authA(), body: { scope: "agent", id: salesAgent } }, A.tenantId);
    expect((await gate(await seedRun(db, salesPipe, "RUNNING"), A.tenantId)).allowed).toBe(false);
    expect((await call(release, { auth: authA(), body: { scope: "agent", id: salesAgent } }, A.tenantId)).body.released).toEqual([e3.body.latchId]);
  });

  it("ONY-05 b: turn, rerun and tick checks follow the latch; one push per refused run and latch", async () => {
    const { scopeStopRefusal } = await import("../../modules/governance/engine");
    const { checkScopeLatchForPipeline } = await import("../../modules/governance/scope-stop");
    const { notifyTenantUsers } = await import("../../services/push");
    const { runRouter } = await import("../../modules/run/router");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const refusal = (id: string, t = A.tenantId) => runWithTenant(t, () => scopeStopRefusal(id, t));
    const tick = (s: Seed) => runWithTenant(s.tenantId, () => checkScopeLatchForPipeline(s.pipelineId, s.tenantId));
    const rerun = routeStack(runRouter as Router, "post", "/steps/:id/rerun");
    vi.mocked(notifyTenantUsers).mockClear();

    expect((await tick(writerPipe)).allowed).toBe(true);
    await call(engage, { auth: authA(), body: { scope: "agent", id: writerAgent } }, A.tenantId);
    const run = await seedRun(db, writerPipe, "RUNNING");
    const other = await seedRun(db, B, "RUNNING");
    const r = await refusal(run);
    expect(r).toMatchObject({ reason: 'Agent "Writer" is locked', runStatus: "RUNNING" });
    await runWithTenant(A.tenantId, () => r!.report());
    await runWithTenant(A.tenantId, () => r!.report());
    expect((await gate(run, A.tenantId)).allowed).toBe(false);
    expect(notifyTenantUsers).toHaveBeenCalledTimes(1);
    // The push reaches the whole team, also people outside the company: no name of an agent in it.
    expect(JSON.stringify(vi.mocked(notifyTenantUsers).mock.calls)).toContain("An agent lock is engaged");
    expect(JSON.stringify(vi.mocked(notifyTenantUsers).mock.calls)).not.toContain("Writer");
    expect(await db.activityLog.count({ where: { tenantId: A.tenantId, resourceId: run, action: "governance.scope_stop" } })).toBe(3);
    expect(await refusal(other, B.tenantId)).toBeNull();
    expect((await tick(writerPipe)).allowed).toBe(false);
    expect((await tick(salesPipe)).allowed).toBe(true);
    expect((await tick(B)).allowed).toBe(true);

    const failed = await seedRun(db, writerPipe, "FAILED");
    const step = await db.runStep.create({ data: { runId: failed, stepIndex: 0, name: "s1", reasoning: "r", input: {} as never, status: "FAILED" } });
    const res = await call(rerun, { auth: authA(), params: { id: step.id } }, A.tenantId);
    expect(res.status).toBe(409);
    expect(res.err?.message).toMatch(/scope_stop_engaged/);
    expect((await db.runStep.findUniqueOrThrow({ where: { id: step.id } })).status).toBe("FAILED");
    expect(notifyTenantUsers).toHaveBeenCalledTimes(1);
    const audit = await db.activityLog.findFirstOrThrow({ where: { tenantId: A.tenantId, resourceId: failed, action: "governance.scope_stop" } });
    expect(audit.details).toMatchObject({ source: "step_rerun", stepId: step.id, userId: authA().userId, pushed: false });
    // The silent rerun audit does not use up that run's one push.
    expect((await gate(failed, A.tenantId)).allowed).toBe(false);
    expect(notifyTenantUsers).toHaveBeenCalledTimes(2);

    await call(release, { auth: authA(), body: { scope: "agent", id: writerAgent } }, A.tenantId);
    expect(await refusal(run)).toBeNull();
    expect((await tick(writerPipe)).allowed).toBe(true);
    // A new latch is a new stop with its own push.
    await call(engage, { auth: authA(), body: { scope: "agent", id: writerAgent } }, A.tenantId);
    const again = await seedRun(db, writerPipe, "RUNNING");
    expect((await gate(again, A.tenantId)).allowed).toBe(false);
    expect(notifyTenantUsers).toHaveBeenCalledTimes(3);
    expect((await gate(run, A.tenantId)).allowed).toBe(false);
    expect(notifyTenantUsers).toHaveBeenCalledTimes(4);
  });

  it("authority: MEMBER is refused, a non-member ADMIN cannot reach a company or agent, another tenant's ids are not found, bad bodies are 400", async () => {
    expect((await call(engage, { auth: authA(member, "MEMBER"), body: { scope: "tenant" } }, A.tenantId)).status).toBe(403);
    expect((await call(engage, { auth: authA(outsider), body: { scope: "company", id: A.companyId } }, A.tenantId)).status).toBe(404);
    expect((await call(engage, { auth: authA(outsider), body: { scope: "agent", id: writerAgent } }, A.tenantId)).status).toBe(404);
    expect((await call(engage, { auth: { tenantId: B.tenantId, userId: adminB, role: "ADMIN" }, body: { scope: "company", id: A.companyId } }, B.tenantId)).status).toBe(404);
    expect((await call(release, { auth: { tenantId: B.tenantId, userId: adminB, role: "ADMIN" }, body: { scope: "agent", id: writerAgent } }, B.tenantId)).status).toBe(404);
    expect((await call(engage, { auth: authA(), body: { scope: "galaxy" } }, A.tenantId)).status).toBe(400);
    expect((await call(engage, { auth: authA(), body: { scope: "tenant", extra: 1 } }, A.tenantId)).status).toBe(400);
    const latchRows = await db.activityLog.count({ where: { tenantId: { in: [A.tenantId, B.tenantId] }, action: { in: ["governance.global_stop", "governance.agent_lock"] }, actor: { in: [member, outsider, adminB] } } });
    expect(latchRows).toBe(0);
  });
});
