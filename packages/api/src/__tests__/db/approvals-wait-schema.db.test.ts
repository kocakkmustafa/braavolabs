/** OTO-02: the mark `open_ended` and the deadline trigger. Without the mark every write ends as under migration 20261218010000. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const oldBody = () => {
  const sql = readFileSync(resolve(__dirname, "../../../../db/prisma/migrations/20261218010000_approval_deadline/migration.sql"), "utf8");
  return sql.slice(sql.indexOf("CREATE FUNCTION"), sql.indexOf("CREATE TRIGGER")).replace("enforce_approval_deadline", "pg_temp.old_deadline");
};

d("approvals.open_ended", () => {
  let db: PrismaClient;
  let seed: Seed;
  let runId: string;
  let userId: string;
  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "waitschema");
    runId = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
  });
  afterAll(async () => { await dropTenants(db, [seed.tenantId]); await db.$disconnect(); });

  const card = (extra: Record<string, unknown> = {}) => db.approval.create({ data: {
    runId, tenantId: seed.tenantId, type: "SPEND", status: "PENDING", description: "gate", ...extra } });
  const decide = async (id: string, status: "APPROVED" | "REJECTED" = "APPROVED") =>
    (await db.approval.updateMany({ where: { id, status: "PENDING" }, data: { status, decidedBy: userId, decidedAt: new Date() } })).count;

  it("is false unless it is written, and a row without it gets the 24 hours", async () => {
    const row = await card({ createdAt: ago(1) });
    expect(row.openEnded).toBe(false);
    expect(row.expiresAt!.getTime() - row.createdAt.getTime()).toBe(24 * HOUR);
  });

  it("without the mark every insert and decision ends as under the older function", async () => {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(oldBody());
      const columns = "id text, status text, action_hash text, nonce text, decided_by text, expires_at timestamp, created_at timestamp, open_ended boolean NOT NULL DEFAULT false";
      for (const [table, fn] of [["w_old", "pg_temp.old_deadline"], ["w_new", "public.enforce_approval_deadline"]]) {
        const trigger = (on: string) => tx.$executeRawUnsafe(`CREATE TRIGGER t BEFORE INSERT OR UPDATE OF status ON ${on} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
        await tx.$executeRawUnsafe(`CREATE TEMP TABLE ${table} (${columns}) ON COMMIT DROP`);
        await trigger(table);
        await tx.$executeRawUnsafe(`INSERT INTO ${table} (id, status, action_hash, nonce, expires_at, created_at)
          SELECT concat_ws('/', s, coalesce(h, '-'), coalesce(n, '-'), coalesce(e, '-'), left(c, 4)), s, h, n, e::timestamp, c::timestamp
          FROM unnest(ARRAY['PENDING','APPROVED']) s, unnest(ARRAY[NULL,'h']) h, unnest(ARRAY[NULL,'n']) n,
            unnest(ARRAY[NULL,'2000-01-01','2999-01-01','infinity']) e, unnest(ARRAY['2000-01-01',(now() AT TIME ZONE 'UTC')::text]) c`);
        for (const [i, set] of ["status='APPROVED', decided_by='u'", "status='REJECTED', decided_by='u'", "status='REJECTED'"].entries()) {
          await tx.$executeRawUnsafe(`CREATE TEMP TABLE ${table}_${i} (LIKE ${table} INCLUDING DEFAULTS) ON COMMIT DROP`);
          await tx.$executeRawUnsafe(`INSERT INTO ${table}_${i} SELECT * FROM ${table}`);
          await trigger(`${table}_${i}`);
          await tx.$executeRawUnsafe(`UPDATE ${table}_${i} SET ${set}`);
        }
      }
      const read = (t: string) => tx.$queryRawUnsafe<unknown[]>(`SELECT id, status, decided_by, expires_at::text FROM ${t} ORDER BY id`);
      for (const suffix of ["", "_0", "_1", "_2"]) {
        const before = await read(`w_old${suffix}`);
        expect(before).toHaveLength(64);
        expect(await read(`w_new${suffix}`)).toEqual(before);
      }
    });
  });

  it("with the mark no date is written, and a decision after days is taken", async () => {
    const plain = await card({ openEnded: true, createdAt: ago(24 * 9) });
    const hashed = await card({ openEnded: true, createdAt: ago(24 * 9), actionHash: "h", nonce: randomUUID() });
    expect([plain.expiresAt, hashed.expiresAt]).toEqual([null, null]);
    expect(await decide(plain.id)).toBe(1);
    expect(await decide(hashed.id, "REJECTED")).toBe(1);
  });

  it("a date the marked row carries itself still ends it for a person, not for the system", async () => {
    const own = await card({ openEnded: true, expiresAt: ago(1) });
    expect(own.expiresAt).not.toBeNull();
    expect(await decide(own.id)).toBe(0);
    expect(await decide(own.id, "REJECTED")).toBe(0);
    expect((await db.approval.updateMany({ where: { id: own.id, status: "PENDING" }, data: { status: "REJECTED" } })).count).toBe(1);
    const open = await card({ openEnded: true, expiresAt: new Date(Date.now() + HOUR) });
    expect(await decide(open.id)).toBe(1);
  });

  it("new preferences: reminders on, no zone, never reminded", async () => {
    const pref = await db.notificationPref.create({ data: { userId } });
    expect([pref.approvalReminders, pref.timeZone, pref.remindedOn]).toEqual([true, null, null]);
  });
});
