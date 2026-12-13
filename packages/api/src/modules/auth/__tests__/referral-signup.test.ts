/**
 * BRA-224 — referral credit on sign-up is claimed with ONE compare-and-swap (`updateMany where
 * status = PENDING`); only the caller that changed the row credits anything. In-memory fake of the
 * three tables the helper touches; `updateMany` honestly applies the `where` it is given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Ref = {
  id: string;
  referralCode: string;
  referrerTenantId: string;
  status: string;
  referredTenantId: string | null;
  rewardApplied: boolean;
};

const db = vi.hoisted(() => ({
  referrals: [] as Array<Record<string, unknown>>,
  meters: new Map<string, number>(),
  logs: [] as Array<Record<string, unknown>>,
  upserts: [] as Array<Record<string, unknown>>,
  /** runs after findUnique has returned and before updateMany: models a competing claimer */
  betweenReadAndClaim: null as null | (() => void),
}));

vi.mock("../../../lib/db", () => ({
  prisma: {
    referral: {
      findUnique: async (a: { where: { referralCode: string } }) => {
        const found = (db.referrals as Ref[]).find((r) => r.referralCode === a.where.referralCode);
        const snapshot = found ? { ...found } : null; // a read is a copy, like a database row
        if (db.betweenReadAndClaim) {
          const f = db.betweenReadAndClaim;
          db.betweenReadAndClaim = null;
          await Promise.resolve();
          f();
        }
        return snapshot;
      },
      updateMany: async (a: { where: { id: string; status?: string }; data: Partial<Ref> }) => {
        let count = 0;
        for (const r of db.referrals as Ref[]) {
          if (r.id !== a.where.id) continue;
          if (a.where.status !== undefined && r.status !== a.where.status) continue;
          Object.assign(r, a.data);
          count += 1;
        }
        return { count };
      },
    },
    usageMeter: {
      upsert: async (a: { where: { tenantId_metric_periodStart: { tenantId: string; metric: string } }; update: { value: { increment: number } }; create: { value: number } }) => {
        const k = a.where.tenantId_metric_periodStart;
        db.upserts.push(a as unknown as Record<string, unknown>);
        db.meters.set(k.tenantId, (db.meters.get(k.tenantId) ?? 0) + a.create.value);
        return {};
      },
    },
    activityLog: {
      create: async (a: { data: Record<string, unknown> }) => {
        db.logs.push(a.data);
        return {};
      },
    },
  },
}));

import { applySignupReferral } from "../referral-signup";

const PERIOD = { periodStart: new Date(Date.UTC(2026, 11, 1)), periodEnd: new Date(Date.UTC(2027, 0, 1)) };
const claim = (code: string, newTenantId: string, logSignup = true) =>
  applySignupReferral({ code, newTenantId, ...PERIOD, logSignup });
const refOf = (id = "r1") => (db.referrals as Ref[]).find((r) => r.id === id)!;

beforeEach(() => {
  db.referrals = [
    { id: "r1", referralCode: "CODE-1", referrerTenantId: "referrer", status: "PENDING", referredTenantId: null, rewardApplied: false },
    { id: "r2", referralCode: "CODE-USED", referrerTenantId: "referrer", status: "CONVERTED", referredTenantId: "someone", rewardApplied: true },
  ];
  db.meters = new Map();
  db.logs = [];
  db.upserts = [];
  db.betweenReadAndClaim = null;
});

describe("applySignupReferral", () => {
  it("claims a PENDING code once and credits referrer and new tenant +5 each (register logs for the referrer)", async () => {
    expect(await claim("CODE-1", "new-1")).toBe(true);
    expect(refOf()).toMatchObject({ status: "CONVERTED", referredTenantId: "new-1", rewardApplied: true });
    expect(db.meters.get("referrer")).toBe(5);
    expect(db.meters.get("new-1")).toBe(5);
    expect(db.logs).toEqual([expect.objectContaining({ tenantId: "referrer", action: "referral.signup", details: { referredTenantId: "new-1" } })]);
    // metric, period bucket and increment are what the call sites always wrote
    expect(db.upserts).toHaveLength(2);
    for (const u of db.upserts as Array<{ where: { tenantId_metric_periodStart: { metric: string; periodStart: Date } }; update: unknown; create: { metric: string; periodStart: Date; periodEnd: Date; value: number } }>) {
      expect(u.where.tenantId_metric_periodStart.metric).toBe("bonus_runs");
      expect(u.where.tenantId_metric_periodStart.periodStart).toEqual(PERIOD.periodStart);
      expect(u.update).toEqual({ value: { increment: 5 } });
      expect(u.create).toMatchObject({ metric: "bonus_runs", value: 5, periodStart: PERIOD.periodStart, periodEnd: PERIOD.periodEnd });
    }
  });

  it("the Google path (logSignup false) credits the same but writes no activity log, as before", async () => {
    expect(await claim("CODE-1", "new-1", false)).toBe(true);
    expect(db.meters.get("referrer")).toBe(5);
    expect(db.logs).toEqual([]);
  });

  it("a code that is not PENDING or does not exist credits nothing", async () => {
    expect(await claim("CODE-USED", "new-1")).toBe(false);
    expect(await claim("NO-SUCH-CODE", "new-1")).toBe(false);
    expect(db.meters.size).toBe(0);
    expect(db.logs).toEqual([]);
    expect(refOf("r2")).toMatchObject({ referredTenantId: "someone" });
  });

  it("RACE: two sign-ups read the code as PENDING at the same time: exactly one wins, the referrer is credited once", async () => {
    const results = await Promise.all([claim("CODE-1", "new-A"), claim("CODE-1", "new-B")]);
    expect([...results].sort()).toEqual([false, true]);
    expect(db.meters.get("referrer")).toBe(5); // before the fix: 10
    const winner = refOf().referredTenantId as string;
    expect(["new-A", "new-B"]).toContain(winner);
    const loser = winner === "new-A" ? "new-B" : "new-A";
    expect(db.meters.get(winner)).toBe(5);
    expect(db.meters.get(loser)).toBeUndefined(); // the losing tenant gets nothing and is not recorded
    expect(db.logs).toHaveLength(1);
  });

  it("RACE with a CAS-claiming redeem (#310 shape; main's old redeem writes unconditionally and is closed by #310): its claim lands between this read and this claim: no credit from the sign-up and the redeemer stays recorded", async () => {
    db.betweenReadAndClaim = () => {
      // what POST /referral/redeem's claim does: updateMany where PENDING -> CONVERTED for another tenant
      Object.assign(refOf(), { status: "CONVERTED", referredTenantId: "redeemer" });
    };
    expect(await claim("CODE-1", "new-1")).toBe(false);
    expect(db.meters.size).toBe(0); // the sign-up wrote no meter at all (the redeem credits its own)
    expect(db.logs).toEqual([]);
    expect(refOf()).toMatchObject({ referredTenantId: "redeemer" }); // not overwritten
  });
});
