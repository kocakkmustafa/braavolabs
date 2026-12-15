// YENI-23: use the actual Google ownership lock, unique index and plan projection.
// No provider calls. Concurrent deliveries share one verified observation.
import { randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("Google entitlement event identity (Postgres)", () => {
  let db: PrismaClient;
  let ledger: typeof import("../../modules/billing/entitlement-ledger.service");
  let mapping: typeof import("../../modules/billing/entitlement-mapping");
  let context: typeof import("../../lib/tenant-context");
  const tenants: string[] = [];

  beforeAll(async () => {
    db = makeClient();
    ledger = await import("../../modules/billing/entitlement-ledger.service");
    mapping = await import("../../modules/billing/entitlement-mapping");
    context = await import("../../lib/tenant-context");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function seed() {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "Google ledger", slug: tenantId, plan: "FREE" } });
    const rootIdentity = "google:" + randomBytes(32).toString("hex");
    const receipt = {
      originalTransactionId: rootIdentity, status: "active" as const, autoRenew: true,
      startedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
    };
    const subscription = await db.mobileSubscription.create({ data: {
      tenantId, provider: "google", productId: "test", planTier: "TEAM", ...receipt,
    } });
    await db.googlePurchaseAlias.create({ data: {
      tenantId, mobileSubscriptionId: subscription.id, provider: "google",
      tokenDigest: rootIdentity, canonicalRootIdentity: rootIdentity, lineageState: "root",
      lineageVerifiedAt: subscription.lastVerifiedAt, lineageEvidenceSource: "play-subscriptionsv2-v1",
    } });
    const fence = {
      subscriptionId: subscription.id, rootIdentity, verifiedAliases: [rootIdentity],
      readCompletedAt: subscription.lastVerifiedAt,
    };
    const verify = (status: "active" | "paused", autoRenew = true) =>
      mapping.mapIapVerify("google", { ...receipt, status, autoRenew }, "TEAM", rootIdentity);
    const deliver = (event: ReturnType<typeof verify>) =>
      context.runWithTenant(tenantId, () => ledger.recordEntitlementEvent({ tenantId, ...event }, fence));
    const rows = () => db.entitlementEvent.findMany({
      where: { tenantId, source: "google" }, orderBy: { sourceTimestamp: "asc" },
    });
    return { verify, deliver, rows, receipt };
  }

  it("returns to auto-renew on exactly once even when two verifications race", async () => {
    const { verify, deliver, rows } = await seed();
    await deliver(verify("active"));
    await deliver(verify("active", false));
    await Promise.all([deliver(verify("active")), deliver(verify("active"))]);
    expect((await rows()).map(e => e.autoRenew)).toEqual([true, false, true]);
  });

  it("removes access again on the second pause without duplicating retries", async () => {
    const { verify, deliver, rows } = await seed();
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(await deliver(verify("active"))).toBe("TEAM");
      expect(await deliver(verify("paused"))).toBe("MANUAL_REVIEW");
      expect(await deliver(verify("paused"))).toBe("MANUAL_REVIEW");
    }
    expect((await rows()).map(e => e.type)).toEqual(["purchase", "revoke", "purchase", "revoke"]);
  });

  it("deduplicates an unchanged verification across an equivalent notification", async () => {
    const { verify, deliver, rows, receipt } = await seed();
    const notify = (autoRenew: boolean) => mapping.mapGoogleNotify({
      messageId: randomUUID(), publishTime: new Date(),
    }, { ...receipt, autoRenew }, "TEAM");
    await deliver(verify("active"));
    await deliver(notify(true));
    await deliver(verify("active"));
    expect(await rows()).toHaveLength(2);
    // A notification changing only the renewal bit must still allow re-entry.
    await deliver(notify(false));
    await deliver(verify("active"));
    expect((await rows()).map(e => e.autoRenew)).toEqual([true, true, false, true]);
  });

  it("never rekeys a delivered RTDN message as a new grant after a pause", async () => {
    const { verify, deliver, rows, receipt } = await seed();
    const notification = mapping.mapGoogleNotify({
      messageId: "verify:" + randomBytes(32).toString("hex"), publishTime: new Date(),
    }, receipt, "TEAM");
    expect(await deliver(notification)).toBe("TEAM");
    expect(await deliver(verify("paused"))).toBe("MANUAL_REVIEW");
    expect(await deliver(notification)).toBe("MANUAL_REVIEW");
    expect(await rows()).toHaveLength(2);
  });
});
