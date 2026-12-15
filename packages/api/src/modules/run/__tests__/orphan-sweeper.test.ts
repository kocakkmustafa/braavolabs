/**
 * YENI-49 / BRA-211b: orphaned RUNNING run sweeper.
 * In-memory run rows + the candidate filter evaluated for real; the ownership claim is shared state so two sweepers
 * really race for it. Real-Postgres proof of the claim: `__tests__/db/run-ownership.db.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type R = {
  id: string;
  status: string;
  updatedAt: Date;
  heartbeatAt: Date | null;
  owner: string | null;
  costUsd: number;
  jobBudget: unknown;
  tenantId: string;
};

const h = vi.hoisted(() => ({
  rows: [] as any[],
  recover: vi.fn(),
  enqueue: vi.fn(),
  liveJobs: [] as string[],
  events: [] as any[],
  activity: [] as any[],
  claimLog: [] as string[],
  releases: [] as string[],
}));

vi.mock("../../../lib/db", () => ({
  prisma: {
    run: {
      findMany: async (args: any) => {
        const w = args.where;
        const out = h.rows.filter((r: R) => {
          if (r.status !== w.status) return false;
          if (!(r.updatedAt < w.updatedAt.lt)) return false;
          const hb = w.OR.some((c: any) => ("heartbeatAt" in c && c.heartbeatAt === null ? r.heartbeatAt === null : r.heartbeatAt !== null && r.heartbeatAt < c.heartbeatAt.lt));
          if (!hb) return false;
          const t = w.pipeline.company.tenantId;
          return t === undefined || t === r.tenantId;
        });
        return out.slice(0, args.take).map((r: R) => ({ id: r.id, costUsd: r.costUsd, jobBudget: r.jobBudget, pipeline: { company: { tenantId: r.tenantId } } }));
      },
    },
    activityLog: { create: async (a: any) => { h.activity.push(a.data); return {}; } },
  },
}));
vi.mock("../../../lib/queue", () => ({ runQueue: { getJobs: async () => h.liveJobs.map((runId) => ({ data: { runId } })) } }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: async (_id: string, e: any) => { h.events.push(e); } }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/tenant-context", () => ({
  runWithTenant: (_t: string, fn: () => unknown) => fn(),
  runWithoutTenant: (_n: string, fn: () => unknown) => fn(),
}));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: (...a: unknown[]) => h.enqueue(...a) }));
vi.mock("../crash-recovery", () => ({ recoverCrashedRun: (...a: unknown[]) => h.recover(...a) }));
vi.mock("../transition", () => ({ isJobStateDualWriteEnabled: () => true }));
vi.mock("../run-ownership", () => ({
  ownerStaleMs: () => 60_000,
  newOwnerId: () => `sweeper-${Math.random().toString(16).slice(2)}`,
  // Shared fake of the atomic claim. Worker mode: free, mine, or stale heartbeat wins. Sweeper mode (opts.sweeper): needs a stale
  // heartbeat AND a stale row whoever (or nobody) owns it, takes the row (updated_at = now), NEVER touches heartbeat_at.
  claimRunOwnership: async (runId: string, _t: string, ownerId: string, staleMs: number, opts?: { sweeper?: boolean }) => {
    const r: any = h.rows.find((x: R) => x.id === runId);
    const stale = r.heartbeatAt === null || r.heartbeatAt.getTime() < Date.now() - staleMs;
    if (opts?.sweeper) {
      if (!stale || !(r.updatedAt.getTime() < Date.now() - staleMs)) return false;
      r.owner = ownerId;
      r.updatedAt = new Date(Date.now());
      h.claimLog.push(`${ownerId}:${runId}`);
      return true;
    }
    if (!(r.owner === null || r.owner === ownerId || stale)) return false;
    r.owner = ownerId;
    r.heartbeatAt = new Date();
    h.claimLog.push(`${ownerId}:${runId}`);
    return true;
  },
  releaseRunOwnership: async (runId: string, _t: string, ownerId: string) => {
    const r: any = h.rows.find((x: R) => x.id === runId);
    if (r.owner !== ownerId) return false;
    r.owner = null;
    h.releases.push(runId);
    return true;
  },
}));

import { sweepOrphanedRuns, ORPHAN_SWEEP_BATCH, initOrphanSweeper, stopOrphanSweeper } from "../orphan-sweeper";

const NOW = 10_000_000;
const STALE = 60_000;
const ago = (ms: number) => new Date(NOW - ms);
const mk = (id: string, over: Partial<R> = {}): R => ({
  id, status: "RUNNING", updatedAt: ago(STALE * 3), heartbeatAt: ago(STALE * 3), owner: "DEAD", costUsd: 0.5, jobBudget: null, tenantId: "t1", ...over,
});
const sweep = (extra: Record<string, unknown> = {}) => sweepOrphanedRuns({ now: NOW, staleMs: STALE, dualWrite: true, ...extra });

beforeEach(() => {
  vi.useRealTimers();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  h.rows = [];
  h.liveJobs = [];
  h.events.length = 0;
  h.activity.length = 0;
  h.claimLog.length = 0;
  h.releases.length = 0;
  h.recover.mockReset().mockResolvedValue({ action: "resumed", retryCount: 1 });
  h.enqueue.mockReset().mockResolvedValue("job");
});

describe("orphan sweeper", () => {
  it("stale run (dead owner, stale heartbeat, stale row): taken over, recovered, ONE job queued, ownership given up", async () => {
    h.rows = [mk("r1")];
    const res = await sweep();
    expect(res).toMatchObject({ scanned: 1, requeued: 1, failed: 0, skipped: 0 });
    expect(h.recover).toHaveBeenCalledTimes(1);
    expect(h.recover.mock.calls[0]![1]).toBe("r1");
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.rows[0].owner).toBeNull();
  });

  it("rechecks the queue for a job added after the previous candidate", async () => {
    h.rows = [mk("first"), mk("later")];
    h.enqueue.mockImplementationOnce(async () => { h.liveJobs.push("later"); });
    expect(await sweep()).toMatchObject({ scanned: 2, requeued: 1, skipped: 1 });
    expect(h.recover).toHaveBeenCalledTimes(1);
    expect(h.recover.mock.calls[0]![2].onlyIfOwner).toMatch(/^sweeper-/);
    expect(h.rows[1].owner).toBeNull();
  });

  it("an incomplete queue scan never consumes a retry", async () => {
    h.rows = [mk("r1")];
    h.liveJobs = Array(5_000).fill("other");
    expect(await sweep()).toMatchObject({ requeued: 0, skipped: 1 });
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.rows[0].owner).toBeNull();
  });

  it("leaves the next stale row untouched when another complete scan would not fit", async () => {
    h.rows = [mk("first"), mk("later")];
    h.liveJobs = Array(2_500).fill("other");
    const before = h.rows[1].updatedAt;
    expect(await sweep()).toMatchObject({ requeued: 1, skipped: 1 });
    expect(h.claimLog).toHaveLength(1);
    expect(h.rows[1].updatedAt).toEqual(before);
  });

  it("losing the claim before release prevents a redundant enqueue", async () => {
    h.rows = [mk("r1")];
    h.recover.mockImplementationOnce(async () => {
      h.rows[0].owner = "worker";
      return { action: "resumed", retryCount: 1 };
    });
    expect(await sweep()).toMatchObject({ skipped: 1, requeued: 0 });
    expect(h.rows[0].owner).toBe("worker");
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("heartbeat never written (NULL) + stale row: recovered", async () => {
    h.rows = [mk("r1", { heartbeatAt: null, owner: null })];
    expect((await sweep()).requeued).toBe(1);
  });

  it("fresh heartbeat: never a candidate, never claimed, nothing written", async () => {
    h.rows = [mk("r1", { heartbeatAt: ago(1_000), updatedAt: ago(STALE * 3), owner: "LIVE" })];
    const res = await sweep();
    expect(res.scanned).toBe(0);
    expect(h.claimLog).toEqual([]);
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.rows[0].owner).toBe("LIVE");
  });

  it("below the threshold (stale heartbeat but the row itself was updated recently): untouched", async () => {
    h.rows = [mk("r1", { updatedAt: ago(STALE - 5_000) })];
    expect((await sweep()).scanned).toBe(0);
    expect(h.recover).not.toHaveBeenCalled();
  });

  it("just under the heartbeat threshold: untouched; just over: recovered", async () => {
    h.rows = [mk("r1", { heartbeatAt: ago(STALE - 1) })];
    expect((await sweep()).scanned).toBe(0);
    h.rows = [mk("r1", { heartbeatAt: ago(STALE + 1) })];
    expect((await sweep()).scanned).toBe(1);
  });

  it("a candidate that turned live between the query and the claim (fresh owner): skipped without a write", async () => {
    h.rows = [mk("r1")];
    // the worker comes back to life right after the sweeper's read
    const r = h.rows[0];
    const origFind = (await import("../../../lib/db")).prisma.run.findMany;
    (await import("../../../lib/db")).prisma.run.findMany = (async (a: any) => {
      const out = await origFind(a);
      r.owner = "LIVE";
      r.heartbeatAt = new Date(NOW);
      return out;
    }) as never;
    try {
      const res = await sweep();
      expect(res).toMatchObject({ skipped: 1, requeued: 0 });
      expect(h.recover).not.toHaveBeenCalled();
      expect(r.owner).toBe("LIVE");
    } finally {
      (await import("../../../lib/db")).prisma.run.findMany = origFind;
    }
  });

  it("two sweepers at the same time: exactly ONE recovery and ONE job", async () => {
    h.rows = [mk("r1")];
    const [a, b] = await Promise.all([sweep(), sweep()]);
    expect(a.requeued + b.requeued).toBe(1);
    expect(a.skipped + b.skipped).toBe(1);
    expect(h.recover).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it("retries exhausted: FAILED path, ownership released, audit row + RUN_FAILED event, no job", async () => {
    h.rows = [mk("r1")];
    h.recover.mockResolvedValue({ action: "failed" });
    const res = await sweep();
    expect(res).toMatchObject({ failed: 1, requeued: 0 });
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.activity[0]).toMatchObject({ action: "run.failed", resourceId: "r1", details: { reason: "retries_exhausted" } });
    expect(h.events[0]).toMatchObject({ type: "RUN_FAILED" });
    expect(h.rows[0].owner).toBeNull();
  });

  it("recovery lost its CAS / nothing to do: skipped, ownership released, no job", async () => {
    h.rows = [mk("r1")];
    h.recover.mockResolvedValue({ action: "lost" });
    expect((await sweep()).skipped).toBe(1);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.rows[0].owner).toBeNull();
  });

  it("a run that a live job already carries in the queue is not queued a second time", async () => {
    h.rows = [mk("r1")];
    h.liveJobs = ["r1"];
    const res = await sweep();
    expect(res.requeued).toBe(0);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("r3 flag ON + a live job: deferred BEFORE any retry is spent (recovery never called), ownership released, no job", async () => {
    h.rows = [mk("r1")];
    h.liveJobs = ["r1"];
    const res = await sweep();
    expect(res).toMatchObject({ skipped: 1, requeued: 0, failed: 0 });
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.rows[0].owner).toBeNull();
  });

  it("dual write OFF: a stale run is still recovered (re-queued, no retry counter); heartbeat NOT refreshed", async () => {
    const hb = ago(STALE * 3);
    h.rows = [mk("r1", { heartbeatAt: hb })];
    const res = await sweep({ dualWrite: false });
    expect(res).toMatchObject({ requeued: 1, skipped: 0, failed: 0 });
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.rows[0].owner).toBeNull();
    expect(h.rows[0].heartbeatAt).toEqual(hb);
  });

  it("dual write OFF + a live job already queued: nothing queued twice, heartbeat still stale", async () => {
    const hb = ago(STALE * 3);
    h.rows = [mk("r1", { heartbeatAt: hb })];
    h.liveJobs = ["r1"];
    const res = await sweep({ dualWrite: false });
    expect(res.requeued).toBe(0);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.rows[0].heartbeatAt).toEqual(hb);
  });

  it("two sweepers one after the other (second holds the OLD candidate list): the second cannot claim the run again", async () => {
    h.rows = [mk("r1")];
    expect((await sweep()).requeued).toBe(1);
    const db = await import("../../../lib/db");
    const orig = db.prisma.run.findMany;
    db.prisma.run.findMany = (async () => [{ id: "r1", costUsd: 0.5, jobBudget: null, pipeline: { company: { tenantId: "t1" } } }]) as never;
    h.liveJobs = [];
    try {
      const res = await sweep();
      expect(res).toMatchObject({ requeued: 0, skipped: 1 });
      expect(h.enqueue).toHaveBeenCalledTimes(1);
    } finally {
      db.prisma.run.findMany = orig;
    }
  });

  it("only RUNNING runs are candidates; the batch is capped; one run failing does not stop the rest", async () => {
    h.rows = [mk("p", { status: "PAUSED" }), mk("w", { status: "WAITING_APPROVAL" }), mk("a"), mk("b")];
    h.recover.mockRejectedValueOnce(new Error("boom"));
    const res = await sweep();
    expect(res.scanned).toBe(2);
    expect(res.errors).toBe(1);
    expect(h.rows.find(r => r.id === "a").owner).toBeNull();
    expect(res.requeued).toBe(1);
    expect(ORPHAN_SWEEP_BATCH).toBeGreaterThan(0);
  });

  it("tenant filter narrows the candidate set", async () => {
    h.rows = [mk("a", { tenantId: "t1" }), mk("b", { tenantId: "t2" })];
    expect((await sweep({ tenantId: "t2" })).scanned).toBe(1);
  });

  it("timer: init once, stop clears", () => {
    vi.useFakeTimers();
    initOrphanSweeper();
    initOrphanSweeper();
    expect(vi.getTimerCount()).toBe(1);
    stopOrphanSweeper();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
