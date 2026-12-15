/**
 * BRA-297b (Orchestration md.36 c, md.41) — unit level (no network, no database); the same rules run against a REAL
 * Postgres in `src/__tests__/db/iap-reverify.db.test.ts`. Sibling of reverify-sweeper.test.ts (BRA-297a).
 *
 *  - K1/K2: recovery group d_recovery (Apple rows closed as "expired" in the last 60 days, environment not sandbox, unknown = real):
 *    asked once a day, LAST in the order, sharing the tick budget; only a signed, rule-passing Apple "active" writes a renewal,
 *    every other answer (expired, revoked, grace, 400/404, bundle/environment/transaction mismatch) leaves the row untouched;
 *    count/shadow only count (own buckets: candidates, recovered, recovery_held);
 *  - K3: the event id of an autoRenew off → on → off cycle in one period is never the first event's id; a re-delivery stays one
 *    event; ids made before this change are byte-identical (golden values);
 *  - K4: latestReceipt is never touched, the log carries buckets and fixed labels only;
 *  - flags closed (ENABLED=false, DRY_RUN=true, SHADOW=false): nothing changes.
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
import { sweepIapReverify } from "../reverify-sweeper";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const H = 3_600_000;
const DAY = 24 * H;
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
  startedAt: new Date(NOW - 30 * DAY),
  expiresAt: new Date(NOW + 30 * DAY),
  autoRenew: true,
  storeEnvironment: "production" as "production" | "sandbox" | undefined,
  bundleId: "test-placeholder" as string | undefined,
  ...over,
});

// ---------------------------------------------------------------------------------------------------------------------
// (a) K1/K2: recovery of rows closed as "expired" in the last 60 days
// ---------------------------------------------------------------------------------------------------------------------
describe("BRA-297b K1/K2 — recovery group d_recovery", () => {
  const closedRow = (over: Record<string, unknown> = {}) =>
    row({ status: "expired", expiresAt: new Date(NOW - 3 * DAY), storeEnvironment: "production", ...over });
  const REC = 4; // index of d_recovery in the group order

  beforeEach(() => {
    vi.resetAllMocks();
    envMock.IAP_REVERIFY_ENABLED = true;
    envMock.IAP_REVERIFY_DRY_RUN = false;
    envMock.IAP_REVERIFY_SHADOW = false;
    prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
    ledgerMock.reprojectEntitlement.mockResolvedValue(undefined);
    ledgerMock.recordEntitlementEvent.mockResolvedValue("INDIVIDUAL");
    prismaMock.mobileSubscription.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => closedRow());
    prismaMock.activityLog.create.mockResolvedValue({});
    prismaMock.mobileSubscription.findMany.mockImplementation(async () => []);
  });
  const only = (cat: number, rows: unknown[]) => {
    for (let i = 0; i < 5; i++) prismaMock.mobileSubscription.findMany.mockResolvedValueOnce(i === cat ? rows : []);
  };
  const run = (extra: Record<string, unknown> = {}) =>
    sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined, ...extra });
  const renewed = (over: Record<string, unknown> = {}) => apple({ expiresAt: new Date(NOW + 30 * DAY), ...over });
  const nothingWritten = () => {
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    expect(ledgerMock.reprojectEntitlement).not.toHaveBeenCalled();
    expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled();
  };

  it("selection: apple, status expired, ended within 60 days, environment not sandbox (unknown counts as real)", async () => {
    envMock.IAP_REVERIFY_DRY_RUN = true;
    prismaMock.mobileSubscription.count.mockResolvedValue(0);
    await run();
    const calls = prismaMock.mobileSubscription.count.mock.calls as Array<[{ where: Record<string, any> }]>;
    expect(calls).toHaveLength(5);
    const where = calls[REC][0].where;
    expect(where.provider).toBe("apple");
    expect(where.status).toBe("expired");
    expect(where.expiresAt.gte).toEqual(new Date(NOW - 60 * DAY));
    expect(where.expiresAt.lt).toEqual(new Date(NOW));
    // NULL environment must stay in (a plain `not: "sandbox"` would drop it in SQL)
    expect(JSON.stringify(where.OR)).toContain("null");
    expect(JSON.stringify(where.OR)).toContain('"not":"sandbox"');
  });

  it("recovery is asked LAST: it never starves the other groups of the shared tick budget", async () => {
    prismaMock.mobileSubscription.findMany
      .mockResolvedValueOnce([
        row({ id: "recent-1", expiresAt: new Date(NOW - H) }),
        row({ id: "recent-2", originalTransactionId: "otx-2", expiresAt: new Date(NOW - 2 * H) }),
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([closedRow({ id: "closed-1", originalTransactionId: "otx-closed" })]);
    verifyMock.mockImplementation(async (id: string) => apple({ originalTransactionId: id, status: "revoked" }));
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ expiresAt: new Date(NOW - H) }));
    const r = await run({ batch: 2 });
    expect(r.processed).toBe(2);
    expect(verifyMock.mock.calls.map((c) => c[0])).not.toContain("otx-closed");
  });

  it("with budget left, recovery is reached after every other group, once per day per row (own claim key)", async () => {
    const keys: Array<[string, number]> = [];
    prismaMock.mobileSubscription.findMany
      .mockResolvedValueOnce([row({ id: "x" })]) // a_lapsed_recent
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([closedRow({ id: "x" })]); // d_recovery, SAME row id: keys must differ
    verifyMock.mockImplementation(async () => apple({ expiresAt: new Date(NOW + 31 * DAY) }));
    await run({ claim: async (k: string, ttl: number) => (keys.push([k, ttl]), true) });
    expect(keys.map((k) => k[0])).toEqual(["a_lapsed_recent:x", "d_recovery:x"]);
    expect(keys[1][1]).toBe(23 * 3_600);
  });

  it("Apple 'active' + signed + all rules pass: renewal event + row reopened (compare-and-set on the listed state)", async () => {
    only(REC, [closedRow()]);
    verifyMock.mockResolvedValueOnce(renewed());
    const r = await run();
    expect(r.recovered).toBe(1);
    expect(r.closed).toBe(0);
    expect(ledgerMock.recordEntitlementEvent).toHaveBeenCalledTimes(1);
    const ev = ledgerMock.recordEntitlementEvent.mock.calls[0][0] as { type: string; tenantId: string };
    expect(ev.type).toBe("renewal");
    expect(ev.tenantId).toBe("tenant-1");
    const upd = prismaMock.mobileSubscription.updateMany.mock.calls[0][0] as { where: Record<string, unknown>; data: Record<string, unknown> };
    expect(upd.where).toMatchObject({ id: "sub-1", tenantId: "tenant-1", status: "expired" });
    expect(upd.data).toMatchObject({ status: "active" });
    expect(Object.keys(upd.data)).not.toContain("latestReceipt"); // K4
  });

  it("Apple 'expired' or 'revoked' for a closed row: the row is NOT touched (no second revoke event, no lastVerifiedAt bump)", async () => {
    for (const status of ["expired", "revoked"] as const) {
      vi.clearAllMocks();
      only(REC, [closedRow()]);
      verifyMock.mockResolvedValueOnce(apple({ status, expiresAt: new Date(NOW - 3 * DAY) }));
      const r = await run();
      expect(r.recovered, status).toBe(0);
      expect(r.recoveryHeld, status).toBe(0);
      nothingWritten();
    }
  });

  it("anything else (grace, paused, active with a past end) is uncertain: held, row untouched, no right given", async () => {
    const answers = [
      apple({ status: "in_grace_period", expiresAt: new Date(NOW + DAY) }),
      apple({ status: "paused" }),
      apple({ status: "active", expiresAt: new Date(NOW - DAY) }),
    ];
    for (const a of answers) {
      vi.clearAllMocks();
      only(REC, [closedRow()]);
      verifyMock.mockResolvedValueOnce(a);
      const r = await run();
      expect(r.recoveryHeld, a.status).toBe(1);
      expect(r.recovered, a.status).toBe(0);
      nothingWritten();
    }
  });

  it("K2: permanent Apple errors (404, 400), foreign/missing bundle id, other transaction and an environment difference are held, row untouched", async () => {
    const cases: Array<[string, unknown]> = [
      ["404", Object.assign(new Error("404"), { statusCode: 404 })],
      ["400", Object.assign(new Error("400"), { statusCode: 400 })],
      ["foreign bundle", renewed({ bundleId: "other.app" })],
      ["no bundle", renewed({ bundleId: undefined })],
      ["other transaction", renewed({ originalTransactionId: "otx-OTHER" })],
      ["production row answered by sandbox", renewed({ storeEnvironment: "sandbox" })],
    ];
    for (const [label, answer] of cases) {
      vi.clearAllMocks();
      only(REC, [closedRow()]);
      if (answer instanceof Error) verifyMock.mockRejectedValueOnce(answer);
      else verifyMock.mockResolvedValueOnce(answer);
      const r = await run();
      expect(r.recoveryHeld, label).toBe(1);
      expect(r.recovered, label).toBe(0);
      expect(r.aborted, label).toBe(false); // permanent errors never cut the tick
      nothingWritten();
    }
  });

  it("K2: a row of unknown environment that Apple answers as sandbox is held (never granted)", async () => {
    only(REC, [closedRow({ storeEnvironment: null })]);
    verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: "sandbox" }));
    const r = await run();
    expect(r.recoveryHeld).toBe(1);
    nothingWritten();
  });

  it("a transient failure (5xx) writes nothing and only transient failures feed the back-off", async () => {
    only(REC, [closedRow({ id: "a" }), closedRow({ id: "b" }), closedRow({ id: "c" }), closedRow({ id: "d" })]);
    verifyMock.mockRejectedValue(Object.assign(new Error("503"), { statusCode: 503 }));
    const r = await run();
    expect(r.aborted).toBe(true);
    expect(verifyMock).toHaveBeenCalledTimes(3);
    nothingWritten();
  });

  it("a row that changed since it was listed (reopened by /verify meanwhile) is not touched", async () => {
    only(REC, [closedRow()]);
    verifyMock.mockResolvedValueOnce(renewed());
    prismaMock.mobileSubscription.findFirst.mockResolvedValueOnce(closedRow({ status: "active", expiresAt: new Date(NOW + 29 * DAY) }));
    const r = await run();
    expect(r.skippedChanged).toBe(1);
    expect(r.recovered).toBe(0);
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
  });

  it("shadow: Apple is asked and the decision counted (would_recovered); nothing is read for writing or written", async () => {
    envMock.IAP_REVERIFY_DRY_RUN = true;
    envMock.IAP_REVERIFY_SHADOW = true;
    only(REC, [closedRow({ id: "s1" }), closedRow({ id: "s2", originalTransactionId: "otx-2" })]);
    verifyMock
      .mockResolvedValueOnce(renewed())
      .mockResolvedValueOnce(renewed({ originalTransactionId: "otx-2", bundleId: "other.app" }));
    const keys: string[] = [];
    const r = await run({ claim: async (k: string) => (keys.push(k), true) });
    expect(r.mode).toBe("shadow");
    expect(r.recovered).toBe(1);
    expect(r.recoveryHeld).toBe(1);
    expect(keys).toEqual(["shadow:d_recovery:s1", "shadow:d_recovery:s2"]);
    nothingWritten();
    expect(prismaMock.mobileSubscription.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.entitlementEvent.findFirst).not.toHaveBeenCalled();
    const logged = JSON.stringify(logMock.info.mock.calls);
    expect(logged).toContain("would_recovered");
    expect(logged).toContain("recovery_held");
    expect(logged).not.toMatch(/"recovered"/);
  });

  it("the shadow flag does not stop writing; the only lock is the dry run (ENABLED=true, SHADOW=true, DRY_RUN=false writes)", async () => {
    // documented behaviour (reverify-sweeper.ts mode line): DRY_RUN=false decides, SHADOW is ignored then
    envMock.IAP_REVERIFY_ENABLED = true;
    envMock.IAP_REVERIFY_SHADOW = true;
    envMock.IAP_REVERIFY_DRY_RUN = false;
    only(REC, [closedRow()]);
    verifyMock.mockResolvedValueOnce(renewed());
    const r = await run();
    expect(r.mode).toBe("write");
    expect(r.dryRun).toBe(false);
    expect(r.recovered).toBe(1);
    expect(ledgerMock.recordEntitlementEvent).toHaveBeenCalledTimes(1);
    expect(prismaMock.mobileSubscription.updateMany).toHaveBeenCalledTimes(1);
  });

  it("R1: production row + Apple 'active' answered from another environment (other, sandbox) → recovery_held, no ledger event, row as is", async () => {
    for (const env of ["other", "sandbox"]) {
      vi.clearAllMocks();
      only(REC, [closedRow({ storeEnvironment: "production" })]);
      verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: env }));
      const r = await run();
      expect(r.recoveryHeld, env).toBe(1);
      expect(r.recovered, env).toBe(0);
      nothingWritten();
    }
  });

  it("R2: NULL-environment row + Apple 'active' whose environment is not production (other, sandbox, test, unrecognised, missing) → recovery_held, row as is", async () => {
    for (const env of ["other", "sandbox", "test", "Xcode-unknown", undefined]) {
      vi.clearAllMocks();
      only(REC, [closedRow({ storeEnvironment: null })]);
      verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: env }));
      const r = await run();
      expect(r.recoveryHeld, String(env)).toBe(1);
      expect(r.recovered, String(env)).toBe(0);
      nothingWritten();
    }
  });

  it("R2: NULL-environment row + Apple 'active' from production is recovered as before", async () => {
    only(REC, [closedRow({ storeEnvironment: null })]);
    verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: "production" }));
    const r = await run();
    expect(r.recovered).toBe(1);
    expect(ledgerMock.recordEntitlementEvent).toHaveBeenCalledTimes(1);
  });

  it("A1: an answer that is not from production is never enough, whatever the ROW's environment (other/test rows + 'other' answer → recovery_held)", async () => {
    for (const rowEnv of ["other", "test", "production", null]) {
      for (const answerEnv of ["other", "test"]) {
        vi.clearAllMocks();
        only(REC, [closedRow({ storeEnvironment: rowEnv })]);
        verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: answerEnv }));
        const r = await run();
        expect(r.recovered, `${rowEnv}/${answerEnv}`).toBe(0);
        expect(r.recoveryHeld, `${rowEnv}/${answerEnv}`).toBe(1);
        nothingWritten();
      }
    }
  });

  it("A1: production row or unknown row + production answer is recovered as before", async () => {
    for (const rowEnv of ["production", null]) {
      vi.clearAllMocks();
      only(REC, [closedRow({ storeEnvironment: rowEnv })]);
      verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: "production" }));
      const r = await run();
      expect(r.recovered, String(rowEnv)).toBe(1);
    }
  });

  it("A1: decideReverify and the other groups are unchanged: an 'other' row answered 'other' still updates in a lapsed group", async () => {
    prismaMock.mobileSubscription.findMany.mockResolvedValueOnce([row({ storeEnvironment: "other", expiresAt: new Date(NOW - H) })]);
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ storeEnvironment: "other", expiresAt: new Date(NOW - H) }));
    verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: "other" }));
    const r = await run();
    expect(r.updated).toBe(1);
    expect(r.held).toBe(0);
  });

  it("V2: production row + answer WITHOUT an environment, or from sandbox → recovery_held, nothing written (never 'recover')", async () => {
    for (const answerEnv of [undefined, "sandbox"]) {
      vi.clearAllMocks();
      only(REC, [closedRow({ storeEnvironment: "production" })]);
      verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: answerEnv }));
      const r = await run();
      expect(r.recoveryHeld, String(answerEnv)).toBe(1);
      expect(r.recovered, String(answerEnv)).toBe(0);
      nothingWritten();
    }
  });

  it("A2: a recovery decision 'hold' lands in recovery_held, never in held or unchanged (environment-mismatched 'expired' answer)", async () => {
    only(REC, [closedRow({ storeEnvironment: "production" })]);
    verifyMock.mockResolvedValueOnce(apple({ status: "expired", expiresAt: new Date(NOW - 3 * DAY), storeEnvironment: "sandbox" }));
    const r = await run();
    expect(r.recoveryHeld).toBe(1);
    expect(r.held).toBe(0);
    expect(r.unchanged).toBe(0);
    nothingWritten();
  });

  it("R2: the stricter rule is recovery-only: an open row of unknown environment answered 'active' without environment still updates", async () => {
    prismaMock.mobileSubscription.findMany.mockResolvedValueOnce([row({ storeEnvironment: null, expiresAt: new Date(NOW - H) })]);
    prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ storeEnvironment: null, expiresAt: new Date(NOW - H) }));
    verifyMock.mockResolvedValueOnce(renewed({ storeEnvironment: undefined }));
    const r = await run();
    expect(r.updated).toBe(1);
  });

  it("K4: the log carries buckets and fixed labels only (no id, tenant, e-mail, receipt, token)", async () => {
    only(
      REC,
      Array.from({ length: 6 }, (_, i) => closedRow({ id: `secret-sub-${i}`, tenantId: `secret-tenant-${i}`, originalTransactionId: `otx-${i}` })),
    );
    verifyMock.mockImplementation(async (id: string) => renewed({ originalTransactionId: id }));
    await run({ batch: 200 });
    const logged = JSON.stringify([logMock.info.mock.calls, logMock.warn.mock.calls, logMock.error.mock.calls, logMock.debug.mock.calls]);
    expect(logged).not.toContain("secret-");
    expect(logged).not.toContain("otx-");
    expect(logged).toContain("d_recovery");
    expect(logged).toContain("recovery_held");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (b) K3: event id of an autoRenew off → on → off cycle
// ---------------------------------------------------------------------------------------------------------------------
describe("BRA-297b K3 — reverify event id", () => {
  const verified = (status: "active" | "in_grace_period" | "revoked", autoRenew: boolean) => ({
    originalTransactionId: "otx-golden",
    status,
    startedAt: new Date(0),
    expiresAt: new Date(1_800_000_000_000),
    autoRenew,
  });
  const idOf = (v: ReturnType<typeof verified>, supersedes?: string) =>
    mapAppleReverify(v, "CREATOR", new Date(1), supersedes).sourceEventId;

  it("ids made before this change are byte-identical (golden values): no clash and no double write against old rows", () => {
    expect(idOf(verified("active", true))).toBe("reverify:835d2aecf9da0fd25fef1ace039ed60f212a6eef11aa65a64ea8db99e82fb4c9");
    expect(idOf(verified("active", false))).toBe("reverify:519342f61d662e948cb08dede7f12c0ac2d03ce12a8e88ef5fb445990df6c384");
    expect(idOf(verified("revoked", false))).toBe("reverify:1d19c9af462ed019d51c44c5a481dcb776a8cd9bcc952ca67ef93ad8c8fe0dfb");
    expect(idOf(verified("in_grace_period", true))).toBe("reverify:b9a595cdb848d5b9df3c22225c1c1f8e5c44595f5dcc5328ef4e7db7634d09fd");
  });

  it("a superseding id differs from the plain id, is deterministic, and depends on what it supersedes", () => {
    const plain = idOf(verified("active", false));
    const a = idOf(verified("active", false), "reverify:AAA");
    const b = idOf(verified("active", false), "reverify:BBB");
    expect(a).not.toBe(plain);
    expect(a).toBe(idOf(verified("active", false), "reverify:AAA")); // re-delivery = same id
    expect(a).not.toBe(b);
    expect(a.startsWith("reverify:")).toBe(true);
  });

  describe("sweeper write path", () => {
    const END = new Date(NOW + H);
    beforeEach(() => {
      vi.resetAllMocks();
      envMock.IAP_REVERIFY_ENABLED = true;
      envMock.IAP_REVERIFY_DRY_RUN = false;
      envMock.IAP_REVERIFY_SHADOW = false;
      ledgerMock.reprojectEntitlement.mockResolvedValue(undefined);
      ledgerMock.recordEntitlementEvent.mockResolvedValue("INDIVIDUAL");
      prismaMock.mobileSubscription.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.activityLog.create.mockResolvedValue({});
      prismaMock.mobileSubscription.findMany.mockImplementation(async () => []);
    });
    // listed state: autoRenew ON; Apple says OFF (the third event of the cycle: the first one already used the plain id)
    const go = async () => {
      prismaMock.mobileSubscription.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ expiresAt: END, autoRenew: true })]);
      prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ expiresAt: END, autoRenew: true }));
      verifyMock.mockResolvedValueOnce(apple({ expiresAt: END, autoRenew: false }));
      return sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined });
    };
    const offState = { id: "evt-off", sourceEventId: "x", type: "renewal", planTier: "CREATOR", expiresAt: END, autoRenew: false, sourceTimestamp: new Date(1) };
    const onState = { ...offState, id: "evt-on", sourceEventId: "reverify:ON-EVENT", autoRenew: true };
    const plainId = () => mapAppleReverify(apple({ expiresAt: END, autoRenew: false }), "CREATOR", new Date()).sourceEventId;

    it("plain id already in the ledger but the latest event is the opposite state: a NEW event with the superseding id", async () => {
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" }) // the plain id exists (the first "off" event)
        .mockResolvedValueOnce(onState) // latest of the stream: "on"
        .mockResolvedValueOnce(null); // superseding id not there yet
      const r = await go();
      expect(r.updated).toBe(1);
      expect(ledgerMock.recordEntitlementEvent).toHaveBeenCalledTimes(1);
      const ev = ledgerMock.recordEntitlementEvent.mock.calls[0][0] as { sourceEventId: string; autoRenew: boolean };
      expect(ev.autoRenew).toBe(false);
      expect(ev.sourceEventId).not.toBe(plainId());
      expect(ev.sourceEventId).toBe(
        mapAppleReverify(apple({ expiresAt: END, autoRenew: false }), "CREATOR", new Date(), "reverify:ON-EVENT").sourceEventId,
      );
      // every ledger read is the row's own tenant
      for (const [arg] of prismaMock.entitlementEvent.findFirst.mock.calls as Array<[{ where: { tenantId: string } }]>) {
        expect(arg.where.tenantId).toBe("tenant-1");
      }
    });

    it("re-delivery of that same change (latest event already carries the state) is NOT written again: reprojection only", async () => {
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce({ ...offState, id: "evt-off-3", sourceEventId: "reverify:SUPERSEDING" });
      const r = await go();
      expect(r.updated).toBe(1);
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(ledgerMock.reprojectEntitlement).toHaveBeenCalledWith("tenant-1");
    });

    it("the plain id is itself the latest event: unchanged behaviour (reprojection only)", async () => {
      prismaMock.entitlementEvent.findFirst.mockResolvedValueOnce({ id: "evt-off" }).mockResolvedValueOnce({ ...offState, id: "evt-off" });
      await go();
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(ledgerMock.reprojectEntitlement).toHaveBeenCalledTimes(1);
    });

    it("the superseding id is already in the ledger (retry after a lost reply): no second write", async () => {
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce(onState)
        .mockResolvedValueOnce({ id: "evt-superseding" });
      await go();
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(ledgerMock.reprojectEntitlement).toHaveBeenCalledTimes(1);
    });

    it("R3: latest event of the same type, end and autoRenew but another plan string → NO new event (plan is not compared)", async () => {
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce({ ...offState, id: "evt-verify", sourceEventId: "verify:abc", planTier: "INDIVIDUAL" });
      await go();
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(ledgerMock.reprojectEntitlement).toHaveBeenCalledWith("tenant-1");
    });

    it("R4: the event to supersede was written DURING the Apple read (its sourceTimestamp is later than ours) → no new event, reprojection only", async () => {
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce({ ...onState, sourceTimestamp: new Date(Date.now() + 60_000) });
      await go();
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(ledgerMock.reprojectEntitlement).toHaveBeenCalledWith("tenant-1");
    });

    it("A3: when R4 skipped the event, the row mirror is NOT written either: skippedChanged, ledger and row never disagree", async () => {
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce({ ...onState, sourceTimestamp: new Date(Date.now() + 60_000) });
      const r = await go();
      expect(r.skippedChanged).toBe(1);
      expect(r.updated).toBe(0);
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.activityLog.create).not.toHaveBeenCalled();
    });

    it("V4: a fresher latest event with the SAME id or the SAME state is no race: 'existing', the row is still mirrored", async () => {
      const future = new Date(Date.now() + 60_000);
      // (i) same state, fresher stamp
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce({ ...offState, id: "evt-same-state", sourceEventId: "verify:xyz", sourceTimestamp: future });
      const a = await go();
      expect(a.updated).toBe(1);
      expect(a.skippedChanged).toBe(0);
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
      expect(prismaMock.mobileSubscription.updateMany).toHaveBeenCalledTimes(1);
      // (ii) the plain event itself is the latest one, fresher stamp
      vi.clearAllMocks();
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce({ ...onState, id: "evt-off", sourceTimestamp: future });
      const b = await go();
      expect(b.updated).toBe(1);
      expect(b.skippedChanged).toBe(0);
      expect(prismaMock.mobileSubscription.updateMany).toHaveBeenCalledTimes(1);
    });

    it("A3: a normal write (plain id new, or re-delivery) still mirrors the row", async () => {
      prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
      const r = await go();
      expect(r.updated).toBe(1);
      expect(prismaMock.mobileSubscription.updateMany).toHaveBeenCalledTimes(1);
    });

    it("R4: an equal sourceTimestamp is treated the same (not older → not superseded)", async () => {
      const fixed = new Date(Date.now() + 5_000);
      prismaMock.entitlementEvent.findFirst
        .mockResolvedValueOnce({ id: "evt-off" })
        .mockResolvedValueOnce({ ...onState, sourceTimestamp: fixed });
      vi.useFakeTimers({ toFake: ["Date"], now: fixed });
      try {
        await go();
      } finally {
        vi.useRealTimers();
      }
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    });

    it("R5: the row mirror's compare-and-set also carries autoRenew: a flip between our read and write is not overwritten (skippedChanged)", async () => {
      prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
      // the database row's autoRenew is already false (flipped after our fresh read): a CAS that ignores autoRenew would still match
      prismaMock.mobileSubscription.updateMany.mockImplementation(async (a: { where: { autoRenew?: boolean } }) => ({
        count: a.where.autoRenew === undefined || a.where.autoRenew === false ? 1 : 0,
      }));
      const r = await go(); // listed/fresh state: autoRenew true; Apple says false
      expect(r.skippedChanged).toBe(1);
      expect(r.updated).toBe(0);
      const where = (prismaMock.mobileSubscription.updateMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
      expect(where).toMatchObject({ autoRenew: true });
    });

    it("BRA-297b CAS: the row mirror's compare-and-set also carries lastVerifiedAt (the value the sweeper read)", async () => {
      prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
      const r = await go();
      expect(r.updated).toBe(1);
      const where = (prismaMock.mobileSubscription.updateMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
      expect(where).toMatchObject({ lastVerifiedAt: new Date(NOW - 10 * H) });
    });

    it("BRA-297b CAS: a /verify write that only moved lastVerifiedAt between our read and write is not overwritten (skippedChanged)", async () => {
      prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
      // the database row now carries a newer lastVerifiedAt (same status, end and autoRenew): a CAS without it would still match
      prismaMock.mobileSubscription.updateMany.mockImplementation(async (a: { where: { lastVerifiedAt?: Date } }) => ({
        count: a.where.lastVerifiedAt === undefined ? 1 : 0,
      }));
      const r = await go();
      expect(r.skippedChanged).toBe(1);
      expect(r.updated).toBe(0);
    });

    it("BRA-297b fresh read: a row whose only change is lastVerifiedAt (same status, end, autoRenew) is left alone, nothing is written", async () => {
      prismaMock.mobileSubscription.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ expiresAt: END, autoRenew: true })]);
      prismaMock.mobileSubscription.findFirst.mockImplementation(async () =>
        row({ expiresAt: END, autoRenew: true, lastVerifiedAt: new Date(NOW - H) }));
      verifyMock.mockResolvedValueOnce(apple({ expiresAt: END, autoRenew: false }));
      const r = await sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined });
      expect(r.skippedChanged).toBe(1);
      expect(r.updated).toBe(0);
      expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
      expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    });

    it("BRA-297b: a null lastVerifiedAt is compared as `equals: null` in the CAS", async () => {
      prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
      prismaMock.mobileSubscription.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ expiresAt: END, autoRenew: true, lastVerifiedAt: null })]);
      prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ expiresAt: END, autoRenew: true, lastVerifiedAt: null }));
      verifyMock.mockResolvedValueOnce(apple({ expiresAt: END, autoRenew: false }));
      const r = await sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined });
      expect(r.updated).toBe(1);
      const where = (prismaMock.mobileSubscription.updateMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
      expect(where).toMatchObject({ lastVerifiedAt: { equals: null } });
    });

    it("BRA-297b noop path: the lastVerifiedAt touch is also conditional on the value the sweeper read", async () => {
      prismaMock.mobileSubscription.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ expiresAt: END, autoRenew: true })]);
      prismaMock.mobileSubscription.findFirst.mockImplementation(async () => row({ expiresAt: END, autoRenew: true }));
      verifyMock.mockResolvedValueOnce(apple({ expiresAt: END, autoRenew: true }));
      await sweepIapReverify({ now: NOW, verify: verifyMock, claim: async () => true, pause: async () => undefined });
      expect(prismaMock.mobileSubscription.updateMany).toHaveBeenCalledTimes(1);
      const where = (prismaMock.mobileSubscription.updateMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
      expect(where).toMatchObject({ lastVerifiedAt: new Date(NOW - 10 * H) });
    });

    it("no plain id in the ledger: the event keeps the old (plain) id and no extra lookup happens", async () => {
      prismaMock.entitlementEvent.findFirst.mockResolvedValue(null);
      await go();
      const ev = ledgerMock.recordEntitlementEvent.mock.calls[0][0] as { sourceEventId: string };
      expect(ev.sourceEventId).toBe(plainId());
      expect(prismaMock.entitlementEvent.findFirst).toHaveBeenCalledTimes(1);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// flags at their defaults: the change alters nothing live
// ---------------------------------------------------------------------------------------------------------------------
describe("BRA-297b — flags closed (ENABLED=false) = no behaviour change", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    envMock.IAP_REVERIFY_ENABLED = false;
    envMock.IAP_REVERIFY_DRY_RUN = true;
    envMock.IAP_REVERIFY_SHADOW = false;
  });
  it("a sweep touches no model at all (recovery included): no query, no claim, no Apple call, no ledger, no log", async () => {
    const claim = vi.fn();
    const r = await sweepIapReverify({ now: NOW, verify: verifyMock, claim });
    expect(r.mode).toBe("off");
    for (const model of Object.values(prismaMock)) for (const fn of Object.values(model)) expect(fn).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(verifyMock).not.toHaveBeenCalled();
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
    expect(ledgerMock.reprojectEntitlement).not.toHaveBeenCalled();
    expect(logMock.info).not.toHaveBeenCalled();
  });
  it("count mode (DRY_RUN=true, SHADOW=false) counts the recovery group too, and still asks/claims/writes nothing", async () => {
    envMock.IAP_REVERIFY_ENABLED = true;
    prismaMock.mobileSubscription.count.mockResolvedValue(2);
    const claim = vi.fn();
    const r = await sweepIapReverify({ now: NOW, verify: verifyMock, claim });
    expect(r.mode).toBe("count");
    expect(r.candidates.d_recovery).toBe(2);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(prismaMock.mobileSubscription.findMany).not.toHaveBeenCalled();
    expect(prismaMock.mobileSubscription.updateMany).not.toHaveBeenCalled();
    expect(ledgerMock.recordEntitlementEvent).not.toHaveBeenCalled();
  });
});
