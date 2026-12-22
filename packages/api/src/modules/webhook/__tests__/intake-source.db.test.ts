/**
 * ENT-07 (BRA-519) — intake grant routes on real Postgres. The route code runs on the runtime
 * connection (lib/db reads DATABASE_URL: the restricted `aicos_app` role in CI's second pass,
 * else the owner). Seeds and assertions use the owner. Skips unless TEST_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
// The grant routes use no Redis; keep the import from opening a connection.
vi.mock("../../../lib/redis", () => ({ redis: { incr: vi.fn(), expire: vi.fn(), set: vi.fn() } }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));

const d = hasTestDb ? describe : describe.skip;

d("ENT-07 intake grants on real Postgres", () => {
  let owner: PrismaClient;
  let a: Seed;
  let b: Seed;
  let userA: string;
  let routes: typeof import("../router");
  let intake: typeof import("../intake-source");

  const stack = (method: string, path: string) => {
    const layer = (routes.webhookTemplateRouter as any).stack.find(
      (l: any) => l.route && l.route.path === path && l.route.methods[method],
    );
    return layer.route.stack.map((s: any) => s.handle) as Array<(req: any, res: any, next: any) => unknown>;
  };
  async function call(method: string, path: string, req: any) {
    const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
    let err: any;
    // In production authMiddleware binds the caller's tenant; the mocked one does not.
    const { runWithTenant } = await import("../../../lib/tenant-context");
    await runWithTenant(req.auth.tenantId, async () => {
      for (const h of stack(method, path)) {
        let go = false;
        await h(req, res, (e?: any) => { go = !e; err = e; });
        if (!go) break;
      }
    });
    if (err && !err.statusCode) throw err; // an unexpected error must fail loudly, not read as 200
    return { status: err?.statusCode ?? res.statusCode, body: res.body };
  }
  const auth = () => ({ tenantId: a.tenantId, userId: userA, role: "ADMIN" });

  beforeAll(async () => {
    process.env.TRIGGER_ORIGIN_GATE = "true";
    process.env.SOURCE_INTAKE_AUTH = "true";
    owner = makeClient();
    a = await seedTenant(owner, "ent07a");
    b = await seedTenant(owner, "ent07b");
    userA = randomUUID();
    await owner.user.create({ data: { id: userA, tenantId: a.tenantId, email: `ent07-${userA}@example.test`, name: "A", role: "ADMIN" } as any });
    await owner.companyMember.create({ data: { tenantId: a.tenantId, companyId: a.companyId, userId: userA } as any });
    await owner.company.update({ where: { id: a.companyId }, data: { config: { webhookSecret: "keep-me", niche: "n" } } });
    routes = await import("../router");
    intake = await import("../intake-source");
  }, 120_000);

  afterAll(async () => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.SOURCE_INTAKE_AUTH;
    await dropTenants(owner, [a?.tenantId, b?.tenantId].filter(Boolean) as string[]);
    await owner?.$disconnect();
  });

  it("grant writes only the source grant, keeps other config, audits without the secret", async () => {
    const r = await call("post", "/intake-sources/:source", { params: { source: "github" }, body: { companyId: a.companyId }, query: {}, auth: auth() });
    expect(r.status).toBe(201);
    const row = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    expect(intake.activeSourceSecret(row.config, "github")).toBe(r.body.secret);
    expect((row.config as any).webhookSecret).toBe("keep-me");
    expect((row.config as any).niche).toBe("n");
    const audit = await owner.activityLog.findMany({ where: { tenantId: a.tenantId, action: "webhook.intake_source.grant" } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(r.body.secret);
  });

  it("another tenant's company is not reachable", async () => {
    const r = await call("post", "/intake-sources/:source", { params: { source: "slack" }, body: { companyId: b.companyId }, query: {}, auth: auth() });
    expect(r.status).toBe(404);
    const row = await owner.company.findUniqueOrThrow({ where: { id: b.companyId } });
    expect((row.config as any).intakeSources).toBeUndefined();
  });

  it("the compare-and-set loses to a concurrent change", async () => {
    const stale = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    await owner.company.update({ where: { id: a.companyId }, data: { name: "renamed" } });
    const { prisma } = await import("../../../lib/db");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { tenantTx } = await import("../../../lib/db");
    const count = await runWithTenant(a.tenantId, () => tenantTx((tx) => tx.company.updateMany({
      where: { id: stale.id, tenantId: stale.tenantId, updatedAt: stale.updatedAt }, data: { config: {} },
    }))).then((x) => x.count);
    expect(count).toBe(0);
    expect(prisma).toBeDefined();
  });

  it("ENT-07 c: a writer that landed on the same millisecond is not overwritten; updatedAt always moves forward", async () => {
    const at = new Date(Date.now() - 60_000);
    // Values whose jsonb form could differ from the JS one: float, exponent, unicode, nested null.
    const config = { webhookSecret: "keep-me", niche: "çok ü", n: 0.1, big: 1e21, deep: { a: [1, null, { b: false }] } };
    await owner.company.update({ where: { id: a.companyId }, data: { config, updatedAt: at } });

    const req = () => ({ params: { source: "twilio" }, body: { companyId: a.companyId }, query: {}, auth: auth() });
    // The other writer holds the row with an uncommitted change that keeps updatedAt equal. The route
    // reads the old row, waits on the lock, and must see the new config when it is released.
    const waiting = async () => {
      const [{ n }] = await owner.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'UPDATE%companies%'`;
      return n > 0;
    };
    let route: ReturnType<typeof call> | undefined;
    await owner.$transaction(async (tx) => {
      await tx.company.update({ where: { id: a.companyId }, data: { config: { ...config, niche: "other" }, updatedAt: at } });
      route = call("post", "/intake-sources/:source", req());
      await vi.waitFor(async () => expect(await waiting()).toBe(true), { timeout: 5_000, interval: 25 });
    }, { timeout: 10_000 });
    expect((await route!).status).toBe(409);
    expect(((await owner.company.findUniqueOrThrow({ where: { id: a.companyId } })).config as any).niche).toBe("other");

    // Undisturbed, the same config compares equal and updatedAt moves past the row that was read.
    expect((await call("post", "/intake-sources/:source", req())).status).toBe(201);
    const after = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    expect(after.updatedAt.getTime()).toBeGreaterThan(at.getTime());
    expect(after.config).toMatchObject({ ...config, niche: "other" });
    // Even when the row carries a time ahead of this server's clock.
    const ahead = new Date(Date.now() + 60_000);
    await owner.company.update({ where: { id: a.companyId }, data: { updatedAt: ahead } });
    expect((await call("post", "/intake-sources/:source", req())).status).toBe(201);
    expect((await owner.company.findUniqueOrThrow({ where: { id: a.companyId } })).updatedAt.getTime()).toBe(ahead.getTime() + 1);
    await owner.company.update({ where: { id: a.companyId }, data: { updatedAt: new Date() } });
  });

  it("OTO-09 b: a provider credential is stored sealed, survives a grant, and is revoked", async () => {
    const credential = "whsec_" + "s".repeat(32);
    const set = await call("post", "/provider-signatures/:provider", { params: { provider: "stripe" }, body: { companyId: a.companyId, credential }, query: {}, auth: auth() });
    expect(set.status).toBe(201);
    expect((await call("post", "/intake-sources/:source", { params: { source: "github" }, body: { companyId: a.companyId }, query: {}, auth: auth() })).status).toBe(201);
    const row = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    expect(JSON.stringify(row.config)).not.toContain(credential);
    const { decryptForTenant } = await import("../../../lib/encryption");
    expect(decryptForTenant((row.config as any).providerSignatures.stripe.sealed, a.tenantId, `${a.tenantId}|${a.companyId}|webhook-provider-signature|stripe`)).toBe(credential);
    const cross = await call("post", "/provider-signatures/:provider", { params: { provider: "stripe" }, body: { companyId: b.companyId, credential }, query: {}, auth: auth() });
    expect(cross.status).toBe(404);
    const revoked = await call("post", "/provider-signatures/:provider/revoke", { params: { provider: "stripe" }, body: { companyId: a.companyId }, query: {}, auth: auth() });
    expect(revoked.body).toEqual({ provider: "stripe", revoked: true });
    expect(((await owner.company.findUniqueOrThrow({ where: { id: a.companyId } })).config as any).providerSignatures.stripe.sealed).toBeUndefined();
    const audit = await owner.activityLog.findMany({ where: { tenantId: a.tenantId, action: { startsWith: "webhook.provider_signature." } } });
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain(credential);
  });

  it("revoke drops the secret and lists no secret", async () => {
    const before = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    const secret = intake.activeSourceSecret(before.config, "github")!;
    const r = await call("post", "/intake-sources/:source/revoke", { params: { source: "github" }, body: { companyId: a.companyId }, query: {}, auth: auth() });
    expect(r.body).toEqual({ source: "github", revoked: true });
    const row = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    expect(intake.activeSourceSecret(row.config, "github")).toBeUndefined();
    expect(JSON.stringify(row.config)).not.toContain(secret);
    const listed = await call("get", "/intake-sources", { params: {}, body: {}, query: { companyId: a.companyId }, auth: auth() });
    expect(listed.body.sources.find((s: any) => s.source === "github")).toMatchObject({ active: false });
  });

  it("ENT-07 b: with both flags off a grant is written, listed and revoked (grant ahead of activation)", async () => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.SOURCE_INTAKE_AUTH;
    try {
      const r = await call("post", "/intake-sources/:source", { params: { source: "jira" }, body: { companyId: a.companyId }, query: {}, auth: auth() });
      expect(r.status).toBe(201);
      const row = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
      expect(intake.activeSourceSecret(row.config, "jira")).toBe(r.body.secret);
      expect((row.config as any).webhookSecret).toBe("keep-me");
      const listed = await call("get", "/intake-sources", { params: {}, body: {}, query: { companyId: a.companyId }, auth: auth() });
      expect(listed.body.sources.find((s: any) => s.source === "jira")).toMatchObject({ active: true });
      expect(JSON.stringify(listed.body)).not.toContain(r.body.secret);
      const revoked = await call("post", "/intake-sources/:source/revoke", { params: { source: "jira" }, body: { companyId: a.companyId }, query: {}, auth: auth() });
      expect(revoked.body).toEqual({ source: "jira", revoked: true });
      const after = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
      expect(JSON.stringify(after.config)).not.toContain(r.body.secret);
      const cross = await call("post", "/intake-sources/:source", { params: { source: "jira" }, body: { companyId: b.companyId }, query: {}, auth: auth() });
      expect(cross.status).toBe(404);
    } finally {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      process.env.SOURCE_INTAKE_AUTH = "true";
    }
  });
});
