/**
 * BRA-334: paid-spend rows of `activity_log` are append-only at the DATABASE level.
 *
 * Spend row = `action` is `tool.spend` or starts with `tool.spend.` (reserve / result / adjust / any future kind).
 *   UPDATE : refused for every role when the OLD or the NEW row is a spend row.
 *   DELETE : refused while the row's tenant exists; allowed only when the tenant is already gone in the same
 *            transaction (the tenant cascade of account deletion / erasure re-application).
 *   INSERT : free.
 * Unsafe-side rules: anything unexpected inside the guard (tenant id NULL, tenants table unreadable) REFUSES.
 *
 * Real database; CI runs this file twice (schema owner, then the restricted app role as the production code's role).
 * The production paths under test: `prisma.tenant.delete` (user.router account deletion) and `reapplyErasures`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedRun, seedTenant, TEST_RUNTIME_DB_URL, type Seed,
} from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;
const REFUSED = /activity_log spend rows are append-only/;
const KINDS = ["tool.spend", "tool.spend.result", "tool.spend.adjust"] as const;

d("BRA-334: spend rows are append-only in the database", () => {
  let owner: PrismaClient;
  let app: PrismaClient | null = null;
  let clients: Array<{ who: string; db: PrismaClient }>;
  let prodPrisma: typeof import("../../lib/db").prisma;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let reapplyErasures: typeof import("../../modules/user/erasure-tombstones").reapplyErasures;
  let subjectHash: typeof import("../../modules/user/erasure-tombstones").subjectHash;
  let sumRecordedSpend: typeof import("../../modules/approval/paid-spend").sumRecordedSpend;
  const seeds: Seed[] = [];

  beforeAll(async () => {
    owner = makeClient();
    await owner.$connect();
    if (hasRuntimeRoleDb) {
      app = new PrismaClient({ datasources: { db: { url: TEST_RUNTIME_DB_URL! } } });
      await app.$connect();
    }
    clients = [{ who: "owner", db: owner }, ...(app ? [{ who: "app", db: app }] : [])];
    ({ prisma: prodPrisma } = await import("../../lib/db"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ reapplyErasures, subjectHash } = await import("../../modules/user/erasure-tombstones"));
    ({ sumRecordedSpend } = await import("../../modules/approval/paid-spend"));
  });
  afterAll(async () => {
    await dropTenants(owner, seeds.map((s) => s.tenantId));
    await app?.$disconnect();
    await owner.$disconnect();
  });

  async function fresh(label = "bra334"): Promise<{ s: Seed; runId: string }> {
    const s = await seedTenant(owner, label);
    seeds.push(s);
    return { s, runId: await seedRun(owner, s, "RUNNING", "RUNNING") };
  }
  const add = (db: PrismaClient, tenantId: string, action: string, runId: string, details: object = { toolName: "t", estimatedMicros: 1000 }) =>
    db.activityLog.create({ data: { tenantId, actor: "system", action, resource: "run", resourceId: runId, details: details as never } });
  const count = (tenantId: string, action?: string) => owner.activityLog.count({ where: { tenantId, ...(action ? { action } : {}) } });
  const spendCount = (tenantId: string) => owner.activityLog.count({ where: { tenantId, action: { startsWith: "tool.spend" } } });

  describe("INSERT is free", () => {
    for (const who of ["owner", "app"]) {
      it(`${who}: the three spend kinds, a future kind and non-spend rows insert`, async () => {
        const c = who === "owner" ? owner : app;
        if (!c) return;
        const { s, runId } = await fresh();
        for (const k of [...KINDS, "tool.spend.future", "tool.spendx", "billing.x"]) await add(c, s.tenantId, k, runId);
        expect(await count(s.tenantId)).toBe(6);
      });
    }
  });

  describe("UPDATE of a spend row is refused", () => {
    const changes: Array<[string, string, unknown]> = [
      ["actor", "actor = $1", "someone"],
      ["resource", "resource = $1", "other"],
      ["resource_id", "resource_id = $1", "other-run"],
      ["details", "details = $1::jsonb", JSON.stringify({ estimatedMicros: 1 })],
      ["ip", "ip = $1", "10.0.0.1"],
      ["created_at", "created_at = $1::timestamp", "2020-01-01T00:00:00"],
      ["action spend -> other spend kind", "action = $1", "tool.spend.result"],
      ["action spend -> non-spend", "action = $1", "x.other"],
    ];
    for (const kind of KINDS) {
      for (const [name, set, value] of changes) {
        it(`${kind}: ${name} (owner and app)`, async () => {
          const { s, runId } = await fresh();
          for (const { db } of clients) {
            const row = await add(owner, s.tenantId, kind, runId);
            // a change that would not change the action keeps it equal to the old value in the other-kind case
            const v = name === "action spend -> other spend kind" && kind === "tool.spend.result" ? "tool.spend.adjust" : value;
            await expect(db.$executeRawUnsafe(`UPDATE activity_log SET ${set} WHERE id = $2`, v, row.id)).rejects.toThrow(REFUSED);
            const after = await owner.activityLog.findUniqueOrThrow({ where: { id: row.id } });
            expect(after.action).toBe(kind);
            expect(after.actor).toBe("system");
            expect(after.details).toEqual(row.details);
          }
        });
      }
    }
    it("tenant id of a spend row cannot move to another tenant", async () => {
      const a = await fresh();
      const b = await fresh();
      for (const { db } of clients) {
        const row = await add(owner, a.s.tenantId, "tool.spend", a.runId);
        await expect(db.$executeRawUnsafe(`UPDATE activity_log SET tenant_id = $1 WHERE id = $2`, b.s.tenantId, row.id)).rejects.toThrow(REFUSED);
        expect((await owner.activityLog.findUniqueOrThrow({ where: { id: row.id } })).tenantId).toBe(a.s.tenantId);
      }
    });
    it("a non-spend row cannot be turned INTO a spend row (and back is refused too); the prefix rule covers a future kind", async () => {
      const { s, runId } = await fresh();
      for (const { db } of clients) {
        const row = await add(owner, s.tenantId, "billing.x", runId);
        await expect(db.activityLog.update({ where: { id: row.id }, data: { action: "tool.spend" } })).rejects.toThrow(REFUSED);
        await expect(db.activityLog.update({ where: { id: row.id }, data: { action: "tool.spend.future" } })).rejects.toThrow(REFUSED);
        expect((await owner.activityLog.findUniqueOrThrow({ where: { id: row.id } })).action).toBe("billing.x");
        const fut = await add(owner, s.tenantId, "tool.spend.future", runId);
        await expect(db.activityLog.update({ where: { id: fut.id }, data: { details: {} } })).rejects.toThrow(REFUSED);
      }
    });
    it("Prisma update / updateMany / upsert on a spend row are refused; nothing in a mixed bulk update changes", async () => {
      const { s, runId } = await fresh();
      for (const { db } of clients) {
        const sp = await add(owner, s.tenantId, "tool.spend", runId);
        const other = await add(owner, s.tenantId, "billing.keep", runId);
        await expect(db.activityLog.update({ where: { id: sp.id }, data: { actor: "x" } })).rejects.toThrow(REFUSED);
        await expect(db.activityLog.updateMany({ where: { tenantId: s.tenantId, resourceId: runId }, data: { actor: "x" } })).rejects.toThrow(REFUSED);
        await expect(db.activityLog.upsert({ where: { id: sp.id }, create: { tenantId: s.tenantId, actor: "x", action: "tool.spend", resource: "run" }, update: { actor: "x" } })).rejects.toThrow(REFUSED);
        expect((await owner.activityLog.findUniqueOrThrow({ where: { id: other.id } })).actor).toBe("system");
        expect((await owner.activityLog.findUniqueOrThrow({ where: { id: sp.id } })).actor).toBe("system");
      }
    });
    it("boundary: `tool.spendx`, `tool.spending` and `TOOL.SPEND` are NOT spend rows and stay changeable", async () => {
      const { s, runId } = await fresh();
      for (const { db } of clients) {
        for (const a of ["tool.spendx", "tool.spending", "TOOL.SPEND", "tool_spend"]) {
          const row = await add(owner, s.tenantId, a, runId);
          await db.activityLog.update({ where: { id: row.id }, data: { actor: "changed" } });
          await db.activityLog.delete({ where: { id: row.id } });
        }
      }
    });
  });

  describe("DELETE of a spend row is refused while its tenant exists", () => {
    for (const kind of KINDS) {
      it(`${kind}: single delete, bulk delete, delete by run and raw delete (owner and app)`, async () => {
        const { s, runId } = await fresh();
        for (const { db } of clients) {
          const row = await add(owner, s.tenantId, kind, runId);
          await expect(db.activityLog.delete({ where: { id: row.id } })).rejects.toThrow(REFUSED);
          await expect(db.activityLog.deleteMany({ where: { tenantId: s.tenantId, action: kind } })).rejects.toThrow(REFUSED);
          await expect(db.activityLog.deleteMany({ where: { tenantId: s.tenantId, resource: "run", resourceId: runId } })).rejects.toThrow(REFUSED);
          await expect(db.$executeRawUnsafe(`DELETE FROM activity_log WHERE id = $1`, row.id)).rejects.toThrow(REFUSED);
          await expect(db.$executeRawUnsafe(`DELETE FROM activity_log WHERE tenant_id = $1`, s.tenantId)).rejects.toThrow(REFUSED);
          expect(await owner.activityLog.count({ where: { id: row.id } })).toBe(1);
        }
      });
    }
    it("a mixed bulk delete (non-spend rows + one spend row) is refused as a whole", async () => {
      const { s, runId } = await fresh();
      for (const { db } of clients) {
        await add(owner, s.tenantId, "billing.keep", runId);
        await add(owner, s.tenantId, "tool.spend", runId);
        const before = await count(s.tenantId);
        await expect(db.activityLog.deleteMany({ where: { tenantId: s.tenantId } })).rejects.toThrow(REFUSED);
        expect(await count(s.tenantId)).toBe(before);
      }
    });
    it("the refusal message is constant and carries no row content", async () => {
      const { s, runId } = await fresh();
      const secretish = "zz-row-content-marker-5521";
      const row = await add(owner, s.tenantId, "tool.spend", runId, { toolName: secretish });
      // raw SQL: Prisma's own error text for the model API echoes the calling source lines, which would hold the marker
      const err = await owner.$executeRawUnsafe(`DELETE FROM activity_log WHERE id = $1`, row.id).catch((e: Error) => e);
      expect(String((err as Error).message)).toMatch(REFUSED);
      expect(String((err as Error).message)).not.toContain(secretish);
      expect(String((err as Error).message)).not.toContain(s.tenantId);
    });
    it("a refused attempt inside a transaction aborts it; the row survives", async () => {
      const { s, runId } = await fresh();
      const row = await add(owner, s.tenantId, "tool.spend", runId);
      await expect(owner.$transaction(async (tx) => {
        await tx.activityLog.delete({ where: { id: row.id } });
      })).rejects.toThrow(REFUSED);
      expect(await owner.activityLog.count({ where: { id: row.id } })).toBe(1);
    });
  });

  describe("tenant deletion still works (account deletion and erasure re-application)", () => {
    async function seedSpend(tenantId: string, runId: string, n = 3) {
      for (let i = 0; i < n; i++) for (const k of KINDS) await add(owner, tenantId, k, runId);
    }
    it("production `prisma.tenant.delete` (the account-deletion path): the tenant's spend rows go, the other tenant's stay", async () => {
      const a = await fresh();
      const b = await fresh();
      await seedSpend(a.s.tenantId, a.runId);
      await seedSpend(b.s.tenantId, b.runId);
      await runWithTenant(a.s.tenantId, async () => { await prodPrisma.tenant.delete({ where: { id: a.s.tenantId } }); });
      expect(await owner.tenant.count({ where: { id: a.s.tenantId } })).toBe(0);
      expect(await count(a.s.tenantId)).toBe(0);
      expect(await spendCount(b.s.tenantId)).toBe(9);
    });
    it("schema-owner `tenant.delete` and a raw `DELETE FROM tenants` cascade the spend rows too", async () => {
      const a = await fresh();
      const b = await fresh();
      await seedSpend(a.s.tenantId, a.runId, 40); // many rows in one cascade
      await seedSpend(b.s.tenantId, b.runId, 2);
      await owner.tenant.delete({ where: { id: a.s.tenantId } });
      expect(await count(a.s.tenantId)).toBe(0);
      await owner.$executeRawUnsafe(`DELETE FROM tenants WHERE id = $1`, b.s.tenantId);
      expect(await count(b.s.tenantId)).toBe(0);
    });
    it("`reapplyErasures` (restore-time re-application of an erasure tombstone) deletes the tenant and its spend rows", async () => {
      const a = await fresh();
      const b = await fresh();
      await seedSpend(a.s.tenantId, a.runId);
      await seedSpend(b.s.tenantId, b.runId);
      const hash = subjectHash(a.s.tenantId);
      const now = new Date();
      const res = await reapplyErasures({ ledger: [{ kind: "tenant", hash, erasedAt: now, expiresAt: new Date(now.getTime() + 86_400_000) }] });
      expect(res.tenantsDeleted).toBeGreaterThanOrEqual(1);
      expect(await count(a.s.tenantId)).toBe(0);
      expect(await spendCount(b.s.tenantId)).toBe(9);
      await owner.$executeRawUnsafe(`DELETE FROM erasure_tombstones WHERE subject_hash = $1`, hash);
    });
    for (const level of ["ReadCommitted", "RepeatableRead", "Serializable"] as const) {
      it(`tenant delete inside a ${level} transaction that already took its snapshot works`, async () => {
        const a = await fresh();
        await seedSpend(a.s.tenantId, a.runId);
        await owner.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1`; // snapshot taken before the delete
          await tx.tenant.delete({ where: { id: a.s.tenantId } });
        }, { isolationLevel: level });
        expect(await count(a.s.tenantId)).toBe(0);
      });
    }
    it("rows of another tenant are untouched and still protected while tenant A is being deleted in an open transaction", async () => {
      const a = await fresh();
      const b = await fresh();
      await seedSpend(a.s.tenantId, a.runId);
      const bRow = await add(owner, b.s.tenantId, "tool.spend", b.runId);
      let refused = false;
      await owner.$transaction(async (tx) => {
        await tx.tenant.delete({ where: { id: a.s.tenantId } });
        try { await tx.$executeRawUnsafe(`DELETE FROM activity_log WHERE id = $1`, bRow.id); } catch (e) { refused = REFUSED.test(String(e)); }
        throw new Error("roll back (the test only needs the answer)");
      }).catch(() => undefined);
      expect(refused).toBe(true);
      expect(await owner.activityLog.count({ where: { id: bRow.id } })).toBe(1);
    });
  });

  describe("tricks that must not open the delete door", () => {
    it("tenant deleted and re-created with the SAME id in one transaction: rows written after are protected again", async () => {
      const a = await fresh();
      await add(owner, a.s.tenantId, "tool.spend", a.runId);
      const t = await owner.tenant.findUniqueOrThrow({ where: { id: a.s.tenantId } });
      let refused = false;
      await owner.$transaction(async (tx) => {
        await tx.tenant.delete({ where: { id: a.s.tenantId } });
        await tx.tenant.create({ data: { id: t.id, name: t.name, slug: `${t.slug}-again`, plan: "INDIVIDUAL" } });
        const row = await tx.activityLog.create({ data: { tenantId: t.id, actor: "system", action: "tool.spend", resource: "run", details: {} } });
        try { await tx.$executeRawUnsafe(`DELETE FROM activity_log WHERE id = $1`, row.id); } catch (e) { refused = REFUSED.test(String(e)); }
        throw new Error("roll back (the test only needs the answer)");
      }).catch(() => undefined);
      expect(refused).toBe(true);
      // after the transaction ended (rolled back by the refusal) the original tenant and its row are intact
      expect(await owner.tenant.count({ where: { id: a.s.tenantId } })).toBe(1);
      expect(await spendCount(a.s.tenantId)).toBe(1);
    });
    it("SAVEPOINT game: delete the tenant, roll back to the savepoint, then delete the spend row: refused", async () => {
      const a = await fresh();
      const row = await add(owner, a.s.tenantId, "tool.spend", a.runId);
      await expect(owner.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SAVEPOINT s1`);
        await tx.$executeRawUnsafe(`DELETE FROM tenants WHERE id = $1`, a.s.tenantId);
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT s1`);
        await tx.$executeRawUnsafe(`DELETE FROM activity_log WHERE id = $1`, row.id);
      })).rejects.toThrow(REFUSED);
      expect(await owner.activityLog.count({ where: { id: row.id } })).toBe(1);
    });
    it("a temp table named `tenants` cannot shadow the real one (the guard reads public.tenants only)", async () => {
      const a = await fresh();
      for (const { db } of clients) {
        const row = await add(owner, a.s.tenantId, "tool.spend", a.runId);
        await expect(db.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`CREATE TEMP TABLE tenants (id text) ON COMMIT DROP`);
          await tx.$executeRawUnsafe(`SET LOCAL search_path = pg_temp, public`);
          await tx.$executeRawUnsafe(`DELETE FROM activity_log WHERE id = $1`, row.id);
        })).rejects.toThrow(REFUSED);
        expect(await owner.activityLog.count({ where: { id: row.id } })).toBe(1);
      }
    });
    it("the restricted app role has no TRUNCATE privilege on activity_log (no TRUNCATE trigger is needed)", async () => {
      if (!hasRuntimeRoleDb) return; // only meaningful with the app role configured (CI second pass)
      const r = (await owner.$queryRaw`SELECT has_table_privilege('aicos_app', 'public.activity_log', 'TRUNCATE') AS t`) as Array<{ t: boolean }>;
      expect(r[0].t).toBe(false);
    });
  });

  describe("the unsafe side of the guard itself (same function on a probe table)", () => {
    const probe = `zz_spend_probe_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    beforeAll(async () => {
      await owner.$executeRawUnsafe(`CREATE TABLE public.${probe} (id text PRIMARY KEY, tenant_id text, action text)`);
      await owner.$executeRawUnsafe(`CREATE TRIGGER ${probe}_del BEFORE DELETE ON public.${probe} FOR EACH ROW EXECUTE FUNCTION public.activity_log_spend_guard()`);
    });
    afterAll(async () => {
      await owner.$executeRawUnsafe(`DROP TABLE IF EXISTS public.${probe}`);
    });
    it("tenant id NULL: the delete is refused, always", async () => {
      await owner.$executeRawUnsafe(`INSERT INTO public.${probe} VALUES ($1, NULL, 'tool.spend')`, "n1");
      await expect(owner.$executeRawUnsafe(`DELETE FROM public.${probe} WHERE id = $1`, "n1")).rejects.toThrow(REFUSED);
    });
    it("tenant id of a tenant that does not exist (ghost): the delete is allowed", async () => {
      await owner.$executeRawUnsafe(`INSERT INTO public.${probe} VALUES ($1, $2, 'tool.spend')`, "g1", randomUUID());
      await owner.$executeRawUnsafe(`DELETE FROM public.${probe} WHERE id = $1`, "g1");
    });
    it("tenant id of an existing tenant: refused", async () => {
      const a = await fresh();
      await owner.$executeRawUnsafe(`INSERT INTO public.${probe} VALUES ($1, $2, 'tool.spend')`, "e1", a.s.tenantId);
      await expect(owner.$executeRawUnsafe(`DELETE FROM public.${probe} WHERE id = $1`, "e1")).rejects.toThrow(REFUSED);
    });
    it("tenants table unreadable inside the guard (lock timeout while another transaction holds ACCESS EXCLUSIVE): refused, not allowed", async () => {
      await owner.$executeRawUnsafe(`INSERT INTO public.${probe} VALUES ($1, $2, 'tool.spend')`, "u1", randomUUID());
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const lockedP = new Promise<void>((r) => { locked = r; });
      const holder = owner.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`LOCK TABLE public.tenants IN ACCESS EXCLUSIVE MODE`);
        locked();
        await held;
      }, { timeout: 20_000 });
      await lockedP;
      try {
        await expect(owner.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '300ms'`);
          await tx.$executeRawUnsafe(`DELETE FROM public.${probe} WHERE id = $1`, "u1");
        })).rejects.toThrow(REFUSED);
      } finally {
        release();
        await holder;
      }
      expect(await owner.$queryRawUnsafe(`SELECT id FROM public.${probe} WHERE id = 'u1'`)).toHaveLength(1);
    });
  });

  describe("other activity_log rows behave as today", () => {
    it("non-spend rows can be updated, upserted and deleted (owner and app)", async () => {
      const { s, runId } = await fresh();
      for (const { db } of clients) {
        const row = await add(owner, s.tenantId, "billing.checkout", runId);
        await db.activityLog.update({ where: { id: row.id }, data: { actor: "u" } });
        await db.activityLog.upsert({ where: { id: row.id }, create: { tenantId: s.tenantId, actor: "x", action: "billing.checkout", resource: "run" }, update: { actor: "v" } });
        await db.activityLog.deleteMany({ where: { tenantId: s.tenantId, action: "billing.checkout" } });
        expect(await count(s.tenantId, "billing.checkout")).toBe(0);
      }
    });
    it("budget and per-minute counter are unchanged by refused update / delete attempts", async () => {
      const { s, runId } = await fresh();
      await add(owner, s.tenantId, "tool.spend", runId, { toolName: "tool_x", estimatedMicros: 250_000 });
      await add(owner, s.tenantId, "tool.spend.adjust", runId, { adjustedMicros: 100_000, reserveId: "x" });
      const readBudget = async () => {
        const rows = await owner.activityLog.findMany({ where: { tenantId: s.tenantId, resource: "run", resourceId: runId, action: { in: ["tool.spend", "tool.spend.adjust"] } }, select: { id: true, action: true, details: true } });
        return sumRecordedSpend(rows);
      };
      const minute = async () => ((await owner.$queryRaw`SELECT count(*)::int AS n FROM activity_log WHERE tenant_id = ${s.tenantId} AND action = 'tool.spend' AND details->>'toolName' = 'tool_x' AND created_at >= (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds'`) as Array<{ n: number }>)[0].n;
      const before = [await readBudget(), await minute()];
      for (const { db } of clients) {
        await db.activityLog.deleteMany({ where: { tenantId: s.tenantId } }).catch(() => undefined);
        await db.activityLog.updateMany({ where: { tenantId: s.tenantId }, data: { details: {} } }).catch(() => undefined);
        await db.$executeRawUnsafe(`UPDATE activity_log SET created_at = '2020-01-01' WHERE tenant_id = $1`, s.tenantId).catch(() => undefined);
      }
      expect([await readBudget(), await minute()]).toEqual(before);
      expect(before[1]).toBe(1);
    });
  });

  describe("the migration itself", () => {
    const dir = join(__dirname, "../../../../db/prisma/migrations");
    const find = () => {
      const name = readdirSync(dir).find((n) => n.endsWith("_activity_log_spend_append_only"));
      if (!name) throw new Error("migration activity_log_spend_append_only not found");
      return join(dir, name, "migration.sql");
    };
    const statements = (sql: string) =>
      sql.split(/\n\s*\n/)
        .map((chunk) => chunk.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim())
        .filter(Boolean);
    it("applied a second time raises no error and leaves exactly two guard triggers and one function", async () => {
      const stmts = statements(readFileSync(find(), "utf8"));
      expect(stmts.length).toBeGreaterThanOrEqual(3);
      await owner.$transaction(async (tx) => {
        for (const st of stmts) await tx.$executeRawUnsafe(st);
        for (const st of stmts) await tx.$executeRawUnsafe(st);
      });
      const trg = (await owner.$queryRaw`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'public.activity_log'::regclass AND NOT tgisinternal AND tgname LIKE 'activity_log_spend_%'`) as Array<{ n: number }>;
      const fn = (await owner.$queryRaw`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'activity_log_spend_guard' AND pronamespace = 'public'::regnamespace`) as Array<{ n: number }>;
      expect(trg[0].n).toBe(2);
      expect(fn[0].n).toBe(1);
    });
  });
});
