/**
 * BRA-270 — #375 tenant scope of the approval decision on a REAL Postgres, also under the restricted runtime role (`aicos_app`,
 * row-level security) when TEST_RUNTIME_DATABASE_URL is set (db-harness.ts). The earlier unit tests only pinned the SHAPE of the
 * `where`; these prove what the database does with it:
 *
 *   1. another tenant's admin cannot decide, claim or annotate a tenant's approval (404, nothing written, no run movement)
 *   2. a LEGACY approval (tenant_id NULL, the column is nullable) of this tenant's run is still decided and annotated: the scope
 *      goes through the run, not through the nullable column
 *   3. the "other open gate" read (JOB_STATE_DUAL_WRITE on) sees this run's other PENDING approvals, legacy NULL rows included,
 *      and never another tenant's rows
 *
 * Skips unless TEST_DATABASE_URL is set. JOB_STATE_DUAL_WRITE is switched on only inside the cases that need it; the live default
 * (off) and EXACT_ACTION_APPROVAL (off) apply everywhere else.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const enqueueRunMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: (...a: unknown[]) => enqueueRunMock(...a),
  registerSchedule: vi.fn().mockResolvedValue(undefined),
  removeSchedule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
async function invoke(handler: Handler, req: Record<string, unknown>, tenantId: string) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
  let nextErr: { statusCode?: number; message?: string } | undefined;
  await runWithTenant(tenantId, async () => {
    await handler({ body: {}, query: {}, ...req }, res, (e?: unknown) => { nextErr = e as typeof nextErr; });
  });
  return { res, nextErr };
}

d("BRA-270: the approval decision is tenant-scoped on a real database (and under row-level security)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let userId: string;
  let otherUserId: string;
  let decide: Handler;

  const authOf = (s: Seed, uid: string) => ({ tenantId: s.tenantId, userId: uid, role: "ADMIN" });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "tscope");
    other = await seedTenant(db, "tscope-o");
    userId = randomUUID();
    otherUserId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
    await db.user.create({ data: { id: otherUserId, tenantId: other.tenantId, email: `${otherUserId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: other.tenantId, companyId: other.companyId, userId: otherUserId, role: "MEMBER" } });
    const { approvalRouter } = await import("../../modules/approval/router");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
  });
  beforeEach(() => { enqueueRunMock.mockReset(); enqueueRunMock.mockResolvedValue(undefined); });
  afterEach(() => { delete process.env.JOB_STATE_DUAL_WRITE; });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });

  /** A PENDING approval on `runId`; `tenantId: null` is a legacy row written before the column was filled. */
  const approvalOn = (runId: string, tenantId: string | null, extra: Record<string, unknown> = {}) =>
    db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status: "PENDING", description: "gate", ...(tenantId ? { tenantId } : {}), ...extra } });
  const approvalRow = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
  const runStatus = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id } })).status;

  describe("SOH-05: governed questions", () => {
    beforeEach(() => {
      vi.stubEnv("AGENT_QUESTION_LIMIT", "true");
      vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    });
    afterEach(() => vi.unstubAllEnvs());

    async function fixture() {
      const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
      const agent = async () => (await db.agent.create({ data: {
        companyId: seed.companyId, name: randomUUID(), role: "research", systemPrompt: "test",
      } })).id;
      const worker = await agent();
      const second = await agent();
      const step = async (agentId: string, stepIndex: number) => (await db.runStep.create({ data: {
        runId, agentId, stepIndex, name: "delegate:test", status: "RUNNING", reasoning: "fixture",
      } })).id;
      const first = await step(worker, 1);
      const sibling = await step(worker, 2);
      const independent = await step(second, 3);
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const { runWithTenant } = await import("../../lib/tenant-context");
      const ask = (runStepId: string, tenantId = seed.tenantId) => runWithTenant(tenantId, () =>
        executeTool("ask_user", { question: "Which region?" }, {
          tenantId, companyId: seed.companyId, runId, runStepId, hierarchical: "worker",
        }));
      const answer = async (id: string) => {
        const result = await invoke(decide, { params: { id }, auth: authOf(seed, userId),
          body: { decision: "APPROVED", note: "Only Europe" } }, seed.tenantId);
        expect(result.nextErr).toBeUndefined();
        expect(await runStatus(runId)).toBe("RUNNING");
      };
      return { runId, worker, first, sibling, independent, ask, answer, runWithTenant };
    }

    it("binds a mobile answer to its interrupted worker step, never the manager or sibling", async () => {
      const { runId, first, sibling, worker, ask, answer, runWithTenant } = await fixture();
      const result = await ask(first);
      expect(result.status).toBe("PENDING_APPROVAL");
      expect((await approvalRow(result.approvalId!)).metadata).toMatchObject({ questionAgentId: worker, runStepId: first });
      for (const note of [undefined, "   "]) {
        const empty = await invoke(decide, { params: { id: result.approvalId }, auth: authOf(seed, userId),
          body: { decision: "APPROVED", reason: "audit only", note } }, seed.tenantId);
        expect(empty.nextErr?.statusCode).toBe(400);
        expect((await approvalRow(result.approvalId!)).status).toBe("PENDING");
        expect(await runStatus(runId)).toBe("WAITING_APPROVAL");
      }
      await answer(result.approvalId!);
      expect(enqueueRunMock).toHaveBeenCalledTimes(1);
      expect(await db.steeringMessage.count({ where: { runId } })).toBe(0);
      const { buildResumeGuidance } = await import("../../modules/pipeline/hierarchical-runner");
      const resume = (step: string) => runWithTenant(seed.tenantId, () => buildResumeGuidance(runId, seed.tenantId, step));
      expect(await resume(first)).toContain("Only Europe");
      expect(await resume(first)).not.toContain("Call it again");
      expect(await resume(sibling)).not.toContain("Only Europe");
      expect(await resume("manager-step")).not.toContain("Only Europe");
    });

    it("shares three slots across steps of one agent, serializes the last slot and isolates another agent", async () => {
      const { runId, first, sibling, independent, ask, answer } = await fixture();
      for (const id of [first, sibling]) {
        const result = await ask(id);
        expect(result.status).toBe("PENDING_APPROVAL");
        await answer(result.approvalId!);
      }
      const race = await Promise.all([ask(first), ask(sibling)]);
      const winners = race.filter(r => r.status === "PENDING_APPROVAL");
      expect(winners).toHaveLength(1);
      await answer(winners[0].approvalId!);
      expect(await ask(first)).toMatchObject({ status: "FAILED", error: expect.stringContaining("question limit") });
      expect(await db.approval.count({ where: { runId, type: "INPUT" } })).toBe(3);
      expect(await runStatus(runId)).toBe("RUNNING");
      expect((await ask(independent)).status).toBe("PENDING_APPROVAL");
    });

    it("fails closed for missing, foreign or completed steps without pausing the run", async () => {
      const { runId, first, ask } = await fixture();
      expect((await ask(randomUUID())).status).toBe("FAILED");
      expect((await ask(first, other.tenantId)).status).toBe("FAILED");
      await db.runStep.update({ where: { id: first }, data: { status: "COMPLETED" } });
      expect((await ask(first)).status).toBe("FAILED");
      expect(await db.approval.count({ where: { runId } })).toBe(0);
      expect(await runStatus(runId)).toBe("RUNNING");
    });
  });

  describe("1. another tenant's admin", () => {
    it.each([
      ["approve", "APPROVED" as const],
      ["reject", "REJECTED" as const],
    ])("cannot %s a tenant's approval, with or without a note: 404, nothing written, the run does not move", async (_l, decision) => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const ap = await approvalOn(runId, seed.tenantId, { metadata: { keep: 1 } });
      const before = await approvalRow(ap.id);
      for (const body of [{ decision }, { decision, note: "sneaky note", reason: "because" }]) {
        const r = await invoke(decide, { params: { id: ap.id }, body, auth: authOf(other, otherUserId) }, other.tenantId);
        expect(r.nextErr?.statusCode).toBe(404);
      }
      const after = await approvalRow(ap.id);
      expect(after).toEqual(before); // status, decidedBy/At, metadata (no note), consumedAt: untouched
      expect(await runStatus(runId)).toBe("WAITING_APPROVAL");
      expect(enqueueRunMock).not.toHaveBeenCalled();
      expect(await db.activityLog.count({ where: { resourceId: ap.id } })).toBe(0);
      expect(await db.steeringMessage.count({ where: { runId } })).toBe(0);
    });

    it("an INPUT answer note of another tenant never becomes a steering message of the run", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const ap = await approvalOn(runId, seed.tenantId, { type: "INPUT", metadata: { question: "which?" } });
      const r = await invoke(decide, { params: { id: ap.id }, body: { decision: "APPROVED", note: "the red one" }, auth: authOf(other, otherUserId) }, other.tenantId);
      expect(r.nextErr?.statusCode).toBe(404);
      expect(await db.steeringMessage.count({ where: { runId } })).toBe(0);
      expect((await approvalRow(ap.id)).metadata).toEqual({ question: "which?" });
    });

    it("the owner of the run decides it normally right afterwards (the refusals left it decidable)", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const ap = await approvalOn(runId, seed.tenantId);
      const no = await invoke(decide, { params: { id: ap.id }, body: { decision: "APPROVED" }, auth: authOf(other, otherUserId) }, other.tenantId);
      expect(no.nextErr?.statusCode).toBe(404);
      const yes = await invoke(decide, { params: { id: ap.id }, body: { decision: "APPROVED", note: "go" }, auth: authOf(seed, userId) }, seed.tenantId);
      expect(yes.nextErr).toBeUndefined();
      const after = await approvalRow(ap.id);
      expect(after).toMatchObject({ status: "APPROVED", decidedBy: userId });
      expect(after.metadata).toMatchObject({ note: "go" });
    });
  });

  describe("2. a legacy approval (tenant_id NULL) of this tenant's run", () => {
    it("is claimed, annotated and drives the run: the scope goes through the run", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const legacy = await approvalOn(runId, null, { metadata: { gate: "x" } });
      expect((await approvalRow(legacy.id)).tenantId).toBeNull();
      const r = await invoke(decide, { params: { id: legacy.id }, body: { decision: "APPROVED", note: "fine" }, auth: authOf(seed, userId) }, seed.tenantId);
      expect(r.nextErr).toBeUndefined();
      const after = await approvalRow(legacy.id);
      expect(after).toMatchObject({ status: "APPROVED", decidedBy: userId });
      expect(after.metadata).toMatchObject({ gate: "x", note: "fine" });
      expect(await runStatus(runId)).toBe("RUNNING");
      expect(enqueueRunMock).toHaveBeenCalledTimes(1);
    });

    it("another tenant's admin still gets 404 for it", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const legacy = await approvalOn(runId, null);
      const r = await invoke(decide, { params: { id: legacy.id }, body: { decision: "REJECTED" }, auth: authOf(other, otherUserId) }, other.tenantId);
      expect(r.nextErr?.statusCode).toBe(404);
      expect((await approvalRow(legacy.id)).status).toBe("PENDING");
      expect(await runStatus(runId)).toBe("WAITING_APPROVAL");
    });
  });

  describe("3. the other-open-gate read (JOB_STATE_DUAL_WRITE on)", () => {
    it("a second PENDING approval of the run keeps it waiting, also when that one is a legacy NULL row; the last decision starts it once", async () => {
      process.env.JOB_STATE_DUAL_WRITE = "true";
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const first = await approvalOn(runId, seed.tenantId);
      const second = await approvalOn(runId, null); // legacy row: invisible to a tenant_id filter, visible through the run
      const r1 = await invoke(decide, { params: { id: first.id }, body: { decision: "APPROVED" }, auth: authOf(seed, userId) }, seed.tenantId);
      expect(r1.nextErr).toBeUndefined();
      expect(await runStatus(runId)).toBe("WAITING_APPROVAL");
      expect(enqueueRunMock).not.toHaveBeenCalled();
      const r2 = await invoke(decide, { params: { id: second.id }, body: { decision: "APPROVED" }, auth: authOf(seed, userId) }, seed.tenantId);
      expect(r2.nextErr).toBeUndefined();
      expect(await runStatus(runId)).toBe("RUNNING");
      expect(enqueueRunMock).toHaveBeenCalledTimes(1);
    });

    it("another tenant's pending approvals (on its own run) never hold this run's decision back", async () => {
      process.env.JOB_STATE_DUAL_WRITE = "true";
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const otherRun = await seedRun(db, other, "WAITING_APPROVAL");
      await approvalOn(otherRun, other.tenantId);
      const mine = await approvalOn(runId, seed.tenantId);
      const r = await invoke(decide, { params: { id: mine.id }, body: { decision: "APPROVED" }, auth: authOf(seed, userId) }, seed.tenantId);
      expect(r.nextErr).toBeUndefined();
      expect(await runStatus(runId)).toBe("RUNNING");
      expect(enqueueRunMock).toHaveBeenCalledTimes(1);
      expect(await runStatus(otherRun)).toBe("WAITING_APPROVAL");
    });
  });
});
