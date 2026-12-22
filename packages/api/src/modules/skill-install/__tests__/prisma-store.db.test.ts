import { randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import type { Actor } from "../service";

bindEnvToTestDb();

// BRA-483 ENT-03: the database approval store over schema batch 3. Runs as the
// schema owner and, with TEST_RUNTIME_DATABASE_URL, as the restricted role aicos_app.
describe.skipIf(!hasTestDb)("skill install approval database store", () => {
  let db: PrismaClient;
  let store: typeof import("../prisma-store").prismaSkillInstallStore;
  let lib: typeof import("../../../lib/db");
  let ctx: typeof import("../../../lib/tenant-context");
  const tenants: string[] = [];
  let owner: Actor;
  let admin: Actor;
  let member: Actor;
  let foreign: Actor;

  const hex = () => randomBytes(32).toString("hex");
  // Awaited inside: Prisma promises are lazy and would otherwise start outside the tenant context.
  const as = <T>(tenantId: string, fn: () => Promise<T>) => ctx.runWithTenant(tenantId, async () => await fn());
  const row = (a: Actor, over: Partial<Parameters<typeof store.issue>[0]> = {}) => ({
    id: randomUUID() as string,
    ...a,
    decisionDigest: hex(),
    operation: "install" as const,
    name: "weekly-report",
    version: "1.2.0",
    sha256: hex(),
    ttlMs: 60_000,
    ...over,
  });
  type Row = ReturnType<typeof row>;
  const key = (r: Row) => ({ id: r.id, tenantId: r.tenantId, userId: r.userId, decisionDigest: r.decisionDigest });
  const issue = (r: Row) => as(r.tenantId, () => store.issue(r));
  const consume = (r: Row, over: Partial<ReturnType<typeof key>> = {}, bound = r.tenantId) =>
    as(bound, () => store.consume({ ...key(r), ...over }));
  const read = (id: string) => db.skillInstallApproval.findUnique({ where: { id } });
  const audit = (id: string) =>
    db.activityLog.findMany({ where: { resource: "skill", details: { path: ["approvalId"], equals: id } }, orderBy: { createdAt: "asc" } });

  async function user(tenantId: string, role: "OWNER" | "ADMIN" | "MEMBER"): Promise<Actor> {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role, email: `${userId}@example.invalid` } });
    return { tenantId, userId };
  }

  beforeAll(async () => {
    db = makeClient();
    ({ prismaSkillInstallStore: store } = await import("../prisma-store"));
    lib = await import("../../../lib/db");
    ctx = await import("../../../lib/tenant-context");
    const a = await seedTenant(db, "ent03p");
    const b = await seedTenant(db, "ent03pf");
    tenants.push(a.tenantId, b.tenantId);
    owner = await user(a.tenantId, "OWNER");
    admin = await user(a.tenantId, "ADMIN");
    member = await user(a.tenantId, "MEMBER");
    foreign = await user(b.tenantId, "OWNER");
  });

  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("issues with the database expiry, spends once and audits both", async () => {
    for (const actor of [owner, admin]) {
      const r = row(actor);
      const out = await issue(r);
      const saved = await read(r.id);
      expect(saved).toMatchObject({
        tenantId: actor.tenantId,
        userId: actor.userId,
        decisionDigest: r.decisionDigest,
        operation: "install",
        skillName: "weekly-report",
        skillVersion: "1.2.0",
        sha256: r.sha256,
        consumedAt: null,
      });
      expect(out?.expiresAt.getTime()).toBe(saved!.expiresAt.getTime());
      expect(saved!.expiresAt.getTime() - saved!.issuedAt.getTime()).toBe(60_000);
      // A repeated id is refused and changes nothing.
      expect(await issue({ ...r, decisionDigest: hex() })).toBeNull();
      expect(await read(r.id)).toEqual(saved);
      expect(await consume(r)).toBe(true);
      expect(await consume(r)).toBe(false);
      expect((await audit(r.id)).map((l) => [l.action, l.actor, l.tenantId, l.resourceId])).toEqual([
        ["skill.install.approved", actor.userId, actor.tenantId, "weekly-report@1.2.0"],
        ["skill.install.consumed", actor.userId, actor.tenantId, "weekly-report@1.2.0"],
      ]);
    }
  });

  it("refuses to issue for a member, a foreign user, another tenant's context or a bad ttl", async () => {
    const refused: Array<[Row, string]> = [
      [row(member), member.tenantId],
      [row({ tenantId: owner.tenantId, userId: foreign.userId }), owner.tenantId],
      [row(owner), foreign.tenantId],
      [row(foreign), owner.tenantId],
      [row(owner, { ttlMs: 0 }), owner.tenantId],
      [row(owner, { ttlMs: 600_001 }), owner.tenantId],
    ];
    for (const [r, bound] of refused) {
      expect(await as(bound, () => store.issue(r))).toBeNull();
      expect(await read(r.id)).toBeNull();
      expect(await audit(r.id)).toEqual([]);
    }
  });

  it("refuses to spend for another digest, user or tenant, or without a tenant, and leaves the approval unspent", async () => {
    const r = row(owner);
    await issue(r);
    expect(await consume(r, { decisionDigest: hex() })).toBe(false);
    expect(await consume(r, { id: randomUUID() })).toBe(false);
    expect(await consume(r, { userId: admin.userId })).toBe(false);
    // Another tenant: in its own name, with the victim's user id, and naming the victim outright.
    expect(await consume(r, foreign, foreign.tenantId)).toBe(false);
    expect(await consume(r, { tenantId: foreign.tenantId }, foreign.tenantId)).toBe(false);
    expect(await consume(r, {}, foreign.tenantId)).toBe(false);
    // An explicitly system-scoped path has no tenant: both calls refuse.
    expect(await ctx.runWithoutTenant("ent-03 store test", () => store.consume(key(r)))).toBe(false);
    expect(await ctx.runWithoutTenant("ent-03 store test", () => store.issue(row(owner)))).toBeNull();
    expect((await read(r.id))!.consumedAt).toBeNull();
    expect(await consume(r)).toBe(true);
  });

  it("refuses an expired approval", async () => {
    const r = row(owner, { ttlMs: 1 });
    expect(await issue(r)).not.toBeNull();
    await new Promise((done) => setTimeout(done, 50));
    expect(await consume(r)).toBe(false);
    expect((await read(r.id))!.consumedAt).toBeNull();
  });

  it("lets exactly one of several overlapping spends win", async () => {
    const r = row(owner);
    await issue(r);
    let spends: Promise<boolean>[] = [];
    // Hold the row until all three spends queue behind this transaction, then let them go.
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM skill_install_approvals WHERE id = ${r.id} FOR UPDATE`;
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        spends = [consume(r), consume(r), consume(r)];
        for (let i = 0; ; i++) {
          const [w] = await db.$queryRaw<{ n: number }[]>`
            WITH RECURSIVE waiting(pid) AS (
              SELECT ${pid}::int
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
            ) SELECT count(*)::int - 1 AS n FROM waiting`;
          if (w.n >= 3) break;
          if (i > 200) throw new Error(`only ${w.n} spends are waiting`);
          await new Promise((done) => setTimeout(done, 25));
        }
      },
      { timeout: 20_000 },
    );
    expect((await Promise.all(spends)).sort()).toEqual([false, false, true]);
    expect((await audit(r.id)).filter((l) => l.action === "skill.install.consumed")).toHaveLength(1);
  });

  it.skipIf(!hasRuntimeRoleDb)("runs as aicos_app, which cannot write the table and reads only its own tenant", async () => {
    const r = row(owner);
    await issue(r);
    const [{ role }] = await as(owner.tenantId, () => lib.tenantTx((tx) => tx.$queryRaw<{ role: string }[]>`SELECT current_user::text AS role`));
    expect(role).toBe("aicos_app");
    const direct = (fn: Parameters<typeof lib.tenantTx>[0]) => as(owner.tenantId, () => lib.tenantTx(fn));
    await expect(direct((tx) => tx.skillInstallApproval.update({ where: { id: r.id }, data: { consumedAt: new Date() } }))).rejects.toThrow(/definers only/);
    await expect(direct((tx) => tx.skillInstallApproval.delete({ where: { id: r.id } }))).rejects.toThrow(/definers only/);
    expect(await as(foreign.tenantId, () => lib.prisma.skillInstallApproval.findUnique({ where: { id: r.id } }))).toBeNull();
    expect(await as(owner.tenantId, () => lib.prisma.skillInstallApproval.findUnique({ where: { id: r.id } }))).not.toBeNull();
  });
});
