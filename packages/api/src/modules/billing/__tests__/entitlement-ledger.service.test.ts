import { describe, it, expect, vi, beforeEach } from "vitest";

// Same convention as savings.service.test.ts / forecast.test.ts — mock the
// Prisma client before importing the module under test.
//
// tenantTx invokes the callback with the SAME mocked client as `tx` (so
// mockFindMany/mockTenantUpdate below are literally the same mock functions
// the transaction body calls — no separate tx-mock to keep in sync).
// $queryRaw (the FOR UPDATE row lock) is a no-op here — these are unit tests
// of the reduction/persistence LOGIC against a fake client, not a proof the
// lock actually serializes concurrent callers; that's what the live-DB demo
// script's concurrency scenario is for.
//
// `prisma.$transaction` is deliberately a THROWING stub. reprojectEntitlement
// must use tenantTx: the `tx` from a $transaction on the EXTENDED client is
// itself extended, so its model ops re-enter the RLS wrapper, open a second
// transaction on a different connection, and deadlock on the FOR UPDATE lock
// the outer transaction holds (reproduced against real Postgres). The previous
// double passed the same client back for BOTH, so it modelled neither the
// re-entry nor the deadlock and the bug was invisible to this suite — a test
// double that does not enforce reality's rule proves nothing.
vi.mock("../../../lib/db", () => {
  const client: any = {
    entitlementEvent: { create: vi.fn(), createMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    googlePurchaseAlias: { findFirst: vi.fn(), findMany: vi.fn() },
    tenant: { update: vi.fn() },
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  client.$transaction = vi.fn(() => {
    throw new Error(
      "prisma.$transaction must not be used here — its tx is EXTENDED and deadlocks against the FOR UPDATE lock. Use tenantTx (un-extended tx).",
    );
  });
  return {
    prisma: client,
    tenantTx: vi.fn((cb: (tx: unknown) => unknown) => cb(client)),
  };
});

const reducerOverride = vi.hoisted(() => ({ tier: undefined as string | undefined }));
vi.mock("../entitlement-reducer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../entitlement-reducer")>();
  return {
    ...actual,
    PLAN_RANK: new Proxy(actual.PLAN_RANK, {
      has: (target, key) => (reducerOverride.tier === key ? false : key in target),
    }),
  };
});

const lineageEnv = vi.hoisted(() => ({ GOOGLE_PURCHASE_LINEAGE_ENABLED: false }));
vi.mock("../../../config/env", () => ({ env: lineageEnv }));

vi.mock("../../../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  withCurrentGooglePurchase,
  appendEntitlementEvent,
  getEntitlementProjection,
  getEffectivePlan,
  reprojectEntitlement,
  recordEntitlementEvent,
  recordGoogleEntitlementWithDecision,
} from "../entitlement-ledger.service";
import { iapLedgerStreamId, mapIapVerify } from "../entitlement-mapping";
import { prisma } from "../../../lib/db";
import { logger } from "../../../lib/logger";

const mockCreate = prisma.entitlementEvent.create as unknown as ReturnType<typeof vi.fn>;
const mockFindMany = prisma.entitlementEvent.findMany as unknown as ReturnType<typeof vi.fn>;
const mockFindFirst = prisma.entitlementEvent.findFirst as unknown as ReturnType<typeof vi.fn>;
const mockCreateMany = prisma.entitlementEvent.createMany as unknown as ReturnType<typeof vi.fn>;
const mockAliasFindFirst = prisma.googlePurchaseAlias.findFirst as unknown as ReturnType<typeof vi.fn>;
const mockQueryRaw = prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
const mockTenantUpdate = prisma.tenant.update as unknown as ReturnType<typeof vi.fn>;

const TENANT = "tenant-A";

function row(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "evt-1",
    tenantId: TENANT,
    source: "stripe",
    streamId: "sub-1",
    sourceEventId: "evt-1",
    sourceTimestamp: new Date("2026-01-01T00:00:00Z"),
    type: "purchase",
    planTier: "TEAM",
    expiresAt: new Date("2026-02-01T00:00:00Z"),
    autoRenew: true,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  lineageEnv.GOOGLE_PURCHASE_LINEAGE_ENABLED = false;
  mockTenantUpdate.mockResolvedValue({});
});

describe("getEffectivePlan — request-time ledger authority", () => {
  const now = new Date("2026-10-01T00:00:00Z");

  it.each([
    ["INDIVIDUAL", "INDIVIDUAL"], ["TEAM", "TEAM"],
    ["CREATOR", "INDIVIDUAL"], ["PRO", "TEAM"],
    ["BUSINESS", "MANUAL_REVIEW"], ["MANUAL_REVIEW", "MANUAL_REVIEW"],
    [undefined, "MANUAL_REVIEW"],
  ])("preserves the no-ledger baseline %s as %s", async (stored, expected) => {
    mockFindMany.mockResolvedValue([]);
    await expect(getEffectivePlan(TENANT, stored, { now })).resolves.toBe(expected);
    expect(mockTenantUpdate).not.toHaveBeenCalled();
  });

  it("denies at the exact paid expiry boundary without mutating the stored projection", async () => {
    mockFindMany.mockResolvedValue([row({ expiresAt: now, planTier: "INDIVIDUAL" })]);
    await expect(getEffectivePlan(TENANT, "INDIVIDUAL", { now })).resolves.toBe("MANUAL_REVIEW");
    expect(mockFindMany).toHaveBeenCalledWith({ where: { tenantId: TENANT } });
    expect(mockTenantUpdate).not.toHaveBeenCalled();
  });

  it("uses the caller's transaction client while a tenant lock is held", async () => {
    const findMany = vi.fn().mockResolvedValue([row({ expiresAt: new Date("2026-11-01T00:00:00Z") })]);
    const client = { entitlementEvent: { findMany } } as unknown as NonNullable<Parameters<typeof getEffectivePlan>[2]>["client"];

    await expect(getEffectivePlan(TENANT, "MANUAL_REVIEW", { now, client })).resolves.toBe("TEAM");
    expect(findMany).toHaveBeenCalledWith({ where: { tenantId: TENANT } });
    expect(mockFindMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(mockTenantUpdate).not.toHaveBeenCalled();
  });
});

describe("appendEntitlementEvent", () => {
  it("inserts and returns true on first delivery", async () => {
    mockCreate.mockResolvedValue(row());

    const inserted = await appendEntitlementEvent({
      tenantId: TENANT,
      source: "stripe",
      streamId: "sub-1",
      sourceEventId: "evt-1",
      sourceTimestamp: new Date("2026-01-01T00:00:00Z"),
      type: "purchase",
      planTier: "TEAM",
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      autoRenew: true,
    });

    expect(inserted).toBe(true);
    expect(mockCreate).toHaveBeenCalledWith({
      data: {
        tenantId: TENANT,
        source: "stripe",
        streamId: "sub-1",
        sourceEventId: "evt-1",
        sourceTimestamp: new Date("2026-01-01T00:00:00Z"),
        type: "purchase",
        planTier: "TEAM",
        expiresAt: new Date("2026-02-01T00:00:00Z"),
        autoRenew: true,
      },
    });
  });

  it("BRA-253: writes the store environment on the event when known, and omits the column when not", async () => {
    mockCreate.mockResolvedValue(row());
    const base = {
      tenantId: TENANT, source: "apple" as const, streamId: "apple:s", sourceEventId: "evt-env", sourceTimestamp: new Date("2026-01-01T00:00:00Z"),
      type: "purchase" as const, planTier: "TEAM", expiresAt: new Date("2026-02-01T00:00:00Z"), autoRenew: true,
    };
    await appendEntitlementEvent({ ...base, storeEnvironment: "sandbox" });
    expect(mockCreate).toHaveBeenLastCalledWith({ data: { ...base, storeEnvironment: "sandbox" } });
    await appendEntitlementEvent(base);
    expect(Object.keys((mockCreate.mock.calls.at(-1)![0] as { data: object }).data)).not.toContain("storeEnvironment");
  });

  it("swallows a P2002 unique-constraint violation and returns false — same redelivery must not throw into the webhook handler", async () => {
    mockCreate.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed on the fields: (`source`,`source_event_id`)"), {
        code: "P2002",
      }),
    );

    const inserted = await appendEntitlementEvent({
      tenantId: TENANT,
      source: "stripe",
      streamId: "sub-1",
      sourceEventId: "evt-1",
      sourceTimestamp: new Date(),
      type: "purchase",
      planTier: "TEAM",
      expiresAt: null,
      autoRenew: true,
    });

    expect(inserted).toBe(false);
  });

  it("BRA-331: the duplicate-append log carries a tenant digest, never the raw tenant id", async () => {
    const { logger } = await import("../../../lib/logger");
    vi.mocked(logger.info).mockClear();
    mockCreate.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));

    await appendEntitlementEvent({
      tenantId: TENANT,
      source: "stripe",
      streamId: "sub-1",
      sourceEventId: "evt-1",
      sourceTimestamp: new Date(),
      type: "purchase",
      planTier: "TEAM",
      expiresAt: null,
      autoRenew: true,
    });

    expect(logger.info).toHaveBeenCalledTimes(1);
    const fields = vi.mocked(logger.info).mock.calls[0]![0] as Record<string, unknown>;
    expect(fields).not.toHaveProperty("tenantId");
    expect(JSON.stringify(fields)).not.toContain(TENANT);
    expect(fields.tenantDigest).toMatch(/^[0-9a-f]{12}$/);
    expect(fields).toMatchObject({ source: "stripe", sourceEventId: "evt-1" });
  });

  it("re-throws a non-duplicate DB error so the webhook 5xx's and the source retries", async () => {
    mockCreate.mockRejectedValue(new Error("connection terminated unexpectedly"));

    await expect(
      appendEntitlementEvent({
        tenantId: TENANT,
        source: "stripe",
        streamId: "sub-1",
        sourceEventId: "evt-1",
        sourceTimestamp: new Date(),
        type: "purchase",
        planTier: "TEAM",
        expiresAt: null,
        autoRenew: true,
      }),
    ).rejects.toThrow("connection terminated unexpectedly");
  });
});

describe("reprojectEntitlement", () => {
  it("writes MANUAL_REVIEW when the tenant has no events at all", async () => {
    mockFindMany.mockResolvedValue([]);

    const plan = await reprojectEntitlement(TENANT);

    expect(plan).toBe("MANUAL_REVIEW");
    expect(mockTenantUpdate).toHaveBeenCalledWith({ where: { id: TENANT }, data: { plan: "MANUAL_REVIEW" } });
  });

  it("projects a single active stream's plan tier onto tenant.plan", async () => {
    mockFindMany.mockResolvedValue([
      row({ type: "purchase", planTier: "TEAM", expiresAt: new Date(Date.now() + 86_400_000) }),
    ]);

    const plan = await reprojectEntitlement(TENANT);

    expect(plan).toBe("TEAM");
    expect(mockTenantUpdate).toHaveBeenCalledWith({ where: { id: TENANT }, data: { plan: "TEAM" } });
  });

  it("folds a stream's full history (purchase then cancel then renewal) before projecting — not just the latest row blindly", async () => {
    mockFindMany.mockResolvedValue([
      row({
        id: "e1",
        type: "purchase",
        planTier: "INDIVIDUAL",
        sourceTimestamp: new Date("2026-01-01T00:00:00Z"),
        expiresAt: new Date("2026-02-01T00:00:00Z"),
      }),
      row({
        id: "e2",
        type: "renewal",
        planTier: "TEAM",
        sourceTimestamp: new Date("2026-02-01T00:00:00Z"),
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ]);

    const plan = await reprojectEntitlement(TENANT);

    expect(plan).toBe("TEAM");
  });

  it("combines multiple concurrent streams and projects the highest still-granting tier (Stripe refunded, mobile still active)", async () => {
    mockFindMany.mockResolvedValue([
      row({
        id: "e1",
        source: "stripe",
        streamId: "sub-1",
        type: "refund",
        planTier: null,
        expiresAt: null,
      }),
      row({
        id: "e2",
        source: "apple",
        streamId: "orig-tx-1",
        type: "purchase",
        planTier: "TEAM",
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ]);

    const plan = await reprojectEntitlement(TENANT);

    expect(plan).toBe("TEAM");
    expect(mockTenantUpdate).toHaveBeenCalledWith({ where: { id: TENANT }, data: { plan: "TEAM" } });
  });

  it("projects MANUAL_REVIEW once expiresAt has passed", async () => {
    mockFindMany.mockResolvedValue([
      row({ type: "purchase", planTier: "MANUAL_REVIEW", expiresAt: new Date("2020-01-01T00:00:00Z") }),
    ]);

    const plan = await reprojectEntitlement(TENANT);

    expect(plan).toBe("MANUAL_REVIEW");
  });

  it("fails closed to MANUAL_REVIEW if the reducer sees an unknown tier", async () => {
    mockFindMany.mockResolvedValue([
      row({ type: "purchase", planTier: "NOT_A_REAL_TIER", expiresAt: new Date(Date.now() + 86_400_000) }),
    ]);

    const plan = await reprojectEntitlement(TENANT);

    expect(plan).toBe("MANUAL_REVIEW");
    expect(mockTenantUpdate).toHaveBeenCalledWith({ where: { id: TENANT }, data: { plan: "MANUAL_REVIEW" } });
  });

  it("BRA-331: the unknown-tier warning carries a tenant digest, never the raw tenant id", async () => {
    const { logger } = await import("../../../lib/logger");
    vi.mocked(logger.warn).mockClear();
    // The reducer only ever yields known tiers today, so the defensive branch is
    // reached by making the plan-rank table stop recognizing TEAM.
    reducerOverride.tier = "TEAM";
    mockFindMany.mockResolvedValue([
      row({ type: "purchase", planTier: "TEAM", expiresAt: new Date(Date.now() + 86_400_000) }),
    ]);

    await reprojectEntitlement(TENANT);
    reducerOverride.tier = undefined;

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const fields = vi.mocked(logger.warn).mock.calls[0]![0] as Record<string, unknown>;
    expect(fields).not.toHaveProperty("tenantId");
    expect(JSON.stringify(fields)).not.toContain(TENANT);
    expect(fields.tenantDigest).toMatch(/^[0-9a-f]{12}$/);
  });

  it("scopes the read to this tenant only — tenant isolation (CLAUDE.md rule #10)", async () => {
    mockFindMany.mockResolvedValue([]);

    await reprojectEntitlement(TENANT);

    expect(mockFindMany).toHaveBeenCalledWith({ where: { tenantId: TENANT } });
  });
});

describe("getEntitlementProjection", () => {
  it("reads the same all-stream projection without mutating tenant.plan", async () => {
    mockFindMany.mockResolvedValue([
      row({ id: "individual", streamId: "individual", planTier: "INDIVIDUAL", expiresAt: new Date(Date.now() + 172_800_000) }),
      row({ id: "team", source: "google", streamId: "team", planTier: "TEAM", expiresAt: new Date(Date.now() + 86_400_000) }),
    ]);

    const projection = await getEntitlementProjection(TENANT);

    expect(projection).toMatchObject({
      effectiveTier: "TEAM",
      source: "google",
      streamId: "team",
    });
    expect(mockFindMany).toHaveBeenCalledWith({ where: { tenantId: TENANT } });
    expect(mockTenantUpdate).not.toHaveBeenCalled();
  });

  it("keeps manual-review-only history visible without granting paid access", async () => {
    mockFindMany.mockResolvedValue([
      row({ id: "review", planTier: "MANUAL_REVIEW", expiresAt: new Date(Date.now() + 86_400_000) }),
    ]);

    await expect(getEntitlementProjection(TENANT)).resolves.toMatchObject({
      effectiveTier: null,
      winner: null,
      hasManualReview: true,
    });
  });
});

describe("recordEntitlementEvent", () => {
  it("appends then reprojects, and returns the reprojected plan", async () => {
    mockCreate.mockResolvedValue(row());
    mockFindMany.mockResolvedValue([
      row({ type: "purchase", planTier: "INDIVIDUAL", expiresAt: new Date(Date.now() + 86_400_000) }),
    ]);

    const plan = await recordEntitlementEvent({
      tenantId: TENANT,
      source: "stripe",
      streamId: "sub-1",
      sourceEventId: "evt-1",
      sourceTimestamp: new Date(),
      type: "purchase",
      planTier: "INDIVIDUAL",
      expiresAt: new Date(Date.now() + 86_400_000),
      autoRenew: true,
    });

    expect(plan).toBe("INDIVIDUAL");
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockFindMany).toHaveBeenCalledTimes(1);
  });

  it("still reprojects from the full history on a duplicate append — the observable effect is identical whichever delivery 'wins' the insert", async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));
    mockFindMany.mockResolvedValue([
      row({ type: "purchase", planTier: "TEAM", expiresAt: new Date(Date.now() + 86_400_000) }),
    ]);

    const plan = await recordEntitlementEvent({
      tenantId: TENANT,
      source: "stripe",
      streamId: "sub-1",
      sourceEventId: "evt-1",
      sourceTimestamp: new Date(),
      type: "purchase",
      planTier: "TEAM",
      expiresAt: new Date(Date.now() + 86_400_000),
      autoRenew: true,
    });

    expect(plan).toBe("TEAM");
    expect(mockFindMany).toHaveBeenCalledTimes(1);
  });

  it("fences a replaced Google root and projects the newer grant even when an old revoke has a later provider timestamp", async () => {
    const rootIdentity = `google:${"a".repeat(64)}`;
    const newIdentity = `google:${"b".repeat(64)}`;
    const streamId = iapLedgerStreamId("google", rootIdentity);
    const aliases = new Set([rootIdentity]);
    const events: ReturnType<typeof row>[] = [];
    const verified = {
      originalTransactionId: rootIdentity,
      status: "active" as const,
      startedAt: new Date("2026-08-01T00:00:00Z"),
      expiresAt: new Date(Date.now() + 86_400_000),
      autoRenew: true,
    };
    const oldGrant = mapIapVerify("google", verified, "TEAM", rootIdentity);
    const replacementGrant = mapIapVerify("google", verified, "TEAM", newIdentity);
    expect(replacementGrant.sourceEventId).not.toBe(oldGrant.sourceEventId);
    events.push(row({ ...oldGrant, id: "old-grant", tenantId: TENANT }));
    const readStartedAt = new Date("2026-08-25T20:00:00Z");
    mockQueryRaw.mockResolvedValue([{ id: "mobile-sub-google", last_verified_at: readStartedAt }]);
    mockAliasFindFirst.mockImplementation(async ({ where }: any) =>
      [...aliases].find((digest) => !where.tokenDigest.notIn.includes(digest))
        ? { tokenDigest: newIdentity }
        : null);
    mockFindFirst.mockImplementation(async ({ where }: any) => {
      if (where.sourceEventId) {
        const found = events.find((event) => event.sourceEventId === where.sourceEventId);
        return found ? { id: found.id, streamId: found.streamId } : null;
      }
      const latest = [...events].sort((a, b) =>
        b.sourceTimestamp.getTime() - a.sourceTimestamp.getTime())[0];
      return latest ? { id: latest.id, sourceTimestamp: latest.sourceTimestamp, type: latest.type, sourceEventId: latest.sourceEventId } : null;
    });
    mockCreateMany.mockImplementation(async ({ data }: any) => {
      const [candidate] = data;
      if (events.some((event) => event.sourceEventId === candidate.sourceEventId)) {
        return { count: 0 };
      }
      events.push(row({ ...candidate, id: `event-${events.length + 1}` }));
      return { count: 1 };
    });
    mockFindMany.mockImplementation(async () => events);

    const oldEvent = {
      tenantId: TENANT,
      source: "google" as const,
      streamId,
      sourceEventId: "late-old-voided",
      sourceTimestamp: new Date(Date.now() + 60_000),
      type: "revoke" as const,
      planTier: null,
      expiresAt: null,
      autoRenew: false,
    };
    const oldFence = {
      subscriptionId: "mobile-sub-google",
      rootIdentity,
      verifiedAliases: [rootIdentity],
      readCompletedAt: readStartedAt,
    };
    const newFence = {
      ...oldFence,
      verifiedAliases: [newIdentity, rootIdentity],
    };

    expect(await recordEntitlementEvent(oldEvent, oldFence)).toBe("MANUAL_REVIEW");
    aliases.add(newIdentity); // A new-token claim commits after the old append.
    const newEvent = {
      ...replacementGrant,
      tenantId: TENANT,
      sourceTimestamp: new Date(Date.now() - 60_000),
    };
    expect(await recordEntitlementEvent(newEvent, newFence)).toBe("TEAM");
    expect(events[2]!.sourceTimestamp.getTime()).toBeGreaterThan(events[1]!.sourceTimestamp.getTime());
    expect(await getEntitlementProjection(TENANT)).toMatchObject({ effectiveTier: "TEAM" });

    // A late old-token retry observes the new alias under the same root lock.
    expect(await recordEntitlementEvent({ ...oldEvent, sourceEventId: "old-retry" }, oldFence))
      .toBeNull();
    expect(events).toHaveLength(3);
    expect(await getEntitlementProjection(TENANT)).toMatchObject({ effectiveTier: "TEAM" });
    expect(mockCreateMany).toHaveBeenCalledTimes(2);
    expect(mockAliasFindFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tokenDigest: { notIn: [rootIdentity] } }),
    }));
  });

  it("records a same-token reactivation after a revoke exactly once", async () => {
    const rootIdentity = `google:${"c".repeat(64)}`;
    const readStartedAt = new Date("2026-08-25T20:00:00Z");
    const expiresAt = new Date(Date.now() + 86_400_000);
    const grant = {
      tenantId: TENANT,
      source: "google" as const,
      streamId: iapLedgerStreamId("google", rootIdentity),
      sourceEventId: "same-token-active-digest",
      googleVerification: true as const,
      sourceTimestamp: new Date("2026-08-25T20:00:00Z"),
      type: "purchase" as const,
      planTier: "TEAM",
      expiresAt,
      autoRenew: true,
    };
    const events = [
      row({ ...grant, id: "first-grant" }),
      row({ ...grant, id: "terminal-revoke", sourceEventId: "rtdn-revoke", type: "revoke", planTier: null, expiresAt: null, autoRenew: false, sourceTimestamp: new Date("2026-08-25T20:01:00Z") }),
    ];
    mockQueryRaw.mockResolvedValue([{ id: "mobile-sub-google", last_verified_at: readStartedAt }]);
    mockAliasFindFirst.mockResolvedValue(null);
    mockFindFirst.mockImplementation(async ({ where }: any) => {
      if (where.sourceEventId) {
        const found = events.find((event) => event.sourceEventId === where.sourceEventId);
        return found ? { id: found.id, streamId: found.streamId } : null;
      }
      const latest = events.at(-1)!;
      return { id: latest.id, sourceTimestamp: latest.sourceTimestamp, type: latest.type, sourceEventId: latest.sourceEventId };
    });
    mockCreateMany.mockImplementation(async ({ data }: any) => {
      const candidate = data[0];
      if (events.some((event) => event.sourceEventId === candidate.sourceEventId)) return { count: 0 };
      events.push(row({ ...candidate, id: `event-${events.length + 1}` }));
      return { count: 1 };
    });
    mockFindMany.mockImplementation(async () => events);
    const fence = { subscriptionId: "mobile-sub-google", rootIdentity, verifiedAliases: [rootIdentity], readCompletedAt: readStartedAt };

    expect(await recordEntitlementEvent(grant, fence)).toBe("TEAM");
    expect(events).toHaveLength(3);
    expect(events[2]!.sourceEventId).toBe(`${grant.sourceEventId}:after:terminal-revoke`);
    expect(events[2]!.sourceTimestamp.getTime()).toBeGreaterThan(events[1]!.sourceTimestamp.getTime());
    expect(await recordEntitlementEvent(grant, fence)).toBe("TEAM");
    expect(events).toHaveLength(3);
  });

  describe("BRA-330: Apple /verify identity recurrence", () => {
    const expiresAt = new Date(Date.now() + 30 * 86_400_000);
    const verifiedFor = (autoRenew: boolean) => ({
      originalTransactionId: "apple-otx-330",
      status: "active" as const,
      startedAt: new Date("2026-01-01T00:00:00Z"),
      expiresAt,
      autoRenew,
    });
    function fakeLedger() {
      const events: Array<ReturnType<typeof row>> = [];
      mockQueryRaw.mockResolvedValue([]);
      mockFindFirst.mockImplementation(async ({ where }: any) => {
        if (where.sourceEventId) {
          const found = events.find((e) => e.source === where.source && e.sourceEventId === where.sourceEventId);
          return found ? { id: found.id, streamId: found.streamId } : null;
        }
        const inStream = events.filter((e) => e.source === where.source && e.streamId === where.streamId);
        const latest = [...inStream].sort((a: any, b: any) =>
          (b.sourceTimestamp as Date).getTime() - (a.sourceTimestamp as Date).getTime() || (b.id as string).localeCompare(a.id as string))[0];
        return latest
          ? { id: latest.id, sourceTimestamp: latest.sourceTimestamp, sourceEventId: latest.sourceEventId }
          : null;
      });
      mockCreateMany.mockImplementation(async ({ data }: any) => {
        const candidate = data[0];
        if (events.some((e) => e.source === candidate.source && e.sourceEventId === candidate.sourceEventId)) return { count: 0 };
        events.push(row({ ...candidate, id: `event-${events.length + 1}` }));
        return { count: 1 };
      });
      mockFindMany.mockImplementation(async () => events);
      return events;
    }
    const verifyOnce = (autoRenew: boolean, at: string, observedAt?: string) => {
      const mapped = mapIapVerify("apple", verifiedFor(autoRenew), "TEAM", undefined, observedAt ? new Date(observedAt) : undefined);
      return recordEntitlementEvent({ tenantId: TENANT, ...mapped, sourceTimestamp: new Date(at) });
    };

    it("BRA-330: the Apple verify path takes the tenant row lock before reading the stream", async () => {
      fakeLedger();
      await verifyOnce(true, "2026-03-01T00:00:00Z");
      // Exactly two locks: one in the append path, one in the reprojection that follows.
      const locks = mockQueryRaw.mock.calls.filter((c) => (c[0] as string[]).join("?").includes("FOR UPDATE"));
      expect(locks).toHaveLength(2);
      for (const [strings, lockedTenant] of locks as Array<[string[], string]>) {
        expect(strings.join("?")).toContain("FROM tenants");
        expect(lockedTenant).toBe(TENANT);
      }
      // The first lock must precede the append path's latest-event read.
      const latestReadIdx = mockFindFirst.mock.calls.findIndex((c) => (c[0] as any)?.orderBy !== undefined);
      expect(latestReadIdx).toBeGreaterThanOrEqual(0);
      expect(mockQueryRaw.mock.invocationCallOrder[0]!).toBeLessThan(mockFindFirst.mock.invocationCallOrder[latestReadIdx]!);
    });

    it("BRA-330: a refund signed after the read started but before the event was stamped blocks the :after: write, with a digest-only warning and no observedAt stored", async () => {
      const events = fakeLedger();
      await verifyOnce(true, "2026-03-01T00:00:00Z");
      await verifyOnce(false, "2026-03-02T00:00:00Z");
      events.push(row({
        id: "notify-refund", source: "apple", streamId: events[0]!.streamId, sourceEventId: "notification-uuid-2",
        type: "refund", planTier: null, expiresAt: null, autoRenew: false,
        sourceTimestamp: new Date("2026-03-04T12:00:00Z"),
      }));
      // read started 03-04 00:00, refund signed 03-04 12:00, event stamped 03-05 (after the refund)
      await verifyOnce(true, "2026-03-05T00:00:00Z", "2026-03-04T00:00:00Z");
      expect(events).toHaveLength(3);
      const warn = (logger.warn as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
      expect(JSON.stringify(warn)).not.toContain(TENANT);
      expect(warn[0].tenantDigest).toMatch(/^[0-9a-f]{12}$/);
      // a later read that began after the refund writes normally and never stores observedAt
      await verifyOnce(true, "2026-03-07T00:00:00Z", "2026-03-06T00:00:00Z");
      expect(events).toHaveLength(4);
      for (const call of mockCreateMany.mock.calls) expect(call[0].data[0]).not.toHaveProperty("observedAt");
    });

    it("auto-renew on -> off -> on writes three distinct events and ends with autoRenew=true; off again is a fourth", async () => {
      const events = fakeLedger();
      await verifyOnce(true, "2026-03-01T00:00:00Z");
      await verifyOnce(false, "2026-03-02T00:00:00Z");
      await verifyOnce(true, "2026-03-03T00:00:00Z");
      expect(events).toHaveLength(3);
      expect(new Set(events.map((e) => e.sourceEventId)).size).toBe(3);
      expect(events[2]!.sourceEventId).toBe(`${events[0]!.sourceEventId}:after:${events[1]!.id}`);
      expect(events[2]!.autoRenew).toBe(true);
      await verifyOnce(false, "2026-03-04T00:00:00Z");
      expect(events).toHaveLength(4);
      expect(events[3]!.autoRenew).toBe(false);
    });

    it("writes with skipDuplicates so a concurrent identical write cannot double-insert", async () => {
      fakeLedger();
      await verifyOnce(true, "2026-03-01T00:00:00Z");
      await verifyOnce(false, "2026-03-02T00:00:00Z");
      await verifyOnce(true, "2026-03-03T00:00:00Z");
      expect(mockCreateMany).toHaveBeenCalledTimes(3);
      for (const call of mockCreateMany.mock.calls) expect(call[0].skipDuplicates).toBe(true);
    });

    it("a latest event not older than the read (stale /verify vs newer revoke) is never stacked on: nothing written", async () => {
      const events = fakeLedger();
      await verifyOnce(true, "2026-03-01T00:00:00Z");
      await verifyOnce(false, "2026-03-02T00:00:00Z");
      // A newer refund notification lands while a stale read of the first state is still in flight.
      events.push(row({
        id: "notify-refund", source: "apple", streamId: events[0]!.streamId, sourceEventId: "notification-uuid-1",
        type: "refund", planTier: null, expiresAt: null, autoRenew: false,
        sourceTimestamp: new Date("2026-03-05T00:00:00Z"),
      }));
      await verifyOnce(true, "2026-03-04T00:00:00Z"); // older than the refund
      expect(events).toHaveLength(3);
      await verifyOnce(true, "2026-03-05T00:00:00Z"); // equal timestamp counts as not older
      expect(events).toHaveLength(3);
      const projection = await getEntitlementProjection(TENANT);
      expect(projection.effectiveTier).toBeNull();
    });

    it("off -> on -> off ends with the current state autoRenew=false", async () => {
      const events = fakeLedger();
      await verifyOnce(false, "2026-03-01T00:00:00Z");
      await verifyOnce(true, "2026-03-02T00:00:00Z");
      await verifyOnce(false, "2026-03-03T00:00:00Z");
      expect(events).toHaveLength(3);
      const projection = await getEntitlementProjection(TENANT);
      expect(projection.autoRenew).toBe(false);
    });

    it("re-verifying the same state back to back keeps one record, including after a recurrence", async () => {
      const events = fakeLedger();
      await verifyOnce(true, "2026-03-01T00:00:00Z");
      await verifyOnce(true, "2026-03-01T00:00:05Z");
      expect(events).toHaveLength(1);
      await verifyOnce(false, "2026-03-02T00:00:00Z");
      await verifyOnce(true, "2026-03-03T00:00:00Z");
      await verifyOnce(true, "2026-03-03T00:00:05Z");
      expect(events).toHaveLength(3);
    });

    it("non-Apple sources keep the plain append even with a verify: prefixed id", async () => {
      mockCreate.mockResolvedValue(row());
      mockFindMany.mockResolvedValue([row()]);
      await recordEntitlementEvent({
        tenantId: TENANT, source: "stripe", streamId: "sub-1", sourceEventId: "verify:not-apple",
        sourceTimestamp: new Date(), type: "purchase", planTier: "TEAM", expiresAt, autoRenew: true,
      });
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreateMany).not.toHaveBeenCalled();
    });
  });

  it("rejects an older provider read before a stale Google grant or review decision is written", async () => {
    const rootIdentity = `google:${"d".repeat(64)}`;
    const earlierRead = new Date("2026-08-25T20:00:00Z");
    mockQueryRaw.mockResolvedValue([{
      id: "mobile-sub-google",
      last_verified_at: new Date("2026-08-25T20:01:00Z"),
    }]);
    const decide = vi.fn();
    const result = recordGoogleEntitlementWithDecision({
      tenantId: TENANT,
      source: "google",
      streamId: iapLedgerStreamId("google", rootIdentity),
      sourceEventId: "older-active",
      sourceTimestamp: earlierRead,
      type: "purchase",
      planTier: "TEAM",
      expiresAt: new Date(Date.now() + 86_400_000),
      autoRenew: true,
    }, {
      subscriptionId: "mobile-sub-google",
      rootIdentity,
      verifiedAliases: [rootIdentity],
      readCompletedAt: earlierRead,
    }, decide);

    await expect(result).rejects.toMatchObject({
      statusCode: 409,
      message: "Google verification was superseded; retry",
    });
    expect(decide).not.toHaveBeenCalled();
    expect(mockAliasFindFirst).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it("never runs a Google manual-review decision after a replacement alias wins the root fence", async () => {
    const rootIdentity = `google:${"a".repeat(64)}`;
    const event = {
      tenantId: TENANT,
      source: "google" as const,
      streamId: iapLedgerStreamId("google", rootIdentity),
      sourceEventId: "manual-review-grant",
      sourceTimestamp: new Date(),
      type: "purchase" as const,
      planTier: "TEAM",
      expiresAt: new Date(Date.now() + 86_400_000),
      autoRenew: true,
    };
    const readStartedAt = new Date("2026-08-25T20:00:00Z");
    mockQueryRaw.mockResolvedValue([{ id: "mobile-sub-google", last_verified_at: readStartedAt }]);
    mockAliasFindFirst.mockResolvedValue({ tokenDigest: `google:${"b".repeat(64)}` });
    const decide = vi.fn().mockResolvedValue({ state: "approved_mapping" });

    const result = await recordGoogleEntitlementWithDecision(event, {
      subscriptionId: "mobile-sub-google",
      rootIdentity,
      verifiedAliases: [rootIdentity],
      readCompletedAt: readStartedAt,
    }, decide);

    expect(result).toBeNull();
    expect(decide).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
    expect(mockTenantUpdate).not.toHaveBeenCalled();
  });

  it("runs an eligible Google review decision before its grant append under the root fence", async () => {
    const rootIdentity = `google:${"a".repeat(64)}`;
    const event = {
      tenantId: TENANT,
      source: "google" as const,
      streamId: iapLedgerStreamId("google", rootIdentity),
      sourceEventId: "approved-manual-review",
      sourceTimestamp: new Date(),
      type: "purchase" as const,
      planTier: "TEAM",
      expiresAt: new Date(Date.now() + 86_400_000),
      autoRenew: true,
    };
    const readStartedAt = new Date("2026-08-25T20:00:00Z");
    mockQueryRaw.mockResolvedValue([{ id: "mobile-sub-google", last_verified_at: readStartedAt }]);
    mockAliasFindFirst.mockResolvedValue(null);
    mockFindFirst.mockResolvedValue(null);
    mockCreateMany.mockResolvedValue({ count: 1 });
    mockFindMany.mockResolvedValue([row({ ...event, id: "approved-event" })]);
    const decide = vi.fn().mockResolvedValue({ state: "approved_mapping" });

    const result = await recordGoogleEntitlementWithDecision(event, {
      subscriptionId: "mobile-sub-google",
      rootIdentity,
      verifiedAliases: [rootIdentity],
      readCompletedAt: readStartedAt,
    }, decide);

    expect(result).toEqual({ decision: { state: "approved_mapping" }, plan: "TEAM" });
    expect(mockQueryRaw.mock.invocationCallOrder[0])
      .toBeLessThan(mockAliasFindFirst.mock.invocationCallOrder[0]);
    expect(mockAliasFindFirst.mock.invocationCallOrder[0])
      .toBeLessThan(decide.mock.invocationCallOrder[0]);
    expect(decide.mock.invocationCallOrder[0])
      .toBeLessThan(mockCreateMany.mock.invocationCallOrder[0]);
  });
});


describe("directed Google lineage effect fence", () => {
  const rootIdentity = `google:${"a".repeat(64)}`;
  const current = `google:${"c".repeat(64)}`;
  const readCompletedAt = new Date("2026-10-03T00:00:00Z");
  const fence = { subscriptionId: "sub-lineage", rootIdentity, verifiedAliases: [current, rootIdentity], readCompletedAt };
  function aliases(unknown = false) {
    return [current, rootIdentity].map((tokenDigest, i) => ({ tokenDigest, state: "active", tenantId: TENANT,
      mobileSubscriptionId: fence.subscriptionId, provider: "google", canonicalRootIdentity: rootIdentity,
      lineageState: unknown ? "unknown" : i === 0 ? "edge" : "root",
      lineagePredecessorDigest: !unknown && i === 0 ? rootIdentity : null,
      lineageVerifiedAt: unknown ? null : new Date(1), lineageEvidenceSource: unknown ? null : "play-subscriptionsv2-v1" }));
  }
  function setup(rows: unknown[]) {
    lineageEnv.GOOGLE_PURCHASE_LINEAGE_ENABLED = true;
    mockQueryRaw.mockResolvedValue([{ id: fence.subscriptionId, last_verified_at: readCompletedAt }]);
    (prisma.googlePurchaseAlias.findMany as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(rows);
    mockAliasFindFirst.mockResolvedValue(null);
  }
  it("revalidates the complete chain under lock even when the caller omits the feature flag", async () => {
    setup(aliases()); const effect = vi.fn(async () => "effect");
    await expect(withCurrentGooglePurchase(TENANT, fence, effect)).resolves.toEqual({ value: "effect" });
    const read = prisma.googlePurchaseAlias.findMany as unknown as ReturnType<typeof vi.fn>;
    expect(mockQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]!);
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(effect.mock.invocationCallOrder[0]!);
  });
  it("unknown metadata cannot reach an effect", async () => {
    setup(aliases(true)); const effect = vi.fn();
    expect(await withCurrentGooglePurchase(TENANT, fence, effect)).toBeNull(); expect(effect).not.toHaveBeenCalled();
  });
  it("contradictory evidence and ownership mismatches cannot reach an effect", async () => {
    const rows = aliases(); rows[0]!.lineagePredecessorDigest = `google:${"b".repeat(64)}`;
    setup(rows); const effect = vi.fn();
    await expect(withCurrentGooglePurchase(TENANT, fence, effect)).rejects.toMatchObject({ statusCode: 409 });
    rows[0]!.tenantId = "foreign";
    await expect(withCurrentGooglePurchase(TENANT, fence, effect)).rejects.toMatchObject({ statusCode: 409 });
    expect(effect).not.toHaveBeenCalled();
  });
  it("newer aliases and changed completion time still suppress complete older lineage", async () => {
    setup(aliases()); const effect = vi.fn();
    mockAliasFindFirst.mockResolvedValue({ tokenDigest: `google:${"d".repeat(64)}` });
    expect(await withCurrentGooglePurchase(TENANT, fence, effect)).toBeNull();
    mockQueryRaw.mockResolvedValue([{ id: fence.subscriptionId, last_verified_at: new Date(readCompletedAt.getTime() + 1) }]);
    await expect(withCurrentGooglePurchase(TENANT, fence, effect)).rejects.toMatchObject({ statusCode: 409 });
    expect(effect).not.toHaveBeenCalled();
  });
  it("disabled mode keeps the original omission fence and does not query new fields", async () => {
    setup(aliases()); lineageEnv.GOOGLE_PURCHASE_LINEAGE_ENABLED = false;
    const effect = vi.fn(async () => "ordinary");
    await expect(withCurrentGooglePurchase(TENANT, fence, effect)).resolves.toEqual({ value: "ordinary" });
    expect(prisma.googlePurchaseAlias.findMany).not.toHaveBeenCalled();
  });
});
