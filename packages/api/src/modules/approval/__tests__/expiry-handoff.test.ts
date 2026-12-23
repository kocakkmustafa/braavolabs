/**
 * E3/T3 — approval expiry cron HANDOFF branch (plan §2.5 — B6.1). A HANDOFF
 * approval that goes 24h without a decision is REJECTED, but unlike every other
 * approval type the run is LEFT ALONE (stays FAILED) and the ledger is LEFT
 * OPEN — so the operator can still claim the handoff from web/CLI. The generic
 * branch (SPEND/INPUT/EXTERNAL_CONTROL) still cancels the run.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../approval/grant-clock", () => ({ grantClock: async () => new Date() }));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const txTenants = vi.hoisted(() => [] as Array<string | undefined>);
let failRunId: string | null = null;
const approvalFindMany = vi.hoisted(() => vi.fn());
const approvalUpdateMany = vi.hoisted(() => vi.fn());
const runUpdate = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const approvalUpdate = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => {
  const prisma = {
    approval: {
      findMany: (...a: unknown[]) => approvalFindMany(...a),
      updateMany: (...a: unknown[]) => approvalUpdateMany(...a),
      update: async (...a: unknown[]) => { approvalUpdate(...a); return {}; },
    },
    // 02c-3: the cancel is a transitionRun (findFirst + updateMany CAS); adapted onto the same spy.
    run: {
      findMany: async () => [], // BIL-02: no lapsed computer actions
      findFirst: async () => ({ status: "WAITING_APPROVAL" }),
      updateMany: async (a: { where: { id: string }; data: unknown }) => { if (failRunId === a.where.id) throw new Error("boom"); runUpdate({ where: { id: a.where.id }, data: a.data }); return { count: 1 }; },
    },
    activityLog: { create: (...a: unknown[]) => activityLogCreate(...a) },
  };
  return {
    prisma,
    // Mirrors the real tenantTx contract the cron relies on: a tenant context must be bound.
    tenantTx: async (fn: (tx: typeof prisma) => unknown) => {
      const { currentTenantId } = await import("../../../lib/tenant-context");
      txTenants.push(currentTenantId());
      return fn(prisma);
    },
  };
});

import { runApprovalExpiry } from "../expiry-cron";

function staleApproval(id: string, type: string) {
  return {
    id,
    runId: `run-${id}`,
    type,
    run: { pipeline: { company: { tenantId: "tenant-1" } } },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  txTenants.length = 0;
  approvalUpdateMany.mockResolvedValue({ count: 1 }); // wins the race
  runUpdate.mockResolvedValue({});
  activityLogCreate.mockResolvedValue({});
});

describe("expiry cron — HANDOFF branch (B6.1)", () => {
  it("REJECTS a stale HANDOFF approval but does NOT cancel the run", async () => {
    approvalFindMany.mockResolvedValue([staleApproval("a1", "HANDOFF")]);

    await runApprovalExpiry();

    // Approval flipped to REJECTED.
    expect(approvalUpdateMany).toHaveBeenCalledTimes(1);
    expect(approvalUpdateMany.mock.calls[0][0].data.status).toBe("REJECTED");
    // Run was NOT touched — it stays FAILED, the ledger stays OPEN.
    expect(runUpdate).not.toHaveBeenCalled();
    // Auditable: the activity log records the run was left alone.
    expect(activityLogCreate.mock.calls[0][0].data.details).toMatchObject({
      type: "HANDOFF",
      runCancelled: false,
    });
  });

  it("BRA-ADAY-7: every per-approval write runs under that approval's tenant (claim, cancel, log)", async () => {
    approvalFindMany.mockResolvedValue([
      { ...staleApproval("a5", "SPEND"), run: { pipeline: { company: { tenantId: "tenant-A" } } } },
      { ...staleApproval("a6", "HANDOFF"), run: { pipeline: { company: { tenantId: "tenant-B" } } } },
    ]);

    await runApprovalExpiry();

    // ORTA2: claim + cancel + log is ONE tenantTx per approval, bound to that approval's tenant.
    expect(txTenants).toEqual(["tenant-A", "tenant-B"]);
  });

  it("#365 (PR-1b(b)): the claim and the closedBy note of each approval carry THAT approval's own tenant scope (defence in depth, both branches)", async () => {
    approvalFindMany.mockResolvedValue([
      { ...staleApproval("a7", "SPEND"), tenantId: null, run: { pipeline: { company: { id: "co-A", tenantId: "tenant-A" } } } },
      { ...staleApproval("a8", "HANDOFF"), tenantId: null, run: { pipeline: { company: { id: "co-B", tenantId: "tenant-B" } } } },
    ]);

    await runApprovalExpiry();

    const scope = (t: string) => ({ pipeline: { company: { tenantId: t } } });
    const due = approvalFindMany.mock.calls[0][0].where.OR;
    expect(due).toEqual([{ createdAt: { lte: expect.any(Date) } }, { expiresAt: { lte: expect.any(Date) } }]);
    const claim = (id: string, type: string, tenantId: string, workspaceId: string) => ({
      id, type, runId: "run-" + id, tenantId: null, status: "PENDING", OR: due,
      run: {
        pipeline: { company: { id: workspaceId, tenantId } },
        AND: [
          { OR: [{ tenantId }, { tenantId: null }] },
          { OR: [{ workspaceId }, { workspaceId: null }] },
        ],
      },
    });
    expect(approvalUpdateMany.mock.calls.map((c) => c[0].where)).toEqual([
      claim("a7", "SPEND", "tenant-A", "co-A"),
      claim("a8", "HANDOFF", "tenant-B", "co-B"),
    ]);
    expect(approvalUpdate.mock.calls.map((c) => c[0].where)).toEqual([
      { id: "a7", run: scope("tenant-A") },
      { id: "a8", run: scope("tenant-B") },
    ]);
  });

  it("seeks past a full page even when its final transaction fails, then retries on the next tick", async () => {
    const createdAt = new Date(0);
    const first = Array.from({ length: 200 }, (_, i) => ({
      ...staleApproval(String(i).padStart(3, "0"), "SPEND"), createdAt,
    }));
    const tail = { ...staleApproval("200", "SPEND"), createdAt };
    approvalFindMany.mockResolvedValueOnce(first).mockResolvedValueOnce([tail]).mockResolvedValueOnce([first[199]]);
    failRunId = "run-199";
    try {
      await runApprovalExpiry();
    } finally {
      failRunId = null;
    }
    expect(approvalFindMany).toHaveBeenCalledTimes(2);
    const [a, b] = approvalFindMany.mock.calls.map(([query]) => query);
    expect(a.take).toBe(200);
    expect(b).toMatchObject({ take: 200, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      where: { OR: a.where.OR, AND: [{ OR: [
        { createdAt: { gt: createdAt } }, { createdAt, id: { gt: "199" } },
      ] }] },
    });
    expect(runUpdate.mock.calls.at(-1)?.[0].where.id).toBe("run-200");
    await runApprovalExpiry();
    expect(approvalFindMany.mock.calls[2][0].where.AND).toBeUndefined();
    expect(runUpdate.mock.calls.at(-1)?.[0].where.id).toBe("run-199");
  });

  it("ORTA1: a failing approval (3rd, cancel tx throws) is logged and the 4th+ are still processed", async () => {
    approvalFindMany.mockResolvedValue([1, 2, 3, 4, 5].map((n) => staleApproval(`b${n}`, "SPEND")));
    const { logger } = await import("../../../lib/logger");
    failRunId = "run-b3";
    await runApprovalExpiry();
    failRunId = null;
    expect(runUpdate.mock.calls.map((c) => c[0].where.id)).toEqual(["run-b1", "run-b2", "run-b4", "run-b5"]);
    expect(logger.error).toHaveBeenCalledTimes(2); // the failing row + the one-line failure summary
    expect(logger.error).toHaveBeenLastCalledWith({ scanned: 5, rejected: 4, failed: 1 }, "approval.expiry.failed count=1");
    expect(logger.info).toHaveBeenCalledWith({ scanned: 5, rejected: 4, failed: 1 }, "Approval expiry cron tick");
  });

  it("a stale SPEND approval STILL cancels its run (generic branch unchanged)", async () => {
    approvalFindMany.mockResolvedValue([staleApproval("a2", "SPEND")]);

    await runApprovalExpiry();

    expect(runUpdate).toHaveBeenCalledTimes(1);
    expect(runUpdate.mock.calls[0][0].data).toMatchObject({ status: "CANCELLED" });
    expect(activityLogCreate.mock.calls[0][0].data.details).toMatchObject({ runCancelled: true });
  });

  it("mixed batch: HANDOFF left alone, SPEND cancelled — exactly one run.update", async () => {
    approvalFindMany.mockResolvedValue([
      staleApproval("a3", "HANDOFF"),
      staleApproval("a4", "SPEND"),
    ]);

    await runApprovalExpiry();

    expect(approvalUpdateMany).toHaveBeenCalledTimes(2); // both rejected
    expect(runUpdate).toHaveBeenCalledTimes(1); // only the SPEND run cancelled
    expect(runUpdate.mock.calls[0][0].where.id).toBe("run-a4");
  });

  it("lost race (updateMany count 0) → no run touch, no activity log", async () => {
    approvalFindMany.mockResolvedValue([staleApproval("a5", "HANDOFF")]);
    approvalUpdateMany.mockResolvedValue({ count: 0 });

    await runApprovalExpiry();

    expect(runUpdate).not.toHaveBeenCalled();
    expect(activityLogCreate).not.toHaveBeenCalled();
  });
});

const notify = vi.hoisted(() => vi.fn());
const notifyOne = vi.hoisted(() => vi.fn());
vi.mock("../../../services/push", () => ({ notifyTenantUsers: notify, notifyUser: notifyOne }));

describe("DGR-06 expiry push", () => {
  it("is opt-in and does not notify on legacy ticks", async () => {
    vi.stubEnv("APPROVAL_EXPIRY_NOTIFICATIONS", "false");
    try {
      approvalFindMany.mockResolvedValue([staleApproval("a", "INPUT")]);
      await runApprovalExpiry();
      expect(notify).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("only notifies committed winners, in their tenant, and tolerates push failure", async () => {
    vi.stubEnv("APPROVAL_EXPIRY_NOTIFICATIONS", "true");
    try {
      approvalUpdateMany.mockResolvedValueOnce({ count: 0 });
      activityLogCreate.mockRejectedValueOnce(new Error("rollback"));
      approvalFindMany.mockResolvedValue([
        staleApproval("lost", "INPUT"), staleApproval("rollback", "INPUT"),
        { ...staleApproval("ok", "SPEND"), metadata: { input: "private" } },
        { ...staleApproval("other", "HANDOFF"), run: { pipeline: { company: { tenantId: "tenant-2" } } } },
      ]);
      const { currentTenantId } = await import("../../../lib/tenant-context");
      const contexts: unknown[] = [];
      notify.mockImplementation(async () => {
        contexts.push(currentTenantId());
        if (contexts.length === 1) throw new Error("offline");
      });
      await runApprovalExpiry();
      expect(contexts).toEqual(["tenant-1", "tenant-2"]);
      expect(notify.mock.calls.map(([tenant, kind, payload]) => [tenant, kind, payload.data])).toEqual([
        ["tenant-1", "approval", { kind: "approval", id: "ok" }],
        ["tenant-2", "approval", { kind: "approval", id: "other" }],
      ]);
      expect(JSON.stringify(notify.mock.calls)).not.toContain("private");
      expect(activityLogCreate).toHaveBeenCalledTimes(3);
    } finally { vi.unstubAllEnvs(); }
  });

  it("ONY-06 e: a lapsed site question tells only the person it was for, and nobody when it cannot be read", async () => {
    vi.stubEnv("APPROVAL_EXPIRY_NOTIFICATIONS", "true");
    try {
      notify.mockReset();
      const authority = { tenantId: "tenant-1", userId: "user-1", companyId: "company-1", agentId: "agent-1", runId: "run-site", planVersion: 1,
        role: "ADMIN", toolName: "browser.read", origin: "https://example.org", authorizationRevision: "1", policyRevision: "1", mode: "auto",
        baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
      const choice = { duration: "task", surface: "desktop", actionHash: "v1:" + "4".repeat(64), expiresAt: Date.now() };
      const site = (id: string, question: object) => ({ ...staleApproval(id, "INPUT"), metadata: { toolName: "browser.read", scopedPermissionQuestion: question } });
      approvalFindMany.mockResolvedValue([site("site", { authority, choice }), site("damaged", {}),
        site("foreign", { authority: { ...authority, tenantId: "tenant-2", userId: "user-2" }, choice }), staleApproval("real", "INPUT")]);
      await runApprovalExpiry();
      expect(notifyOne.mock.calls.map(([user, kind, payload]) => [user, kind, payload.data])).toEqual([
        ["user-1", "approval", { kind: "approval", id: "site" }]]);
      expect(notify.mock.calls.map(([, , payload]) => payload.data.id)).toEqual(["real"]);
      expect(JSON.stringify(notifyOne.mock.calls)).not.toContain("example.org");
    } finally { vi.unstubAllEnvs(); }
  });
});
