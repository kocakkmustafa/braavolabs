// BRA-298. Real PostgreSQL for both role passes. No Apple connection.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const verify = vi.hoisted(() => vi.fn());
vi.mock("../../modules/billing/iap/apple", () => ({ verifyOwnedAppleSubscription: verify }));

const productId = "com.braavolabs.individual.monthly";
const hour = 3600_000;
describe.skipIf(!hasTestDb)("BRA-298 owned Apple restore", () => {
  let db: ReturnType<typeof makeClient>;
  let service: typeof import("../../modules/billing/iap/restore-owned");
  let context: typeof import("../../lib/tenant-context");
  let mapping: typeof import("../../modules/billing/entitlement-mapping");
  const tenants: string[] = [];
  beforeAll(async () => {
    db = makeClient();
    service = await import("../../modules/billing/iap/restore-owned");
    context = await import("../../lib/tenant-context");
    mapping = await import("../../modules/billing/entitlement-mapping");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function seed() {
    verify.mockReset();
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: "restore", plan: "FREE" } });
    const originalTransactionId = BigInt("0x" + randomUUID().replaceAll("-", "")).toString();
    const row = await db.mobileSubscription.create({ data: {
      originalTransactionId, tenantId, provider: "apple", productId, status: "expired", planTier: "CREATOR",
      storeEnvironment: "production", startedAt: new Date(Date.now() - 24 * hour), expiresAt: new Date(Date.now() - hour),
    } });
    const answer = { originalTransactionId, startedAt: row.startedAt, status: "active", storeEnvironment: "production",
      expiresAt: new Date(Date.now() + hour), autoRenew: true };
    verify.mockResolvedValue(answer);
    const run = (tenant = tenantId, id = originalTransactionId, sku = productId) => context.runWithTenant(tenant, () =>
      service.restoreOwnedApple(tenant, "test-user", { originalTransactionId: id, productId: sku }));
    const events = () => db.entitlementEvent.findMany({ where: { tenantId } });
    const subscription = () => db.mobileSubscription.findUniqueOrThrow({ where: { id: row.id, tenantId } });
    const plan = async () => (await db.tenant.findUniqueOrThrow({ where: { id: tenantId } })).plan;
    return { tenantId, run, row, answer, events, subscription, plan };
  }

  it("cannot claim a new, foreign, mismatched or non-production chain", async () => {
    const a = await seed();
    const b = await seed();
    expect(await a.run(a.tenantId, "789")).toBe(false);
    expect(await a.run(b.tenantId)).toBe(false);
    expect(await a.run(a.tenantId, a.row.originalTransactionId, "com.braavolabs.team.monthly")).toBe(false);
    for (const storeEnvironment of ["sandbox", null, "other"]) {
      await db.mobileSubscription.update({ where: { id: a.row.id, tenantId: a.tenantId }, data: { storeEnvironment } });
      expect(await a.run()).toBe(false);
    }
    expect(verify).not.toHaveBeenCalled();
    expect(await a.events()).toEqual([]);
    expect(await b.events()).toEqual([]);
    expect(await db.mobileSubscription.count({ where: { tenantId: a.tenantId } })).toBe(1);
  });

  it("restores once despite concurrent and repeated submissions", async () => {
    const s = await seed();
    expect((await Promise.all([s.run(), s.run()])).sort()).toEqual([false, true]);
    expect(await s.run()).toBe(false);
    expect(await s.plan()).toBe("INDIVIDUAL");
    expect(await s.subscription()).toMatchObject({ status: "active", expiresAt: s.answer.expiresAt, latestReceipt: null });
    expect(await s.events()).toMatchObject([{ source: "apple", planTier: "CREATOR", storeEnvironment: "production" }]);
    const logs = await db.activityLog.findMany({ where: { tenantId: s.tenantId } });
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(s.row.originalTransactionId);
  });

  it("leaves an intervening revocation intact even on the first replay", async () => {
    const s = await seed();
    verify.mockImplementationOnce(async () => {
      await db.mobileSubscription.update({ where: { id: s.row.id, tenantId: s.tenantId }, data: { status: "revoked" } });
      return s.answer;
    });
    expect(await s.run()).toBe(false);
    expect(await s.run()).toBe(false);
    expect((await s.subscription()).status).toBe("revoked");
    expect(await s.events()).toEqual([]);
    expect(await s.plan()).toBe("FREE");
  });

  it.each([-hour, hour])("rejects a ledger change during verification regardless of source time %i", async (delta) => {
    const s = await seed();
    verify.mockImplementationOnce(async () => {
      await db.entitlementEvent.create({ data: {
        tenantId: s.tenantId, source: "apple", sourceEventId: randomUUID(), type: "revoke",
        streamId: mapping.iapLedgerStreamId("apple", s.row.originalTransactionId), sourceTimestamp: new Date(Date.now() + delta),
      } });
      return s.answer;
    });
    expect(await s.run()).toBe(false);
    expect(await s.events()).toMatchObject([{ type: "revoke" }]);
    expect(await s.subscription()).toEqual(s.row);
    expect(await s.plan()).toBe("FREE");
  });

  it("does not shorten an existing period or treat a provider miss as a revocation", async () => {
    const s = await seed();
    const row = await db.mobileSubscription.update({ where: { id: s.row.id, tenantId: s.tenantId },
      data: { status: "active", expiresAt: new Date(Date.now() + 2 * hour) } });
    expect(await s.run()).toBe(false);
    verify.mockResolvedValueOnce(null);
    expect(await s.run()).toBe(false);
    expect(await s.subscription()).toEqual(row);
    expect(await s.events()).toEqual([]);
  });

  it.each(["TEAM", "BUSINESS", "ENTERPRISE"] as const)("rolls back the entire write for a stronger or unmapped legacy %s", async (plan) => {
    const s = await seed();
    await db.tenant.update({ where: { id: s.tenantId }, data: { plan } });
    await expect(s.run()).rejects.toThrow("cannot safely project");
    expect(await s.subscription()).toEqual(s.row);
    expect(await s.events()).toEqual([]);
    expect(await s.plan()).toBe(plan);
    expect(await db.activityLog.count({ where: { tenantId: s.tenantId } })).toBe(0);
  });

  it.each([["CREATOR", false], ["PRO", true]] as const)("repairs a stale ledger when only the row was refreshed (%s, %s)", async (planTier, autoRenew) => {
    const s = await seed();
    await db.mobileSubscription.update({ where: { id: s.row.id, tenantId: s.tenantId },
      data: { status: "active", expiresAt: s.answer.expiresAt } });
    await db.entitlementEvent.create({ data: {
      tenantId: s.tenantId, source: "apple", sourceEventId: randomUUID(), type: "renewal",
      streamId: mapping.iapLedgerStreamId("apple", s.row.originalTransactionId), sourceTimestamp: new Date(Date.now() - hour),
      expiresAt: s.answer.expiresAt, planTier, autoRenew, storeEnvironment: "production",
    } });
    expect(await s.run()).toBe(true);
    expect(await s.run()).toBe(false);
    expect(await s.plan()).toBe("INDIVIDUAL");
    expect(await s.events()).toHaveLength(2);
  });

  it("repairs a lost projection without duplicating the existing event", async () => {
    const s = await seed();
    expect(await s.run()).toBe(true);
    await db.tenant.update({ where: { id: s.tenantId }, data: { plan: "FREE" } });
    expect(await s.run()).toBe(true);
    expect(await s.run()).toBe(false);
    expect(await s.plan()).toBe("INDIVIDUAL");
    expect(await s.events()).toHaveLength(1);
  });
});
