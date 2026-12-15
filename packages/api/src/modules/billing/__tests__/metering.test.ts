import { beforeEach, describe, expect, it, vi } from "vitest";

const usageMeterUpsert = vi.hoisted(() => vi.fn());
const usageMeterFindUnique = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());
const entitlementFindMany = vi.hoisted(() => vi.fn());
const queryRawMock = vi.hoisted(() => vi.fn());
const executeRawMock = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    usageMeter: {
      upsert: (...args: unknown[]) => usageMeterUpsert(...args),
      findUnique: (...args: unknown[]) => usageMeterFindUnique(...args),
    },
    tenant: { findUnique: (...args: unknown[]) => tenantFindUnique(...args) },
    entitlementEvent: { findMany: (...args: unknown[]) => entitlementFindMany(...args) },
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({
    $queryRaw: (...args: unknown[]) => queryRawMock(...args),
    $executeRaw: (...args: unknown[]) => executeRawMock(...args),
  }),
}));

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const envMock = vi.hoisted(() => ({ BYPASS_BILLING: false }));
vi.mock("../../../config/env", () => ({ env: envMock }));

import { checkQuota, claimQuota, incrementMeter, releaseQuota } from "../metering";
import { idDigest } from "../log-digest";
import { logger } from "../../../lib/logger";

const TENANT = "tenant-1";

beforeEach(() => {
  vi.clearAllMocks();
  envMock.BYPASS_BILLING = false;
  usageMeterUpsert.mockResolvedValue({ value: 1 });
  usageMeterFindUnique.mockResolvedValue(null);
  entitlementFindMany.mockResolvedValue([]);
});

function entitlement(overrides: Record<string, unknown> = {}) {
  return {
    id: "local-google-grant",
    tenantId: TENANT,
    source: "google",
    streamId: "local-google-stream",
    sourceTimestamp: new Date("2026-08-01T00:00:00Z"),
    type: "purchase",
    planTier: "INDIVIDUAL",
    expiresAt: new Date(Date.now() - 1_000),
    autoRenew: true,
    ...overrides,
  };
}

describe("ledger authority at paid gates", () => {
  it("denies a run after ledger expiry despite a stale paid tenant.plan and no new RTDN", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL" });
    entitlementFindMany.mockResolvedValue([entitlement()]);

    await expect(claimQuota(TENANT, "runs")).resolves.toEqual({ claimed: false, value: 0, limit: 0 });
    await expect(checkQuota(TENANT, "runs")).resolves.toEqual({ allowed: false, remaining: 0, limit: 0 });
    expect(usageMeterUpsert).not.toHaveBeenCalled();
    expect(entitlementFindMany).toHaveBeenCalledWith({ where: { tenantId: TENANT } });
  });

  it("keeps a still-active Stripe stream granting after a mobile stream expires", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "TEAM" });
    entitlementFindMany.mockResolvedValue([
      entitlement(),
      entitlement({ id: "local-stripe-grant", source: "stripe", streamId: "local-stripe-stream", planTier: "TEAM", expiresAt: new Date(Date.now() + 60_000) }),
    ]);

    await expect(claimQuota(TENANT, "runs")).resolves.toEqual({ claimed: true, value: -1, limit: -1 });
    await expect(checkQuota(TENANT, "runs")).resolves.toEqual({ allowed: true, remaining: -1, limit: -1 });
  });

  it("denies manual-review-only ledger history despite a stale paid tenant.plan", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "TEAM" });
    entitlementFindMany.mockResolvedValue([entitlement({ planTier: "BUSINESS", expiresAt: new Date(Date.now() + 60_000) })]);

    await expect(claimQuota(TENANT, "runs")).resolves.toEqual({ claimed: false, value: 0, limit: 0 });
    expect(usageMeterUpsert).not.toHaveBeenCalled();
  });

  it("reports a telemetry increment as exceeded when the paid ledger has expired", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL" });
    entitlementFindMany.mockResolvedValue([entitlement()]);

    await expect(incrementMeter(TENANT, "runs")).resolves.toEqual({ value: 1, limit: 0, exceeded: true });
  });
});

describe("subscription-only metering", () => {
  it.each(["INDIVIDUAL", "TEAM", "CREATOR", "PRO"])(
    "%s has no plan-funded run quota; usage is telemetry only",
    async (plan) => {
      tenantFindUnique.mockResolvedValue({ plan });
      const result = await claimQuota(TENANT, "runs");
      expect(result).toEqual({ claimed: true, value: -1, limit: -1 });
      expect(usageMeterUpsert).toHaveBeenCalledTimes(1);
      expect(queryRawMock).not.toHaveBeenCalled();
    },
  );

  it.each(["model_tokens", "inference_cost_usd", "provider_calls"])(
    "%s can be counted but never becomes a bundled entitlement",
    async (metric) => {
      tenantFindUnique.mockResolvedValue({ plan: "TEAM" });
      const result = await claimQuota(TENANT, metric);
      expect(result).toEqual({ claimed: true, value: -1, limit: -1 });
      expect(queryRawMock).not.toHaveBeenCalled();
    },
  );

  it.each([null, { plan: "FREE" }, { plan: "BUSINESS" }, { plan: "UNKNOWN" }])(
    "missing or ambiguous plan %# fails closed before a run is claimed",
    async (tenant) => {
      tenantFindUnique.mockResolvedValue(tenant);
      const result = await claimQuota(TENANT, "runs");
      expect(result).toEqual({ claimed: false, value: 0, limit: 0 });
      expect(queryRawMock).not.toHaveBeenCalled();
      expect(usageMeterUpsert).not.toHaveBeenCalled();
    },
  );

  it("read-only quota state is unlimited for canonical plans and closed for manual review", async () => {
    tenantFindUnique.mockResolvedValueOnce({ plan: "INDIVIDUAL" });
    await expect(checkQuota(TENANT, "runs")).resolves.toEqual({ allowed: true, remaining: -1, limit: -1 });

    tenantFindUnique.mockResolvedValueOnce({ plan: "MANUAL_REVIEW" });
    await expect(checkQuota(TENANT, "runs")).resolves.toEqual({ allowed: false, remaining: 0, limit: 0 });
  });

  it("incrementMeter marks a manual-review run as exceeded instead of treating zero as unlimited", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "MANUAL_REVIEW" });
    usageMeterUpsert.mockResolvedValue({ value: 1 });
    await expect(incrementMeter(TENANT, "runs")).resolves.toEqual({ value: 1, limit: 0, exceeded: true });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ tenantDigest: idDigest(TENANT), value: 1, limit: 0 }),
      expect.stringMatching(/exceeded/i),
    );
  });
});

describe("quota bookkeeping safety", () => {
  it("billing bypass remains an explicit development-only short circuit", async () => {
    envMock.BYPASS_BILLING = true;
    await expect(claimQuota(TENANT, "runs")).resolves.toEqual({ claimed: true, value: -1, limit: -1 });
    expect(tenantFindUnique).not.toHaveBeenCalled();
  });

  it("release is clamped and scoped; a DB error remains non-fatal", async () => {
    executeRawMock.mockResolvedValueOnce(1);
    await releaseQuota(TENANT, "runs");
    expect(executeRawMock).toHaveBeenCalledTimes(1);

    executeRawMock.mockRejectedValueOnce(new Error("connection reset"));
    await expect(releaseQuota(TENANT, "runs")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ tenantDigest: idDigest(TENANT), metric: "runs" }),
      expect.stringMatching(/releaseQuota failed/i),
    );
  });
});

describe("BRA-331: metering logs carry a tenant digest, never the raw tenant id", () => {
  const RAW = "tenant-raw-id-4711";

  function expectDigestOnly(call: unknown[]) {
    const fields = call[0] as Record<string, unknown>;
    expect(fields).not.toHaveProperty("tenantId");
    expect(JSON.stringify(fields)).not.toContain(RAW);
    expect(fields.tenantDigest).toBe(idDigest(RAW));
  }

  it("incrementMeter usage-limit warning", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "MANUAL_REVIEW" });
    usageMeterUpsert.mockResolvedValue({ value: 1 });
    await incrementMeter(RAW, "runs");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expectDigestOnly(vi.mocked(logger.warn).mock.calls[0]!);
  });

  it("claimQuota manual-review refusal", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "MANUAL_REVIEW" });
    await expect(claimQuota(RAW, "runs")).resolves.toMatchObject({ claimed: false, limit: 0 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expectDigestOnly(vi.mocked(logger.warn).mock.calls[0]!);
  });

  it("claimQuota over-limit refusal", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "FREE" });
    queryRawMock.mockResolvedValueOnce([]);
    usageMeterFindUnique.mockResolvedValue({ value: 99999 });
    const result = await claimQuota(RAW, "runs");
    expect(result.claimed).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expectDigestOnly(vi.mocked(logger.warn).mock.calls[0]!);
  });

  it("releaseQuota failure", async () => {
    executeRawMock.mockRejectedValueOnce(new Error("connection reset"));
    await releaseQuota(RAW, "runs");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expectDigestOnly(vi.mocked(logger.warn).mock.calls[0]!);
  });
});
