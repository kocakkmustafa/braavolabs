/**
 * BRA-297a (md.31) — periodic Apple re-verification sweeper, unit level (no network, no database).
 * The same rules run against a REAL Postgres in `src/__tests__/db/iap-reverify.db.test.ts`.
 *
 * Rules pinned here:
 *  - MANDATORY: a subscription that Apple renewed BEFORE its end is never closed (any renewal answer keeps it open);
 *  - a right is closed ONLY on an explicit Apple "expired" (with Apple's own expiry already passed) or "revoked";
 *    every uncertain answer (error, 404, 5xx, timeout, paused, contradictory data, wrong id) closes nothing;
 *  - sandbox rows are closing-only: a grant/extension answer for them writes nothing;
 *  - the Apple answer must be SIGNED and carry our bundle id and the row's environment, else nothing is applied;
 *  - provider errors are classified: 404 / 400 are permanent per row (own buckets, never cut the tick), only transient ones back off;
 *  - claims are per category and per mode (shadow never uses up a write claim); a failing claim store aborts the tick;
 *  - flag OFF (default) = byte-for-byte nothing: no timer, no query, no Apple call;
 *  - count mode (DRY_RUN=true, SHADOW=false): counts only (no Apple call, no write, no claim);
 *  - shadow mode (DRY_RUN=true, SHADOW=true): asks Apple, decides, logs bucketed would_* counts, writes nothing;
 *  - the sweeper never writes `latestReceipt` (md.36);
 *  - output/log carries ONLY buckets (0 | 1-4 | 5-19 | 20-99 | 100+), never an exact count, tenant or id.
 * BRA-297b (recovery group, event id K3): see reverify-sweeper-297b.test.ts.
 * NOT covered here: real SQL candidate selection, the ledger, row-level security (the .db test).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  mobileSubscription: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  entitlementEvent: { findFirst: vi.fn() },
  activityLog: { create: vi.fn() },
}));
const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const envMock = vi.hoisted(() => ({
  IAP_REVERIFY_ENABLED: false,
  IAP_REVERIFY_DRY_RUN: true,
  IAP_REVERIFY_SHADOW: false,
  IAP_REVERIFY_BATCH: 50,
  IAP_REVERIFY_INTERVAL_MIN: 60,
  APPLE_ISSUER_ID: "test-placeholder",
  APPLE_KEY_ID: "test-placeholder",
  APPLE_PRIVATE_KEY: "test-placeholder",
  APPLE_BUNDLE_ID: "test-placeholder",
}));
const ledgerMock = vi.hoisted(() => ({ recordEntitlementEvent: vi.fn(), reprojectEntitlement: vi.fn() }));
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

import { mapAppleReverify } from "../../entitlement-mapping";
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
  bundleId: "test-placeholder" as string | undefined,
  ...over,
});
const decide = (r: ReturnType<typeof row>, v: ReturnType<typeof apple>, sale = "new-sale" as const) =>
  decideReverify({ row: r, verified: v, now: NOW, catalogSale: sale });

describe("decideReverify — signed answer must carry our bundle id and the row's environment", () => {
  const withBundle = (r: ReturnType<typeof row>, v: ReturnType<typeof apple>) =>
    decideReverify({ row: r, verified: v, now: NOW, catalogSale: "new-sale", expectedBundleId: "test-placeholder" });
  it("a revoked answer for a foreign bundle id is held, never closes", () => {
    expect(withBundle(row(), apple({ status: "revoked", bundleId: "other.app" })).action).toBe("hold");
  });
  it("an answer without a bundle id (unproven) is held, even when it says revoked", () => {
    expect(withBundle(row(), apple({ status: "revoked", bundleId: undefined })).action).toBe("hold");
  });
  it("the matching bundle id lets the same answer close", () => {
    expect(withBundle(row(), apple({ status: "revoked" })).action).toBe("close");
  });
  it("a production row answered by sandbox (or the reverse) is held, never closes", () => {
    expect(withBundle(row({ storeEnvironment: "production" }), apple({ status: "revoked", storeEnvironment: "sandbox" })).action).toBe("hold");
    expect(withBundle(row({ storeEnvironment: "sandbox" }), apple({ status: "revoked", storeEnvironment: "production" })).action).toBe("hold");
  });
  it("billing retry reads as expired in verifyAppleReceipt: with Apple's end passed the right drops (md.36)", () => {
    const end = new Date(NOW - 2 * H);
    expect(withBundle(row({ expiresAt: end }), apple({ status: "expired", expiresAt: end })).action).toBe("close");
  });
});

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
    vi.resetAllMocks();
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

describe("count mode (DRY_RUN=true, SHADOW=false): counts only, nothing else", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    envMock.IAP_REVERIFY_ENABLED = true;
    envMock.IAP_REVERIFY_DRY_RUN = true;
    envMock.IAP_REVERIFY_SHADOW = false;
  });

  it("no Apple call, no write, no claim; the log carries buckets only", async () => {
    // five categories counted in order: a_lapsed_recent, a_expiring, a_lapsed_old, c_stale, d_recovery
    prismaMock.mobileSubscription.count.mockResolvedValueOnce(7).mockResolvedValueOnce(0).mockResolvedValueOnce(120).mockResolvedValueOnce(1).mockResolvedValueOnce(3);
    const claim = vi.fn();
    const r = await sweepIapReverify({ now: NOW, verify: verifyMock, claim });
    expect(r.dryRun).toBe(true);
    expect(r.mode).toBe("count");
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

describe("shadow mode (DRY_RUN=true, SHADOW=true): asks Apple, decides, writes nothing", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    envMock.IAP_REVERIFY_ENABLED = true;
    envMock.IAP_REVERIFY_DRY_RUN = true;
    envMock.IAP_REVERIFY_SHADOW = true;
    prismaMock.mobileSubscription.findMany.mockImplementation(async () => []);
  });
  const runShadow = (rows: unknown[], extra: Record<string, unknown> = {}) => {
    prismaMock.mobileSubscription.findMany.mockResolvedValueOnce(rows);
    return sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined, ...extra });
  };

  it("counts would-close and would-update from real Apple answers, with no database write of any kind", async () => {
    verifyMock
      .mockResolvedValueOnce(apple({ status: "revoked" }))
      .mockResolvedValueOnce(apple({ originalTransactionId: "otx-2", expiresAt: new Date(NOW + 31 * 24 * H) }));
    const r = await runShadow([row({ id: "a", expiresAt: new Date(NOW - 2 * H) }), row({ id: "b", originalTransactionId: "otx-2" })]);
    expect(r.mode).toBe("shadow");
    expect(verifyMock).toHaveBeenCalledTimes(2);
    expect(r.closed).toBe(1);
    expect(r.updated).toBe(1);
    expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.mobileSubscription.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.entitlementEvent.findFirst).not.toHaveBeenCalled();
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    expect(ledgerMock.reprojectEntitlement).not.toHaveBeenCalled();
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled();
  });

  it("the log says would_closed / would_updated (never 'closed'), buckets only", async () => {
    verifyMock.mockResolvedValue(apple({ status: "revoked" }));
    await runShadow(Array.from({ length: 6 }, (_, i) => row({ id: `secret-sub-${i}`, tenantId: `secret-tenant-${i}`, expiresAt: new Date(NOW - 2 * H) })));
    const logged = JSON.stringify(logMock.info.mock.calls);
    expect(logged).toContain("would_closed");
    expect(logged).not.toMatch(/"closed"/);
    expect(logged).not.toContain("secret-");
    expect(logged).toContain("5-19");
  });

  it("uses its own claim namespace, so a shadow run never blocks the later write run", async () => {
    const keys: string[] = [];
    verifyMock.mockResolvedValue(apple({ status: "revoked" }));
    await runShadow([row({ id: "a", expiresAt: new Date(NOW - 2 * H) })], { claim: async (k: string) => (keys.push(k), true) });
    expect(keys).toEqual(["shadow:a_lapsed_recent:a"]);
  });

  it("an unconfigured Apple Server API does nothing in shadow either", async () => {
    const r = await runShadow([row()], { configured: false });
    expect(r.unconfigured).toBe(true);
    expect(verifyMock).not.toHaveBeenCalled();
  });
});

describe("write mode", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    envMock.IAP_REVERIFY_ENABLED = true;
    envMock.IAP_REVERIFY_DRY_RUN = false;
    envMock.IAP_REVERIFY_SHADOW = false;
    prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
    ledgerMock.reprojectEntitlement.mockResolvedValue(undefined);
    ledgerMock.recordEntitlementEvent.mockResolvedValue("INDIVIDUAL");
    prismaMock.mobileSubscription.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row());
    prismaMock.activityLog.create.mockResolvedValue({});
  });
  const only = (cat: number, rows: unknown[]) => {
    prismaMock.mobileSubscription.findMany.mockImplementation(async () => []);
    for (let i = 0; i < 5; i++) prismaMock.mobileSubscription.findMany.mockResolvedValueOnce(i === cat ? rows : []);
  };
  const run = (extra: Record<string, unknown> = {}) =>
    sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined, ...extra });

  it("any provider error closes nothing and writes nothing; each class lands in its own bucket", async () => {
    const cases: Array<[number | undefined, "providerErrors" | "notFound" | "productMismatch"]> = [
      [404, "notFound"],
      [400, "productMismatch"],
      [502, "providerErrors"],
      [503, "providerErrors"],
      [undefined, "providerErrors"], // network / timeout carry no status
    ];
    for (const [status, bucket] of cases) {
      vi.clearAllMocks();
      ledgerMock.recordEntitlementEvent.mockResolvedValue("INDIVIDUAL");
      only(0, [row({ expiresAt: new Date(NOW - 2 * H) })]);
      verifyMock.mockRejectedValueOnce(Object.assign(new Error(`apple ${status}`), status ? { statusCode: status } : {}));
      const r = await run();
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
      expect(r[bucket]).toBe(1);
      expect(r.closed).toBe(0);
      expect(r.processed).toBe(1);
    }
  });

  it("O2: permanent per-row errors (404, 400) never trip the back-off: a later renewed row is still processed", async () => {
    only(0, [row({ id: "a" }), row({ id: "b" }), row({ id: "c" }), row({ id: "d", originalTransactionId: "otx-d" })]);
    verifyMock
      .mockRejectedValueOnce(Object.assign(new Error("404"), { statusCode: 404 }))
      .mockRejectedValueOnce(Object.assign(new Error("400"), { statusCode: 400 }))
      .mockRejectedValueOnce(Object.assign(new Error("404"), { statusCode: 404 }))
      .mockImplementationOnce(async () => apple({ originalTransactionId: "otx-d", expiresAt: new Date(NOW + 31 * 24 * H) }));
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ id: "d", originalTransactionId: "otx-d" }));
    const r = await run();
    expect(verifyMock).toHaveBeenCalledTimes(4);
    expect(r.aborted).toBe(false);
    expect(r.notFound).toBe(2);
    expect(r.productMismatch).toBe(1);
    expect(r.updated).toBe(1);
  });

  it("a success between transient failures resets the back-off counter", async () => {
    only(0, Array.from({ length: 5 }, (_, i) => row({ id: `r${i}`, originalTransactionId: `otx-${i}` })));
    const boom = () => Promise.reject(Object.assign(new Error("5xx"), { statusCode: 503 }));
    verifyMock
      .mockImplementationOnce(boom)
      .mockImplementationOnce(boom)
      .mockImplementationOnce(async (id: string) => apple({ originalTransactionId: id, expiresAt: new Date(NOW + 31 * 24 * H) }))
      .mockImplementationOnce(boom)
      .mockImplementationOnce(boom);
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ id: "r2", originalTransactionId: "otx-2" }));
    const r = await run();
    expect(r.aborted).toBe(false);
    expect(r.providerErrors).toBe(4);
  });

  it("the Apple read is asked with an explicit timeout and signature verification", async () => {
    only(0, [row()]);
    verifyMock.mockResolvedValueOnce(apple({ expiresAt: new Date(NOW + 31 * 24 * H) }));
    await run();
    expect(verifyMock).toHaveBeenCalledWith("otx-1", "com.braavolabs.individual.monthly", { timeoutMs: 10_000, verifySignature: true });
  });

  it("a revoked answer from a foreign bundle id writes nothing (held)", async () => {
    only(0, [row({ expiresAt: new Date(NOW - 2 * H) })]);
    verifyMock.mockResolvedValueOnce(apple({ status: "revoked", bundleId: "other.app" }));
    const r = await run();
    expect(r.held).toBe(1);
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("the row mirror never writes latestReceipt (it stays as it is, NULL by design)", async () => {
    only(0, [row({ expiresAt: new Date(NOW - 2 * H) })]);
    prismaMock.mobileSubscription.findFirst.mockResolvedValueOnce(row({ expiresAt: new Date(NOW - 2 * H) }));
    verifyMock.mockResolvedValueOnce(apple({ status: "revoked" }));
    await run();
    const calls = prismaMock.mobileSubscription.updateMany.mock.calls as Array<[{ data: Record<string, unknown>; where: Record<string, unknown> }]>;
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0][0].data)).not.toContain("latestReceipt");
    // compare-and-set on the state that was listed
    expect(calls[0][0].where).toMatchObject({ id: "sub-1", tenantId: "tenant-1", status: "active" });
    expect(calls[0][0].where).toHaveProperty("expiresAt");
  });

  it("an event that already exists is not recorded again (no ledger duplicate log with the tenant): only a reprojection", async () => {
    only(0, [row({ expiresAt: new Date(NOW - 2 * H) })]);
    prismaMock.mobileSubscription.findFirst.mockResolvedValueOnce(row({ expiresAt: new Date(NOW - 2 * H) }));
    prismaMock.entitlementEvent.findFirst.mockResolvedValueOnce({ id: "evt-1" });
    verifyMock.mockResolvedValueOnce(apple({ status: "revoked" }));
    const r = await run();
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    expect(ledgerMock.reprojectEntitlement).toHaveBeenCalledWith("tenant-1");
    expect(r.closed).toBe(1);
  });

  it("O1: claim keys are per category (never the bare row id) and use the category's cadence", async () => {
    // a_lapsed_recent (daily? no: hourly) and c_stale (daily) for the SAME row id must not share a key
    const keys: Array<[string, number]> = [];
    prismaMock.mobileSubscription.findMany.mockImplementation(async () => []);
    prismaMock.mobileSubscription.findMany
      .mockResolvedValueOnce([row({ id: "same" })])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row({ id: "same" })]);
    verifyMock.mockImplementation(async () => apple({ expiresAt: new Date(NOW + 31 * 24 * H) }));
    await run({ claim: async (k: string, ttl: number) => (keys.push([k, ttl]), true) });
    expect(keys).toHaveLength(2);
    expect(keys[0][0]).not.toBe(keys[1][0]);
    expect(keys[0][0]).toBe("a_lapsed_recent:same");
    expect(keys[1][0]).toBe("c_stale:same");
    expect(keys[0][1]).toBeLessThan(keys[1][1]); // hourly vs daily
  });

  it("pages on past claimed rows: a later row is reached when the whole first page is claimed (Codex P2)", async () => {
    // batch 2 → page size 6. Page 1 = 6 rows already claimed; page 2 = one fresh row that must be processed.
    prismaMock.mobileSubscription.findMany.mockImplementation(async () => []);
    const first = Array.from({ length: 6 }, (_, i) => row({ id: `claimed-${i}`, originalTransactionId: `otx-c${i}` }));
    prismaMock.mobileSubscription.findMany
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce([row({ id: "late", originalTransactionId: "otx-late" })]);
    verifyMock.mockResolvedValueOnce(apple({ originalTransactionId: "otx-late", expiresAt: new Date(NOW + 31 * 24 * H) }));
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ id: "late", originalTransactionId: "otx-late" }));
    const r = await run({ batch: 2, claim: async (k: string) => !k.includes("claimed-") });
    expect(r.skippedClaimed).toBe(6);
    expect(r.processed).toBe(1);
    expect(verifyMock).toHaveBeenCalledWith("otx-late", expect.any(String), expect.any(Object));
    const calls = prismaMock.mobileSubscription.findMany.mock.calls as Array<[{ skip: number; take: number }]>;
    expect(calls[0][0]).toMatchObject({ skip: 0, take: 6 });
    expect(calls[1][0]).toMatchObject({ skip: 6, take: 6 });
  });

  it("paging is bounded: an endless all-claimed category stops after the page limit", async () => {
    const page = Array.from({ length: 6 }, (_, i) => row({ id: `x-${i}`, originalTransactionId: `otx-x${i}` }));
    prismaMock.mobileSubscription.findMany.mockImplementation(async () => page);
    const r = await run({ batch: 2, claim: async () => false });
    expect(verifyMock).not.toHaveBeenCalled();
    // 5 groups (BRA-297b added the recovery group) × at most 10 pages × 6 rows
    expect(prismaMock.mobileSubscription.findMany.mock.calls.length).toBeLessThanOrEqual(50);
    expect(r.skippedClaimed).toBeGreaterThan(6);
  });

  it("a failing claim store aborts the tick before any Apple call and logs no message", async () => {
    only(0, [row()]);
    const r = await run({ claim: async () => { throw new Error("redis secret-host-1 refused"); } });
    expect(r.aborted).toBe(true);
    expect(r.errors).toBe(1);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(JSON.stringify(logMock.error.mock.calls)).not.toContain("secret-host-1");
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
