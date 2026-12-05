/**
 * BRA-297a (md.31) — periodic Apple re-verification sweeper, unit level (no network, no database).
 * The same rules run against a REAL Postgres in `src/__tests__/db/iap-reverify.db.test.ts`.
 *
 * Rules pinned here:
 *  - MANDATORY: a subscription that Apple renewed BEFORE its end is never closed (any renewal answer keeps it open);
 *  - a right is closed ONLY on an explicit Apple "expired" (with Apple's own expiry already passed) or "revoked";
 *    every uncertain answer (error, 404, 5xx, timeout, paused, contradictory data, wrong id) closes nothing;
 *  - sandbox rows are closing-only: a grant/extension answer for them writes nothing;
 *  - flag OFF (default) = byte-for-byte nothing: no timer, no query, no Apple call;
 *  - dry-run: counts only (no Apple call, no write, no claim);
 *  - output/log carries ONLY buckets (0 | 1-4 | 5-19 | 20-99 | 100+), never an exact count, tenant or id.
 * NOT covered here: real SQL candidate selection, the ledger, row-level security (the .db test).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  mobileSubscription: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  activityLog: { create: vi.fn() },
}));
const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const envMock = vi.hoisted(() => ({
  IAP_REVERIFY_ENABLED: false,
  IAP_REVERIFY_DRY_RUN: true,
  IAP_REVERIFY_BATCH: 50,
  IAP_REVERIFY_INTERVAL_MIN: 60,
  APPLE_ISSUER_ID: "test-placeholder",
  APPLE_KEY_ID: "test-placeholder",
  APPLE_PRIVATE_KEY: "test-placeholder",
  APPLE_BUNDLE_ID: "test-placeholder",
}));
const ledgerMock = vi.hoisted(() => ({ recordEntitlementEvent: vi.fn() }));
const verifyMock = vi.hoisted(() => vi.fn());

vi.mock("../../../../lib/db", () => ({ prisma: prismaMock }));
vi.mock("../../../../lib/logger", () => ({ logger: logMock }));
vi.mock("../../../../config/env", () => ({ env: envMock }));
vi.mock("../../../../lib/redis", () => ({ redis: { set: vi.fn() } }));
vi.mock("../../../../lib/tenant-context", () => ({
  runWithoutTenant: (_n: string, fn: () => unknown) => fn(),
  runWithTenant: (_t: string, fn: () => unknown) => fn(),
}));
vi.mock("../../entitlement-ledger.service", () => ledgerMock);
vi.mock("../apple", () => ({ verifyAppleReceipt: (...a: unknown[]) => verifyMock(...a) }));

import {
  bucketLabel,
  decideReverify,
  initIapReverifySweeper,
  stopIapReverifySweeper,
  sweepIapReverify,
} from "../reverify-sweeper";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const H = 3_600_000;
const row = (over: Record<string, unknown> = {}) => ({
  id: "sub-1",
  tenantId: "tenant-1",
  originalTransactionId: "otx-1",
  productId: "com.braavolabs.individual.monthly",
  status: "active",
  expiresAt: new Date(NOW + H),
  autoRenew: true,
  storeEnvironment: "production" as string | null,
  lastVerifiedAt: new Date(NOW - 10 * H),
  ...over,
});
const apple = (over: Record<string, unknown> = {}) => ({
  originalTransactionId: "otx-1",
  status: "active" as "active" | "in_grace_period" | "expired" | "revoked" | "paused",
  startedAt: new Date(NOW - 30 * 24 * H),
  expiresAt: new Date(NOW + 30 * 24 * H),
  autoRenew: true,
  storeEnvironment: "production" as "production" | "sandbox" | undefined,
  ...over,
});
const decide = (r: ReturnType<typeof row>, v: ReturnType<typeof apple>, sale = "new-sale" as const) =>
  decideReverify({ row: r, verified: v, now: NOW, catalogSale: sale });

describe("bucketLabel", () => {
  it("maps every count to one of the five buckets, edges included", () => {
    const cases: Array<[number, string]> = [[0, "0"], [1, "1-4"], [4, "1-4"], [5, "5-19"], [19, "5-19"], [20, "20-99"], [99, "20-99"], [100, "100+"], [100000, "100+"]];
    for (const [n, label] of cases) expect(bucketLabel(n)).toBe(label);
  });
});

describe("decideReverify — MANDATORY: renewed before the end never closes", () => {
  it("a row ending in 1 h that Apple already renewed (new expiry) stays open: update, never close", () => {
    const d = decide(row({ expiresAt: new Date(NOW + H) }), apple({ expiresAt: new Date(NOW + 31 * 24 * H) }));
    expect(d.action).toBe("update");
  });
  it("a row ending in 1 h that Apple still reports active with the same expiry stays open (no close)", () => {
    const d = decide(row({ expiresAt: new Date(NOW + H) }), apple({ expiresAt: new Date(NOW + H) }));
    expect(d.action).not.toBe("close");
  });
  it("a row that lapsed 10 min ago (renewal in flight) but Apple says active with a new expiry reopens it, never closes", () => {
    const d = decide(row({ expiresAt: new Date(NOW - 10 * 60_000) }), apple());
    expect(d.action).toBe("update");
  });
  it("grace answers keep the right (grace grants)", () => {
    const d = decide(row(), apple({ status: "in_grace_period", expiresAt: new Date(NOW - H) }));
    expect(d.action).not.toBe("close");
  });
});

describe("decideReverify — a right is closed only on an explicit Apple expired/revoked", () => {
  it("Apple revoked closes", () => {
    expect(decide(row(), apple({ status: "revoked" })).action).toBe("close");
  });
  it("Apple expired with Apple's own expiry in the past closes", () => {
    expect(decide(row({ expiresAt: new Date(NOW - 2 * H) }), apple({ status: "expired", expiresAt: new Date(NOW - 2 * H) })).action).toBe("close");
  });
  it("Apple expired but its own expiry is still in the future is contradictory: hold, never close", () => {
    const d = decide(row(), apple({ status: "expired", expiresAt: new Date(NOW + 5 * H) }));
    expect(d.action).toBe("hold");
  });
  it("paused is never produced by Apple: hold", () => {
    expect(decide(row(), apple({ status: "paused" })).action).toBe("hold");
  });
  it("an answer for a different transaction id is never applied", () => {
    expect(decide(row(), apple({ originalTransactionId: "otx-OTHER", status: "revoked" })).action).toBe("hold");
  });
  it("an 'active' answer whose expiry is already past is contradictory: hold (neither extend nor close)", () => {
    expect(decide(row(), apple({ status: "active", expiresAt: new Date(NOW - H) })).action).toBe("hold");
  });
});

describe("decideReverify — sandbox rows are closing-only", () => {
  it("sandbox row + Apple active/renewed: noop-style hold, nothing extended", () => {
    const d = decide(row({ storeEnvironment: "sandbox" }), apple({ expiresAt: new Date(NOW + 31 * 24 * H) }));
    expect(d.action).toBe("hold");
  });
  it("row with unknown environment but Apple says sandbox is treated as sandbox", () => {
    const d = decide(row({ storeEnvironment: null }), apple({ storeEnvironment: "sandbox", expiresAt: new Date(NOW + 31 * 24 * H) }));
    expect(d.action).toBe("hold");
  });
  it("sandbox row + Apple expired closes", () => {
    const d = decide(row({ storeEnvironment: "sandbox", expiresAt: new Date(NOW - 3 * H) }), apple({ status: "expired", expiresAt: new Date(NOW - 3 * H), storeEnvironment: "sandbox" }));
    expect(d.action).toBe("close");
  });
  it("sandbox row + Apple revoked closes", () => {
    expect(decide(row({ storeEnvironment: "sandbox" }), apple({ status: "revoked", storeEnvironment: "sandbox" })).action).toBe("close");
  });
});

describe("decideReverify — manual-review products never get a grant from the sweeper", () => {
  it("manual-review + renewed: hold; manual-review + expired: close", () => {
    expect(decide(row(), apple({ expiresAt: new Date(NOW + 31 * 24 * H) }), "manual-review" as never).action).toBe("hold");
    expect(decide(row({ expiresAt: new Date(NOW - 2 * H) }), apple({ status: "expired", expiresAt: new Date(NOW - 2 * H) }), "manual-review" as never).action).toBe("close");
  });
});

describe("decideReverify — unchanged state is a noop", () => {
  it("same status/expiry/autoRenew: noop", () => {
    const exp = new Date(NOW + 20 * 24 * H);
    expect(decide(row({ expiresAt: exp }), apple({ expiresAt: exp })).action).toBe("noop");
  });
});

describe("flag OFF (default) = nothing at all", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.IAP_REVERIFY_ENABLED = false;
    envMock.IAP_REVERIFY_DRY_RUN = true;
  });

  it("sweep touches no table, no Apple, no ledger and says disabled", async () => {
    const r = await sweepIapReverify({ now: NOW, verify: verifyMock });
    expect(r.enabled).toBe(false);
    expect(prismaMock.mobileSubscription.findMany).not.toHaveBeenCalled();
    expect(prismaMock.mobileSubscription.count).not.toHaveBeenCalled();
    expect(verifyMock).not.toHaveBeenCalled();
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
  });

  it("init schedules no timer and logs nothing when the flag is off", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    initIapReverifySweeper();
    expect(spy).not.toHaveBeenCalled();
    expect(logMock.info).not.toHaveBeenCalled();
    spy.mockRestore();
    stopIapReverifySweeper();
  });
});

describe("dry-run: counts only, nothing else", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.IAP_REVERIFY_ENABLED = true;
    envMock.IAP_REVERIFY_DRY_RUN = true;
  });

  it("no Apple call, no write, no claim; the log carries buckets only", async () => {
    // four categories counted in order: a_lapsed_recent, a_expiring, a_lapsed_old, c_stale
    prismaMock.mobileSubscription.count.mockResolvedValueOnce(7).mockResolvedValueOnce(0).mockResolvedValueOnce(120).mockResolvedValueOnce(1);
    const claim = vi.fn();
    const r = await sweepIapReverify({ now: NOW, verify: verifyMock, claim });
    expect(r.dryRun).toBe(true);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled();
    const logged = JSON.stringify(logMock.info.mock.calls);
    expect(logged).toContain("5-19");
    expect(logged).toContain("100+");
    expect(logged).not.toMatch(/\b120\b|\b7\b/);
  });
});

describe("write mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.IAP_REVERIFY_ENABLED = true;
    envMock.IAP_REVERIFY_DRY_RUN = false;
    ledgerMock.recordEntitlementEvent.mockResolvedValue("INDIVIDUAL");
    prismaMock.mobileSubscription.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row());
    prismaMock.activityLog.create.mockResolvedValue({});
  });
  const only = (cat: number, rows: unknown[]) => {
    prismaMock.mobileSubscription.findMany.mockImplementation(async () => []);
    for (let i = 0; i < 4; i++) prismaMock.mobileSubscription.findMany.mockResolvedValueOnce(i === cat ? rows : []);
  };
  const run = (extra: Record<string, unknown> = {}) =>
    sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined, ...extra });

  it("any provider error closes nothing and writes nothing (error, 404, 5xx all alike)", async () => {
    for (const status of [404, 502, 503, 400]) {
      vi.clearAllMocks();
      ledgerMock.recordEntitlementEvent.mockResolvedValue("INDIVIDUAL");
      only(0, [row({ expiresAt: new Date(NOW - 2 * H) })]);
      verifyMock.mockRejectedValueOnce(Object.assign(new Error(`apple ${status}`), { statusCode: status }));
      const r = await run();
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
      expect(r.providerErrors).toBe(1);
      expect(r.closed).toBe(0);
    }
  });

  it("an unconfigured Apple Server API stops the whole tick before any query", async () => {
    const r = await run({ configured: false });
    expect(prismaMock.mobileSubscription.findMany).not.toHaveBeenCalled();
    expect(verifyMock).not.toHaveBeenCalled();
    expect(r.unconfigured).toBe(true);
  });

  it("three provider failures in a row abort the tick (back-off); the remaining rows are not tried", async () => {
    only(0, [row({ id: "a" }), row({ id: "b" }), row({ id: "c" }), row({ id: "d" }), row({ id: "e" })]);
    verifyMock.mockRejectedValue(Object.assign(new Error("429"), { statusCode: 502 }));
    const r = await run();
    expect(verifyMock).toHaveBeenCalledTimes(3);
    expect(r.aborted).toBe(true);
  });

  it("a row already claimed within its window is skipped without an Apple call", async () => {
    only(0, [row()]);
    const r = await run({ claim: async () => false });
    expect(verifyMock).not.toHaveBeenCalled();
    expect(r.skippedClaimed).toBe(1);
  });

  it("a row changed since it was listed (renewed by /verify meanwhile) is not touched", async () => {
    only(0, [row({ expiresAt: new Date(NOW - 2 * H) })]);
    verifyMock.mockResolvedValueOnce(apple({ status: "revoked" }));
    prismaMock.mobileSubscription.findFirst.mockResolvedValueOnce(row({ expiresAt: new Date(NOW + 30 * 24 * H) }));
    const r = await run();
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    expect(r.skippedChanged).toBe(1);
  });

  it("only the batch size is processed per tick", async () => {
    only(0, Array.from({ length: 8 }, (_, i) => row({ id: `r${i}`, originalTransactionId: `otx-${i}` })));
    verifyMock.mockImplementation(async (id: string) => apple({ originalTransactionId: id, expiresAt: new Date(NOW + 31 * 24 * H) }));
    const r = await run({ batch: 3 });
    expect(verifyMock).toHaveBeenCalledTimes(3);
    expect(r.processed).toBe(3);
  });

  it("the ledger event is written BEFORE the subscription row is closed, stamped with the moment BEFORE the Apple read", async () => {
    only(0, [row({ expiresAt: new Date(NOW - 2 * H) })]);
    prismaMock.mobileSubscription.findFirst.mockResolvedValueOnce(row({ expiresAt: new Date(NOW - 2 * H) }));
    const order: string[] = [];
    let appleAnsweredAt = 0;
    verifyMock.mockImplementationOnce(async () => {
      order.push("apple");
      await new Promise((r) => setTimeout(r, 25)); // Apple takes a while to answer
      appleAnsweredAt = Date.now();
      return apple({ status: "revoked" });
    });
    ledgerMock.recordEntitlementEvent.mockImplementationOnce(async (e: { type: string; sourceTimestamp: Date; sourceEventId: string; planTier: string | null }) => {
      order.push("ledger");
      expect(e.type).toBe("revoke");
      expect(e.planTier).toBeNull();
      expect(e.sourceEventId.startsWith("reverify:")).toBe(true);
      // stamped BEFORE the Apple read started, not when it answered or when we write
      expect(e.sourceTimestamp.getTime()).toBeLessThan(appleAnsweredAt - 20);
      return "FREE";
    });
    prismaMock.mobileSubscription.updateMany.mockImplementationOnce(async () => {
      order.push("row");
      return { count: 1 };
    });
    const r = await run();
    expect(order).toEqual(["apple", "ledger", "row"]);
    expect(r.closed).toBe(1);
  });

  it("the log of a write tick carries buckets only, never an exact count, id or tenant", async () => {
    only(0, Array.from({ length: 6 }, (_, i) => row({ id: `secret-sub-${i}`, tenantId: `secret-tenant-${i}`, originalTransactionId: `otx-${i}` })));
    verifyMock.mockImplementation(async (id: string) => apple({ originalTransactionId: id, expiresAt: new Date(NOW + 31 * 24 * H) }));
    await run();
    const logged = JSON.stringify([logMock.info.mock.calls, logMock.warn.mock.calls, logMock.error.mock.calls]);
    expect(logged).not.toContain("secret-");
    expect(logged).not.toContain("otx-");
    expect(logged).toContain("5-19");
    expect(logged).not.toMatch(/"(?:processed|updated|closed|candidates)":\s*6\b/);
  });
});
