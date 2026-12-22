/**
 * SMALL-1: `usage_meters.period_start` is `timestamp WITHOUT time zone` and holds UTC wall-clock
 * values. The raw SQL in `claimQuota` / `releaseQuota` passed a JS Date, which PostgreSQL converts
 * with the SESSION time zone: on a non-UTC session `releaseQuota` matched no row (the run quota was
 * never given back, silently) and `claimQuota` wrote a shifted period_start. Real Postgres, same
 * code path as production, once per session time zone (TEST_DATABASE_URL unset: skipped locally).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const zones = ["UTC", "Europe/Istanbul", "America/Los_Angeles", "Pacific/Auckland"];
const d = hasTestDb ? describe : describe.skip;

for (const zone of zones) {
  d(`quota meter on a ${zone} database session (real Postgres)`, () => {
    let db: PrismaClient;
    let appPrisma: PrismaClient;
    const tenants: string[] = [];
    let meter: typeof import("../../modules/billing/metering");
    let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
    const utcMonthStart = () => {
      const n = new Date();
      return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1));
    };

    beforeAll(async () => {
      bindEnvToTestDb();
      // Every connection of the code under test starts in this time zone (libpq startup option).
      const u = new URL(process.env.DATABASE_URL!);
      u.searchParams.set("options", `-c TimeZone=${zone}`);
      process.env.DATABASE_URL = u.toString();
      process.env.BYPASS_BILLING = "false";
      db = makeClient();
      vi.resetModules(); // a fresh Prisma pool per zone: the zone is fixed when a connection opens
      meter = await import("../../modules/billing/metering");
      ({ runWithTenant } = await import("../../lib/tenant-context"));
      ({ prisma: appPrisma } = await import("../../lib/db"));
      const [{ TimeZone }] = await appPrisma.$queryRaw<Array<{ TimeZone: string }>>`SHOW timezone`;
      expect(TimeZone).toBe(zone);
    });
    afterAll(async () => { await dropTenants(db, tenants); await db.$disconnect(); await appPrisma?.$disconnect(); });

    async function tenant(plan: "INDIVIDUAL" | "FREE" = "INDIVIDUAL") {
      const seed = await seedTenant(db, "mtz");
      tenants.push(seed.tenantId);
      if (plan !== "INDIVIDUAL") await db.tenant.update({ where: { id: seed.tenantId }, data: { plan } });
      return seed.tenantId;
    }
    const row = (tenantId: string) =>
      db.$queryRaw<Array<{ value: number; ps: string }>>`
        SELECT value, to_char(period_start, 'YYYY-MM-DD"T"HH24:MI:SS') AS ps FROM usage_meters
        WHERE tenant_id = ${tenantId} AND metric = 'runs'`;

    it("claimQuota stores the UTC month start; releaseQuota gives the unit back", async () => {
      const t = await tenant();
      const claim = await runWithTenant(t, () => meter.claimQuota(t, "runs"));
      expect(claim.claimed).toBe(true);
      const rows = await row(t);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.ps).toBe(utcMonthStart().toISOString().slice(0, 19));
      // The Prisma ORM reads the same row by its key.
      const viaOrm = await db.usageMeter.findUnique({
        where: { tenantId_metric_periodStart: { tenantId: t, metric: "runs", periodStart: utcMonthStart() } },
      });
      expect(viaOrm?.value).toBe(1);

      await runWithTenant(t, () => meter.claimQuota(t, "runs"));
      expect((await row(t))[0]!.value).toBe(2);
      await runWithTenant(t, () => meter.releaseQuota(t, "runs"));
      expect((await row(t))[0]!.value).toBe(1);
      await runWithTenant(t, () => meter.releaseQuota(t, "runs"));
      await runWithTenant(t, () => meter.releaseQuota(t, "runs"));
      expect((await row(t))[0]!.value).toBe(0); // clamped at 0
    });

    it("the raw INSERT … ON CONFLICT path (claim inside a transaction, as the run routes do) stores the UTC month start", async () => {
      const t = await tenant();
      const { tenantTx } = await import("../../lib/db");
      const first = await runWithTenant(t, () => tenantTx((tx) => meter.claimQuota(t, "runs", tx)));
      const second = await runWithTenant(t, () => tenantTx((tx) => meter.claimQuota(t, "runs", tx)));
      expect([first.claimed, second.claimed]).toEqual([true, true]);
      const rows = await row(t);
      expect(rows).toHaveLength(1); // the second claim hit ON CONFLICT on the same key
      expect(rows[0]!.value).toBe(2);
      expect(rows[0]!.ps).toBe(utcMonthStart().toISOString().slice(0, 19));
      await runWithTenant(t, () => meter.releaseQuota(t, "runs"));
      expect((await row(t))[0]!.value).toBe(1);
    });

    it("claim and release share the row an ORM write (incrementMeter) created", async () => {
      const t = await tenant();
      await runWithTenant(t, () => meter.incrementMeter(t, "runs", 3));
      await runWithTenant(t, () => meter.claimQuota(t, "runs"));
      const rows = await row(t);
      expect(rows).toHaveLength(1); // no second, time-zone-shifted row
      expect(rows[0]!.value).toBe(4);
      await runWithTenant(t, () => meter.releaseQuota(t, "runs", 2));
      expect((await row(t))[0]!.value).toBe(2);
    });

    it("release never touches another tenant's meter", async () => {
      const a = await tenant();
      const b = await tenant();
      await runWithTenant(a, () => meter.claimQuota(a, "runs"));
      await runWithTenant(b, () => meter.claimQuota(b, "runs"));
      await runWithTenant(a, () => meter.releaseQuota(a, "runs"));
      expect((await row(a))[0]!.value).toBe(0);
      expect((await row(b))[0]!.value).toBe(1);
    });

    it("the refusal path (over limit) still reads the current value", async () => {
      const t = await tenant("FREE");
      const { PLAN_LIMITS } = await import("@ai-company-os/core");
      const limit = PLAN_LIMITS.FREE.maxRunsPerMonth;
      if (limit <= 0 || limit > 50) return; // only meaningful for a small positive cap
      await db.usageMeter.create({
        data: { id: randomUUID(), tenantId: t, metric: "runs", value: limit, periodStart: utcMonthStart(),
          periodEnd: new Date(Date.UTC(utcMonthStart().getUTCFullYear(), utcMonthStart().getUTCMonth() + 1, 1)) },
      });
      const res = await runWithTenant(t, () => meter.claimQuota(t, "runs"));
      expect(res).toMatchObject({ claimed: false, value: limit });
      expect((await row(t))[0]!.value).toBe(limit);
    });
  });
}
