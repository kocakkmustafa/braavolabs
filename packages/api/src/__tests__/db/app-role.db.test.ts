/**
 * BRA-174 — the API's database traffic as the RESTRICTED runtime role `aicos_app`
 * (real Postgres; skips unless BOTH TEST_DATABASE_URL (schema owner, seeds and
 * assertions) and TEST_RUNTIME_DATABASE_URL (`aicos_app`, the code under test) are set).
 *
 * Why it exists: every other DB test connects as the migration owner, a superuser in the
 * CI container, so row-level security never applies to the code under test. This file is
 * the part of the suite that proves what the role switch (packages/db/docs/app-role-cutover.md in PR #302) does
 * to real code paths BEFORE it happens in production:
 *
 *   1. the role really is restricted (facts, not names);
 *   2. what a denied statement looks like in the logs (design §5 (c)): Prisma's own error
 *      event and the pino serialisation of the thrown error, for both denial shapes
 *      (missing table privilege, row-level security violation);
 *   3. two real flows that the switch is known to break (BRA-179 referral redeem,
 *      BRA-180 template rating). A flow that is still broken is asserted as `it.fails`: the file is
 *      green while it is broken, and turns RED the day a fix lands, so the marker must be removed
 *      with the fix (the assertions then become the regression test). BRA-179 and BRA-180 are
 *      both FIXED (plain tests).
 *
 * Run locally (throwaway database only; see db-harness.ts for the owner database):
 *   psql -d <db> -f packages/db/scripts/app-role-setup.sql
 *   psql -d <db> -c "ALTER ROLE aicos_app LOGIN PASSWORD '<throwaway>'"
 *   TEST_RUNTIME_DATABASE_URL=postgresql://aicos_app:<throwaway>@localhost:5432/<db> \
 *     TEST_DATABASE_URL=<owner url> pnpm --filter @ai-company-os/api test:db
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import pino from "pino";
import { randomUUID } from "node:crypto";
import {
  TEST_RUNTIME_DB_URL, bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, makeClient, seedTenant,
} from "./db-harness";

// The CI step that runs this file sets REQUIRE_APP_ROLE_TESTS=1: a skipped file is exit 0, so
// without this gate a typo in the variable name would turn the whole check silently green.
if (process.env.REQUIRE_APP_ROLE_TESTS === "1") {
  it("the restricted-role tests were configured (not silently skipped)", () => {
    expect(hasRuntimeRoleDb, "TEST_RUNTIME_DATABASE_URL / TEST_DATABASE_URL unset").toBe(true);
  });
}

bindEnvToTestDb(); // DATABASE_URL = the runtime role: the code under test connects as aicos_app

const d = hasRuntimeRoleDb ? describe : describe.skip;

/** SQLSTATE and message of whatever Prisma threw, in every shape it uses. */
function denial(err: unknown): { code: string; message: string } {
  const e = err as { code?: string; meta?: { code?: string; message?: string }; message?: string };
  return { code: String(e?.meta?.code ?? e?.code ?? ""), message: String(e?.message ?? err) };
}

d("restricted runtime role aicos_app (real Postgres)", () => {
  let owner: PrismaClient;
  let app: PrismaClient;
  const prismaErrorEvents: string[] = [];

  beforeAll(async () => {
    owner = makeClient();
    await owner.$connect();
    const u = new URL(TEST_RUNTIME_DB_URL!);
    u.searchParams.set("connection_limit", "4");
    app = new PrismaClient({
      datasources: { db: { url: u.toString() } },
      // Same level as production (lib/db.ts: ["error"]) but as events so the test can read them.
      log: [{ emit: "event", level: "error" }],
    });
    (app as unknown as { $on: (e: "error", cb: (x: { message: string }) => void) => void })
      .$on("error", (x) => prismaErrorEvents.push(x.message));
    await app.$connect();
  }, 60_000);
  afterAll(async () => {
    await app?.$disconnect();
    await owner?.$disconnect();
  });

  describe("1. the role is restricted", () => {
    afterAll(async () => {
      // Only needed if the role were over-privileged and the CREATE below had succeeded.
      await owner.$executeRawUnsafe(`DROP TABLE IF EXISTS public.zz_app_role_probe`);
    });

    // The TRUNCATE probe is a table created by the OWNER inside a transaction that is never committed:
    // it gets the role's default privileges (DML only, no TRUNCATE) and never exists for other test
    // files that GRANT on "all tables". Nothing real is touched even if the role were over-privileged
    // or this file were pointed at the wrong database.
    it("cannot: truncate a table created by the owner (42501; the probe table is rolled back)", async () => {
      const err = await owner.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`CREATE TABLE public.zz_app_role_truncate_probe (x int)`);
        await tx.$executeRawUnsafe(`SET LOCAL ROLE aicos_app`);
        await tx.$executeRawUnsafe(`TRUNCATE public.zz_app_role_truncate_probe`);
      }).then(() => null, (e: unknown) => e);
      expect(err, "TRUNCATE must be refused").not.toBeNull();
      expect(denial(err).code).toBe("42501");
    });

    it("is not a superuser, has no BYPASSRLS and owns nothing", async () => {
      const [r] = await app.$queryRaw<{ u: string; s: boolean; b: boolean; owned: bigint }[]>`
        SELECT current_user::text AS u, r.rolsuper AS s, r.rolbypassrls AS b,
               (SELECT count(*) FROM pg_class c WHERE c.relowner = r.oid) AS owned
          FROM pg_roles r WHERE r.rolname = current_user`;
      expect({ u: r.u, s: r.s, b: r.b, owned: Number(r.owned) }).toEqual({ u: "aicos_app", s: false, b: false, owned: 0 });
    });

    it.each([
      ["reads the migration ledger", `SELECT 1 FROM public._prisma_migrations LIMIT 1`],
      ["creates a table", `CREATE TABLE public.zz_app_role_probe (x int)`],
    ])("cannot: %s (42501)", async (_what, sql) => {
      const err = await app.$executeRawUnsafe(sql).then(() => null, (e: unknown) => e);
      expect(err, "the statement must be refused").not.toBeNull();
      expect(denial(err).code).toBe("42501");
    });
  });

  describe("2. how a denial is logged (design §5 (c))", () => {
    it("missing table privilege: Prisma's error event and the pino error serialiser both carry SQLSTATE or message", async () => {
      prismaErrorEvents.length = 0;
      const err = await app.$queryRawUnsafe(`SELECT * FROM public._prisma_migrations`).then(() => null, (e: unknown) => e);
      expect(err).not.toBeNull();
      const logged = JSON.stringify(pino.stdSerializers.err(err as Error));
      // eslint-disable-next-line no-console
      console.info("[BRA-174 (c)] privilege denial · name=%s · message tail=%s · prisma error events=%d",
        (err as Error).name, (err as Error).message.slice(-260).replace(/\n/g, " "), prismaErrorEvents.length);
      expect(denial(err).code).toBe("42501");
      expect(logged).toMatch(/42501/);
      expect(logged).toMatch(/permission denied/i);
    });

    it("row-level security violation (write for another tenant while bound): same checks", async () => {
      const A = await seedTenant(owner, "approle-log-a");
      const B = await seedTenant(owner, "approle-log-b");
      try {
        prismaErrorEvents.length = 0;
        const err = await app.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${A.tenantId}, true)`;
          await tx.activityLog.create({
            data: { id: randomUUID(), tenantId: B.tenantId, actor: "approle-log", action: "x", resource: "x", resourceId: "x" },
          });
        }).then(() => null, (e: unknown) => e);
        expect(err, "a write for another tenant must be refused while bound").not.toBeNull();
        const logged = JSON.stringify(pino.stdSerializers.err(err as Error));
        // eslint-disable-next-line no-console
        console.info("[BRA-174 (c)] RLS denial · name=%s · message tail=%s · prisma error events=%d",
          (err as Error).name, (err as Error).message.slice(-260).replace(/\n/g, " "), prismaErrorEvents.length);
        expect(logged).toMatch(/42501/);
        expect(logged).toMatch(/row-level security/i);
      } finally {
        await dropTenants(owner, [A.tenantId, B.tenantId]);
      }
    });
  });

  describe("3. flows the role switch used to break", () => {
    // `it.fails` passes on ANY failure, so each flow also has a normal test that pins the exact
    // broken outcome and its cause. The day a fix lands BOTH turn red: remove the "today" test and
    // the `.fails` marker together; the intended-behaviour assertions then stay as the regression test.
    const SECRET = "approle-test-secret-at-least-32-chars-long-xx";
    let server: http.Server;
    let baseUrl: string;
    const tenants: string[] = [];
    const templates: string[] = [];
    const codes: string[] = [];
    let referrer: string;
    let redeemer: string;
    let redeemerUser: string;

    beforeAll(async () => {
      process.env.JWT_SECRET = SECRET;
      const mk = async (label: string) => {
        const s = await seedTenant(owner, label);
        tenants.push(s.tenantId);
        const userId = randomUUID();
        await owner.user.create({
          data: { id: userId, tenantId: s.tenantId, email: `${label}-${s.tenantId.slice(0, 8)}@probe.test`, passwordHash: "x", name: label, role: "OWNER" },
        });
        return { tenantId: s.tenantId, userId };
      };
      referrer = (await mk("approle-ref-a")).tenantId;
      const b = await mk("approle-ref-b");
      redeemer = b.tenantId; redeemerUser = b.userId;

      const { growthRouter } = await import("../../modules/growth/router");
      const app2 = express();
      app2.use(express.json());
      app2.use("/api/v1/growth", growthRouter);
      app2.use((err: any, _q: any, res: any, _n: any) =>
        res.status(err?.statusCode ?? err?.status ?? 500).json({ error: err?.message ?? "error" }));
      server = http.createServer(app2);
      await new Promise<void>((r) => server.listen(0, r));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }, 60_000);
    afterAll(async () => {
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
      for (const id of templates) await owner.companyTemplate.delete({ where: { id } }).catch(() => undefined);
      for (const c of codes) await owner.referral.deleteMany({ where: { referralCode: c } }).catch(() => undefined);
      await dropTenants(owner, tenants);
    });

    async function newReferral(): Promise<string> {
      const code = `AICOS-T${randomUUID().slice(0, 8).toUpperCase()}`;
      codes.push(code);
      await owner.referral.create({ data: { referrerTenantId: referrer, referralCode: code, status: "PENDING" } });
      return code;
    }
    async function redeem(code: string, as: { userId: string; tenantId: string } = { userId: redeemerUser, tenantId: redeemer }): Promise<number> {
      const token = jwt.sign({ userId: as.userId, tenantId: as.tenantId, role: "OWNER" }, SECRET, { expiresIn: "1h" });
      const res = await fetch(`${baseUrl}/api/v1/growth/referral/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ code }),
      });
      return res.status;
    }
    /** A template installed by both tenants, rated 5 by the referrer tenant (so the true average after a 1 is 3 over 2). */
    async function newRatedTemplate(): Promise<string> {
      const t = await owner.companyTemplate.create({
        data: { slug: `approle-${randomUUID().slice(0, 8)}`, name: "approle", vendor: "t", description: "d", snapshot: {} },
      });
      templates.push(t.id);
      await owner.templateInstall.createMany({ data: [{ templateId: t.id, tenantId: referrer }, { templateId: t.id, tenantId: redeemer }] });
      await owner.templateRating.create({ data: { templateId: t.id, tenantId: referrer, rating: 5 } });
      await owner.companyTemplate.update({ where: { id: t.id }, data: { ratingAvg: 5, ratingCount: 1 } });
      return t.id;
    }
    async function rateAsRedeemer(templateId: string): Promise<{ avg: number | undefined; count: number | undefined }> {
      const { rateTemplate } = await import("../../modules/templates/templates.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await runWithTenant(redeemer, () => rateTemplate(templateId, redeemer, 1));
      const t = await owner.companyTemplate.findUnique({ where: { id: templateId } });
      return { avg: t?.ratingAvg, count: t?.ratingCount };
    }

    // BRA-179 (fixed): the redeem claims the code and rewards the referrer in ONE transaction bound
    // to the referrer, then rewards the redeemer in a second one bound to the redeemer.
    it("BRA-179: redeeming a referral code rewards both tenants and finishes the flow", async () => {
      const code = await newReferral();
      expect(await redeem(code)).toBe(200);
      const meter = await owner.usageMeter.findFirst({ where: { tenantId: referrer, metric: "bonus_runs" } });
      expect(meter?.value).toBe(5);
      expect((await owner.usageMeter.findFirst({ where: { tenantId: redeemer, metric: "bonus_runs" } }))?.value).toBe(5);
      const ref = await owner.referral.findUnique({ where: { referralCode: code } });
      expect({ status: ref?.status, rewardApplied: ref?.rewardApplied, referred: ref?.referredTenantId }).toEqual({ status: "CONVERTED", rewardApplied: true, referred: redeemer });
      expect(await owner.activityLog.count({ where: { tenantId: referrer, action: "growth.referral_converted", resourceId: ref!.id } })).toBe(1);
      expect(await owner.activityLog.count({ where: { tenantId: redeemer, action: "growth.referral_redeemed", resourceId: ref!.id } })).toBe(1);
    });
    it("BRA-179: two concurrent redeems of one code reward each tenant exactly once", async () => {
      const code = await newReferral();
      const meterOf = async (t: string) => (await owner.usageMeter.findFirst({ where: { tenantId: t, metric: "bonus_runs" } }))?.value ?? 0;
      const [refBefore, redBefore] = [await meterOf(referrer), await meterOf(redeemer)];
      // The loser either sees the code used (400) or finds the winner's half-finished claim and
      // completes the idempotent second step (200); never a second reward.
      const statuses = await Promise.all([redeem(code), redeem(code)]);
      for (const s of statuses) expect([200, 400]).toContain(s);
      expect(statuses).toContain(200);
      expect(await meterOf(referrer)).toBe(refBefore + 5);
      expect(await meterOf(redeemer)).toBe(redBefore + 5);
    });
    it("BRA-179: a half-finished redeem (referrer rewarded, redeemer not yet) is completed by redeeming again, without rewarding the referrer twice", async () => {
      const code = await newReferral();
      await owner.referral.update({ where: { referralCode: code }, data: { status: "CONVERTED", referredTenantId: redeemer, convertedAt: new Date(), rewardType: "extra_runs", rewardApplied: false } });
      const meterOf = async (t: string) => (await owner.usageMeter.findFirst({ where: { tenantId: t, metric: "bonus_runs" } }))?.value ?? 0;
      const [refBefore, redBefore] = [await meterOf(referrer), await meterOf(redeemer)];
      expect(await redeem(code)).toBe(200);
      expect(await meterOf(referrer)).toBe(refBefore);
      expect(await meterOf(redeemer)).toBe(redBefore + 5);
      expect((await owner.referral.findUnique({ where: { referralCode: code } }))?.rewardApplied).toBe(true);
      expect(await redeem(code)).toBe(400); // fully used now
    });
    it("BRA-179: another tenant cannot take over a half-finished redeem (400, nothing rewarded, state unchanged)", async () => {
      const code = await newReferral();
      const stranger = await seedTenant(owner, "approle-ref-stranger"); // not the tenant that claimed the code
      tenants.push(stranger.tenantId);
      await owner.referral.update({ where: { referralCode: code }, data: { status: "CONVERTED", referredTenantId: stranger.tenantId, convertedAt: new Date(), rewardType: "extra_runs", rewardApplied: false } });
      const meterOf = async (t: string) => (await owner.usageMeter.findFirst({ where: { tenantId: t, metric: "bonus_runs" } }))?.value ?? 0;
      const [refBefore, redBefore, strBefore] = [await meterOf(referrer), await meterOf(redeemer), await meterOf(stranger.tenantId)];
      expect(await redeem(code)).toBe(400); // the redeemer is not the tenant that claimed it
      expect([await meterOf(referrer), await meterOf(redeemer), await meterOf(stranger.tenantId)]).toEqual([refBefore, redBefore, strBefore]);
      const ref = await owner.referral.findUnique({ where: { referralCode: code } });
      expect({ status: ref?.status, referred: ref?.referredTenantId, rewardApplied: ref?.rewardApplied }).toEqual({ status: "CONVERTED", referred: stranger.tenantId, rewardApplied: false });
    });
    it("BRA-179: two DIFFERENT tenants redeeming one code at once: exactly one wins, the referrer is rewarded exactly once", async () => {
      const code = await newReferral();
      const rival = await seedTenant(owner, "approle-ref-rival");
      tenants.push(rival.tenantId);
      const rivalUser = randomUUID();
      await owner.user.create({
        data: { id: rivalUser, tenantId: rival.tenantId, email: `rival-${rival.tenantId.slice(0, 8)}@probe.test`, passwordHash: "x", name: "rival", role: "OWNER" },
      });
      const meterOf = async (t: string) => (await owner.usageMeter.findFirst({ where: { tenantId: t, metric: "bonus_runs" } }))?.value ?? 0;
      const [refBefore, redBefore, rivBefore] = [await meterOf(referrer), await meterOf(redeemer), await meterOf(rival.tenantId)];
      const statuses = await Promise.all([redeem(code), redeem(code, { userId: rivalUser, tenantId: rival.tenantId })]);
      expect([...statuses].sort()).toEqual([200, 400]); // one winner, the loser is told the code is used
      expect(await meterOf(referrer)).toBe(refBefore + 5); // never twice
      const gained = (await meterOf(redeemer)) - redBefore + ((await meterOf(rival.tenantId)) - rivBefore);
      expect(gained).toBe(5); // exactly one of the two redeemers is rewarded
      const ref = await owner.referral.findUnique({ where: { referralCode: code } });
      expect([redeemer, rival.tenantId]).toContain(ref?.referredTenantId);
      expect(ref?.rewardApplied).toBe(true);
    });
    it("BRA-179: a referrer tenant that no longer exists answers 400 and leaves the code usable (the claim is rolled back)", async () => {
      const code = `AICOS-T${randomUUID().slice(0, 8).toUpperCase()}`;
      codes.push(code);
      await owner.referral.create({ data: { referrerTenantId: randomUUID(), referralCode: code, status: "PENDING" } });
      expect(await redeem(code)).toBe(400);
      expect((await owner.referral.findUnique({ where: { referralCode: code } }))?.status).toBe("PENDING");
    });

    // BRA-180 (fixed): the average is recomputed from the locked catalog row and the rater's own
    // previous rating, so no other tenant's ratings need to be visible.
    it("BRA-180: rating a template recomputes the average over ALL tenants' ratings", async () => {
      expect(await rateAsRedeemer(await newRatedTemplate())).toEqual({ avg: 3, count: 2 });
    });
    it("BRA-180: re-rating replaces the rater's previous rating instead of adding one", async () => {
      const t = await newRatedTemplate();
      expect(await rateAsRedeemer(t)).toEqual({ avg: 3, count: 2 });            // 5 and 1
      const { rateTemplate } = await import("../../modules/templates/templates.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await runWithTenant(redeemer, () => rateTemplate(t, redeemer, 5));          // 5 and 5
      const row = await owner.companyTemplate.findUnique({ where: { id: t } });
      expect({ avg: row?.ratingAvg, count: row?.ratingCount }).toEqual({ avg: 5, count: 2 });
    });
    it("BRA-180: two tenants rating at the same time both count (no lost update)", async () => {
      const t = await owner.companyTemplate.create({
        data: { slug: `approle-${randomUUID().slice(0, 8)}`, name: "approle", vendor: "t", description: "d", snapshot: {} },
      });
      templates.push(t.id);
      await owner.templateInstall.createMany({ data: [{ templateId: t.id, tenantId: referrer }, { templateId: t.id, tenantId: redeemer }] });
      const { rateTemplate } = await import("../../modules/templates/templates.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await Promise.all([
        runWithTenant(referrer, () => rateTemplate(t.id, referrer, 5)),
        runWithTenant(redeemer, () => rateTemplate(t.id, redeemer, 2)),
      ]);
      const row = await owner.companyTemplate.findUnique({ where: { id: t.id } });
      expect(row?.ratingCount).toBe(2);
      expect(row?.ratingAvg).toBeCloseTo(3.5, 6);
    });
    it("BRA-180: the catalog row is read under a lock: a rating that starts while another rating is being recorded sees the committed result", async () => {
      // Deterministic proof of FOR UPDATE (a plain race can pass without it): the owner holds the
      // catalog row and, before committing, records another tenant's rating 5 (avg 5, count 1). The
      // rater starts meanwhile. With a locked read it waits and then computes (5 + 1) / 2 = 3 over 2;
      // with a plain read it would use the stale 0/0 and write 1 over 1.
      const t = await owner.companyTemplate.create({
        data: { slug: `approle-${randomUUID().slice(0, 8)}`, name: "approle", vendor: "t", description: "d", snapshot: {} },
      });
      templates.push(t.id);
      await owner.templateInstall.createMany({ data: [{ templateId: t.id, tenantId: referrer }, { templateId: t.id, tenantId: redeemer }] });
      const { rateTemplate } = await import("../../modules/templates/templates.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => { locked = r; });
      const holder = owner.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM company_templates WHERE id = ${t.id} FOR UPDATE`;
        locked();
        await new Promise((r) => setTimeout(r, 700));
        await tx.templateRating.create({ data: { templateId: t.id, tenantId: redeemer, rating: 5 } });
        await tx.companyTemplate.update({ where: { id: t.id }, data: { ratingAvg: 5, ratingCount: 1 } });
      });
      await lockTaken;
      await runWithTenant(referrer, () => rateTemplate(t.id, referrer, 1));
      await holder;
      const row = await owner.companyTemplate.findUnique({ where: { id: t.id } });
      expect({ avg: row?.ratingAvg, count: row?.ratingCount }).toEqual({ avg: 3, count: 2 });
    });
    it("BRA-180: a catalog counter that drifted to 0 while the rater's own rating exists does not go negative", async () => {
      const t = await owner.companyTemplate.create({
        data: { slug: `approle-${randomUUID().slice(0, 8)}`, name: "approle", vendor: "t", description: "d", snapshot: {} },
      });
      templates.push(t.id);
      await owner.templateInstall.createMany({ data: [{ templateId: t.id, tenantId: referrer }] });
      await owner.templateRating.create({ data: { templateId: t.id, tenantId: referrer, rating: 5 } }); // counters stay 0/0 (drift)
      const { rateTemplate } = await import("../../modules/templates/templates.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await runWithTenant(referrer, () => rateTemplate(t.id, referrer, 4));
      const row = await owner.companyTemplate.findUnique({ where: { id: t.id } });
      expect({ avg: row?.ratingAvg, count: row?.ratingCount }).toEqual({ avg: 4, count: 1 });
    });
    it("BRA-180: a tenant that did NOT install the template cannot rate it (403) and the catalog row and other ratings stay unchanged", async () => {
      const t = await newRatedTemplate(); // referrer rated 5 (avg 5, count 1); redeemer installed it
      const stranger = await seedTenant(owner, "approle-rate-stranger"); // never installed it
      tenants.push(stranger.tenantId);
      const { rateTemplate } = await import("../../modules/templates/templates.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await expect(runWithTenant(stranger.tenantId, () => rateTemplate(t, stranger.tenantId, 1))).rejects.toMatchObject({ statusCode: 403 });
      const row = await owner.companyTemplate.findUnique({ where: { id: t } });
      expect({ avg: row?.ratingAvg, count: row?.ratingCount }).toEqual({ avg: 5, count: 1 });
      expect(await owner.templateRating.count({ where: { templateId: t } })).toBe(1);
      expect((await owner.templateRating.findFirst({ where: { templateId: t, tenantId: referrer } }))?.rating).toBe(5);
    });
    it("BRA-180: an inconsistent catalog counter (avg 0, count 3) never produces a negative or out-of-range average", async () => {
      const t = await owner.companyTemplate.create({
        data: { slug: `approle-${randomUUID().slice(0, 8)}`, name: "approle", vendor: "t", description: "d", snapshot: {} },
      });
      templates.push(t.id);
      await owner.templateInstall.createMany({ data: [{ templateId: t.id, tenantId: referrer }] });
      await owner.companyTemplate.update({ where: { id: t.id }, data: { ratingAvg: 0, ratingCount: 3 } }); // drift: no rating rows behind it
      const { rateTemplate } = await import("../../modules/templates/templates.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await runWithTenant(referrer, () => rateTemplate(t.id, referrer, 4));
      const row = await owner.companyTemplate.findUnique({ where: { id: t.id } });
      expect(row?.ratingCount).toBe(4);
      expect(row?.ratingAvg).toBeGreaterThanOrEqual(1);
      expect(row?.ratingAvg).toBeLessThanOrEqual(5);
    });
  });
});

