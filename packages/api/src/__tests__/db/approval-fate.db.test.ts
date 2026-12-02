/**
 * BRA-227 PR-0 — CHARACTERISATION of today's approval fate on a REAL Postgres (no behaviour change; test only).
 * Skips unless TEST_DATABASE_URL is set (db-harness.ts). Every `it` that is marked "PINNED (defect)" documents a
 * behaviour the BRA-227 / BRA-250 work removes; the fixing PR flips that one expectation.
 *
 * Live flag values (Yönetim measurement 2026-12-02): JOB_STATE_DUAL_WRITE, EXACT_ACTION_APPROVAL and
 * STEP_APPROVAL_GATE are all UNSET on the live server. Unset means OFF: each reader compares `=== "true"`
 * (run/transition.ts:56-57, approval/exact-action.ts:26-27, pipeline/step-approval.ts:35-36). The live mode
 * (dual write OFF) is therefore the first block of every matrix below.
 *
 * Covered here (real rows, real handlers, real tenantTx; the queue is a spy, a real BullMQ/Redis run is NOT part of
 * this file):
 *   A. /stop followed by a late "approve" (does a CANCELLED run come back to life?)
 *   B. approvals.decided_by is a FOREIGN KEY to users(id): do the "system:*" writers of the expiry cron and of
 *      /continue work on a real database?
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const enqueueRunMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: (...a: unknown[]) => enqueueRunMock(...a) }));

const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
// The real auth middleware binds the tenant for the whole request; the handler is called directly here, so bind it the same way.
async function invoke(handler: Handler, req: Record<string, unknown>, tenantId: string) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
  let nextErr: { statusCode?: number; message?: string } | undefined;
  await runWithTenant(tenantId, async () => {
    await handler({ body: {}, query: {}, ...req }, res, (e?: unknown) => { nextErr = e as typeof nextErr; });
  });
  return { res, nextErr };
}

d("approval fate on a real Postgres (BRA-227 PR-0, characterisation)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let stop: Handler;
  let decide: Handler;
  let runApprovalExpiry: () => Promise<void>;

  const auth = () => ({ tenantId: seed.tenantId, userId, role: "ADMIN" });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "fate");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    const { runRouter } = await import("../../modules/run/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    ({ runApprovalExpiry } = await import("../../modules/approval/expiry-cron"));
    stop = getHandler(runRouter as Router, "post", "/:id/stop");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
  });
  beforeEach(() => { enqueueRunMock.mockReset(); enqueueRunMock.mockResolvedValue(undefined); });
  afterEach(() => { delete process.env.JOB_STATE_DUAL_WRITE; });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  const pendingSpend = (runId: string, extra: Record<string, unknown> = {}) =>
    db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status: "PENDING", description: "gate", tenantId: seed.tenantId, ...extra } });

  describe("A. /stop, then a late approve on the same approval", () => {
    // LIVE MODE FIRST (JOB_STATE_DUAL_WRITE unset = off).
    it("dual write OFF (live) — PINNED (defect): /stop leaves the approval PENDING and a late approve moves the CANCELLED run back to RUNNING and enqueues it", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId);

      const s = await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId);
      expect(s.nextErr).toBeUndefined();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      // The stop did not close the undecided approval:
      expect((await db.approval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("PENDING");

      const dres = await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(dres.nextErr).toBeUndefined();
      const after = await db.run.findUniqueOrThrow({ where: { id: runId } });
      // DEFECT: a cancelled run is alive again and queued.
      expect(after.status).toBe("RUNNING");
      expect(enqueueRunMock).toHaveBeenCalledTimes(1);
    });

    it("dual write ON — the state machine refuses: run stays CANCELLED, nothing is enqueued (the approval is still left PENDING by /stop)", async () => {
      process.env.JOB_STATE_DUAL_WRITE = "true";
      const runId = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      const a = await pendingSpend(runId);
      const s = await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId);
      expect(s.nextErr).toBeUndefined();
      expect((await db.approval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("PENDING");

      await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      const after = await db.run.findUniqueOrThrow({ where: { id: runId } });
      expect(after.status).toBe("CANCELLED");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });
  });

  describe("B. approvals.decided_by is a FK to users(id); the system writers store 'system:*' markers", () => {
    it("the schema really has the FK (catalog read)", async () => {
      const rows = await db.$queryRaw<Array<{ def: string }>>`
        select pg_get_constraintdef(oid) as def from pg_constraint
        where conrelid = 'approvals'::regclass and conname = 'approvals_decided_by_fkey'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].def).toContain("REFERENCES users(id)");
    });

    it("a real user id is accepted; a 'system:*' marker is rejected by the database (FK violation)", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const ok = await pendingSpend(runId);
      await expect(db.approval.update({ where: { id: ok.id }, data: { decidedBy: userId } })).resolves.toBeTruthy();
      for (const marker of ["system:expiry", "system:continue"]) {
        const a = await pendingSpend(runId);
        await expect(db.approval.update({ where: { id: a.id }, data: { status: "REJECTED", decidedBy: marker } })).rejects.toMatchObject({ code: "P2003" });
      }
    });

    it("expiry cron on a 25 h old PENDING approval (BRA-250 FIXED): approval REJECTED, run CANCELLED, decided_by NULL, closer in metadata.closedBy", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId, { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
      await runApprovalExpiry();
      const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
      const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
      // Before BRA-250 the write used decidedBy "system:expiry", the FK rejected it, the transaction rolled back and the
      // approval stayed PENDING (run stayed WAITING_APPROVAL) forever: "expired -> rejected" never happened.
      expect(approval.status).toBe("REJECTED");
      expect(approval.decidedBy).toBeNull();
      expect((approval.metadata as { closedBy?: string }).closedBy).toBe("system:expiry");
      expect(run.status).toBe("CANCELLED");
      const audit = await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, action: "approval.expired", resourceId: a.id } });
      expect(audit).not.toBeNull();
    });

    it.each(["COMPLETED", "FAILED", "RUNNING", "PAUSED", "CANCELLED"] as const)(
      "expiry cron, dual write OFF (live): a stale PENDING SPEND approval on a %s run -> approval REJECTED, the run and its completedAt are NOT touched",
      async (status) => {
        delete process.env.JOB_STATE_DUAL_WRITE;
        const runId = await seedRun(db, seed, status === "CANCELLED" ? "FAILED" : status);
        const finishedAt = new Date("2026-01-02T03:04:05.000Z");
        await db.run.update({ where: { id: runId }, data: { status, completedAt: finishedAt } });
        const a = await pendingSpend(runId, { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
        await runApprovalExpiry();
        const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        expect(approval.status).toBe("REJECTED");
        expect(approval.decidedBy).toBeNull();
        expect((approval.metadata as { closedBy?: string }).closedBy).toBe("system:expiry");
        expect(run.status).toBe(status);
        expect(run.completedAt?.toISOString()).toBe(finishedAt.toISOString());
        const audit = await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, action: "approval.expired", resourceId: a.id } });
        expect((audit?.details as { runCancelled?: boolean }).runCancelled).toBe(false);
      },
    );

    it("expiry cron on a stale HANDOFF approval: approval REJECTED (decided_by NULL), the run is left alone", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "FAILED");
      const a = await db.approval.create({ data: { id: randomUUID(), runId, type: "HANDOFF", status: "PENDING", description: "handoff", tenantId: seed.tenantId, createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
      await runApprovalExpiry();
      const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
      expect(approval.status).toBe("REJECTED");
      expect(approval.decidedBy).toBeNull();
      expect((approval.metadata as { closedBy?: string }).closedBy).toBe("system:expiry");
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("FAILED");
    });

    it("/continue (dual write ON) closes the run's PENDING HANDOFF proposal on a real database: REJECTED, decided_by NULL, closer in metadata.closedBy", async () => {
      process.env.JOB_STATE_DUAL_WRITE = "true";
      const { runRouter } = await import("../../modules/run/router");
      const cont = getHandler(runRouter as Router, "post", "/:id/continue");
      const runId = await seedRun(db, seed, "FAILED", "FAILED");
      const ledger = await db.handoffLedger.create({
        data: { id: randomUUID(), tenantId: seed.tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC", fromModel: "test-model", reason: "MANUAL", status: "OPEN", checkpoint: { messages: [], turn: 0, costSoFarUsd: 0 } },
      });
      const a = await db.approval.create({
        data: { id: randomUUID(), runId, type: "HANDOFF", status: "PENDING", description: "handoff", tenantId: seed.tenantId, metadata: { handoffId: ledger.id } },
      });
      const r = await invoke(cont, { params: { id: runId }, body: { provider: "OLLAMA", baseUrl: "http://127.0.0.1:11434" }, auth: auth() }, seed.tenantId);
      expect(r.nextErr).toBeUndefined();
      const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
      expect(approval.status).toBe("REJECTED");
      expect(approval.decidedBy).toBeNull();
      expect((approval.metadata as { closedBy?: string; handoffId?: string }).closedBy).toBe("system:continue");
      expect((approval.metadata as { handoffId?: string }).handoffId).toBe(ledger.id);
    });

    it("decide on an approval older than its expiresAt is still refused (409) — the late-decide gate does not depend on the cron", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId, { expiresAt: new Date(Date.now() - 1000), nonce: randomUUID(), actionHash: "v1:test-placeholder" });
      const r = await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(r.nextErr?.statusCode).toBe(409);
      expect((await db.approval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("PENDING");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });
  });
});
