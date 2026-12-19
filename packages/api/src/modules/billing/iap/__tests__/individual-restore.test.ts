import { describe, expect, it, vi } from "vitest";
import { restoreOwnedApple } from "../restore-owned";

const fixture = vi.hoisted(() => {
  const chain = {
    tenantId: "original", originalTransactionId: "synthetic-chain",
    productId: "com.braavolabs.creator.yearly", provider: "apple",
    storeEnvironment: "production", planTier: "CREATOR",
  };
  const tx = {
    mobileSubscription: {
      findFirst: vi.fn(({ where }) => Object.entries(chain).every(([key, value]) => where[key] === value)
        ? { id: "subscription", status: "expired", expiresAt: new Date(0) } : null),
      updateMany: vi.fn(() => ({ count: 1 })),
    },
    entitlementEvent: { count: () => 0, findFirst: () => null, create: vi.fn() },
    tenant: { findUniqueOrThrow: () => ({ plan: "FREE" }), update: vi.fn() },
    activityLog: { create: vi.fn() },
  };
  const verify = vi.fn(() => ({
    ...chain, status: "active", autoRenew: true, expiresAt: new Date(Date.now() + 86400000),
  }));
  return { tx, chain, verify };
});

vi.mock("../../../../lib/db", () => ({
  prisma: fixture.tx, tenantTx: (callback: (tx: typeof fixture.tx) => Promise<boolean>) => callback(fixture.tx),
}));
vi.mock("../apple", () => ({ verifyOwnedAppleSubscription: fixture.verify }));
vi.mock("../../entitlement-ledger.service", () => ({
  lockTenantRow: vi.fn(), getEffectivePlan: () => "INDIVIDUAL",
}));

describe("Individual legacy restore", () => {
  it("only refreshes the linked account and retains the historical ledger identity", async () => {
    const { tx, chain, verify } = fixture;
    const { originalTransactionId, productId } = chain;
    const request = { originalTransactionId, productId };
    for (const id of ["", "unknown", "com.braavolabs.business.monthly"]) {
      expect(await restoreOwnedApple("original", "actor", { ...request, productId: id })).toBe(false);
    }
    expect(tx.mobileSubscription.findFirst).not.toHaveBeenCalled();
    expect(await restoreOwnedApple("other", "other-actor", request)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(tx.mobileSubscription.updateMany).not.toHaveBeenCalled();
    expect(tx.entitlementEvent.create).not.toHaveBeenCalled();
    expect(tx.tenant.update).not.toHaveBeenCalled();

    expect(await restoreOwnedApple("original", "actor", request)).toBe(true);
    expect(verify).toHaveBeenCalledWith(originalTransactionId, productId);
    expect(tx.mobileSubscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining(chain),
    }));
    expect(tx.entitlementEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: "original", planTier: "CREATOR" }),
    });
    expect(tx.tenant.update).toHaveBeenCalledWith({
      where: { id: "original" }, data: { plan: "INDIVIDUAL" },
    });
  });
});
