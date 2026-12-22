// SOH-09: processScheduledTick consults the digest gate before quota and run,
// logs the skip, decides an admitted digest again under the lock, and gives its
// run the bounded task budget of that second decision.
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  pipeline: { findUnique: vi.fn(), update: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  run: { count: vi.fn(), create: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
  activityLog: { create: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({ prisma: prismaMock, tenantTx: (fn: (tx: unknown) => unknown) => fn(prismaMock) }));
const claimQuotaMock = vi.hoisted(() => vi.fn());
vi.mock("../../billing/metering", () => ({ claimQuota: claimQuotaMock, incrementMeter: vi.fn(), checkQuota: vi.fn() }));
const queueMock = vi.hoisted(() => ({ add: vi.fn(), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn(), getJobSchedulers: vi.fn() }));
vi.mock("../../../lib/queue", () => ({ runQueue: queueMock, scheduleQueue: queueMock, createWorker: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const redisMock = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock("../../../lib/redis", () => ({ redis: redisMock }));
vi.mock("../../../config/env", () => ({ env: { SCHEDULER_TZ: "UTC" } }));
const admission = vi.hoisted(() => vi.fn());
const locked = vi.hoisted(() => vi.fn());
vi.mock("../digest-limit", () => ({ admitDigest: admission, digestAdmission: locked }));
const lock = vi.hoisted(() => vi.fn());
vi.mock("../digest-lock", () => ({ lockCompanyDigests: lock }));
const notice = vi.hoisted(() => vi.fn());
vi.mock("../digest-skip-notice", () => ({ notifyDigestSkipped: notice }));

import { processScheduledTick } from "../../pipeline/runner";

const job = { name: "scheduled-run", data: { pipelineId: "pipe-1" }, timestamp: 1_000_000, opts: { delay: 60_000 } } as never;
const pipeline = {
  id: "pipe-1", enabled: true, trigger: "SCHEDULED", schedule: "0 8 * * *", companyId: "co-1",
  company: { status: "ACTIVE", tenantId: "tenant-1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  redisMock.set.mockResolvedValue("OK");
  prismaMock.pipeline.findUnique.mockResolvedValue(pipeline);
  prismaMock.pipeline.update.mockResolvedValue({});
  prismaMock.pipeline.findFirst.mockResolvedValue({ id: "pipe-1" });
  prismaMock.$queryRaw.mockResolvedValue([{ id: "pipe-1" }]);
  lock.mockResolvedValue(true);
  notice.mockResolvedValue(undefined);
  prismaMock.activityLog.create.mockResolvedValue({});
  prismaMock.run.findFirst.mockResolvedValue(null);
  prismaMock.run.findUnique.mockResolvedValue({ pipeline: { company: { tenantId: "tenant-1" } } });
  prismaMock.run.create.mockResolvedValue({ id: "run-1" });
  queueMock.add.mockResolvedValue({ id: "job-1" });
  claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
});

describe("scheduled tick with the SOH-09 digest gate", () => {
  it("a skipped digest claims no quota, creates no run and is logged", async () => {
    admission.mockResolvedValue({ kind: "skip", reason: "digest_budget_exhausted", details: { level: "tenant" } });
    await processScheduledTick(job);
    expect(admission).toHaveBeenCalledWith({ tenantId: "tenant-1", companyId: "co-1", pipelineId: "pipe-1" });
    expect(claimQuotaMock).not.toHaveBeenCalled();
    expect(prismaMock.run.create).not.toHaveBeenCalled();
    expect(queueMock.add).not.toHaveBeenCalled();
    const row = prismaMock.activityLog.create.mock.calls.at(-1)?.[0];
    expect(row?.data).toMatchObject({ tenantId: "tenant-1", resourceId: "pipe-1" });
    expect(JSON.stringify(row?.data)).toContain("digest_budget_exhausted");
    expect(lock).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith({ tenantId: "tenant-1", companyId: "co-1", pipelineId: "pipe-1" }, "digest_budget_exhausted");
  });

  it("an admitted digest run carries the bounded job budget, never a run budget (paid tools stay refused)", async () => {
    admission.mockResolvedValue({ kind: "admit", jobBudget: { maxUsd: 5 } });
    locked.mockResolvedValue({ kind: "admit", jobBudget: { maxUsd: 0.2 } });
    await processScheduledTick(job);
    expect(claimQuotaMock).toHaveBeenCalledTimes(1);
    const data = prismaMock.run.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ pipelineId: "pipe-1", trigger: "scheduled", jobBudget: { maxUsd: 0.2 } });
    expect(data).not.toHaveProperty("budgetUsd");
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.$queryRaw.mock.invocationCallOrder[0]);
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(locked.mock.invocationCallOrder[0]);
    expect(notice).not.toHaveBeenCalled();
  });

  it("a digest refused by the decision under the lock claims no quota, creates no run and is logged once", async () => {
    admission.mockResolvedValue({ kind: "admit", jobBudget: null });
    locked.mockResolvedValue({ kind: "skip", reason: "digest_company_cap", details: { admittedToday: 3 } });
    await processScheduledTick(job);
    expect(claimQuotaMock).not.toHaveBeenCalled();
    expect(prismaMock.run.create).not.toHaveBeenCalled();
    expect(queueMock.add).not.toHaveBeenCalled();
    expect(JSON.stringify(prismaMock.activityLog.create.mock.calls)).toContain("digest_company_cap");
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it("a notice that never settles does not hold up the tick", async () => {
    admission.mockResolvedValue({ kind: "skip", reason: "digest_frequency", details: {} });
    notice.mockReturnValue(new Promise(() => undefined));
    await processScheduledTick(job);
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it("a digest that lost its slot under the lock is logged, without a notice", async () => {
    admission.mockResolvedValue({ kind: "admit", jobBudget: null });
    prismaMock.pipeline.findFirst.mockResolvedValue(null);
    await processScheduledTick(job);
    expect(prismaMock.run.create).not.toHaveBeenCalled();
    expect(JSON.stringify(prismaMock.activityLog.create.mock.calls)).toContain("admission_lost");
    expect(notice).not.toHaveBeenCalled();
  });

  it("a digest set that changed while waiting is skipped, never admitted unlocked", async () => {
    admission.mockResolvedValue({ kind: "admit", jobBudget: null });
    lock.mockResolvedValue(false);
    await processScheduledTick(job);
    expect(locked).not.toHaveBeenCalled();
    expect(prismaMock.run.create).not.toHaveBeenCalled();
    expect(JSON.stringify(prismaMock.activityLog.create.mock.calls)).toContain("digest_set_changed");
  });

  it("a non-digest or unbounded digest run is created exactly as before", async () => {
    for (const result of [{ kind: "not-digest" }, { kind: "admit", jobBudget: null }]) {
      vi.clearAllMocks();
      redisMock.set.mockResolvedValue("OK");
      admission.mockResolvedValue(result);
      locked.mockResolvedValue(result);
      lock.mockResolvedValue(true);
      prismaMock.$queryRaw.mockResolvedValue([{ id: "pipe-1" }]);
      prismaMock.run.create.mockResolvedValue({ id: "run-1" });
      claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
      await processScheduledTick({ ...job as object, timestamp: Math.random() * 1e9 } as never);
      expect(prismaMock.run.create.mock.calls[0][0].data).not.toHaveProperty("budgetUsd");
      expect(prismaMock.run.create.mock.calls[0][0].data).not.toHaveProperty("jobBudget");
      expect(lock).toHaveBeenCalledTimes(result.kind === "admit" ? 1 : 0);
    }
  });
});
