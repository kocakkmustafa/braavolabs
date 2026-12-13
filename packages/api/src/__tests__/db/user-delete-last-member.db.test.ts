/**
 * YENI-46 — DELETE /users/me: the last-member decision on a REAL Postgres.
 *
 * The unit tests (user-delete-concurrency.test.ts, user-delete-last-owner.test.ts) use an in-memory fake whose
 * tenant lock is a hand-written mutex. These prove the real `SELECT ... FOR UPDATE` on `tenants` does the serialising:
 * two members of one tenant erasing themselves at the same moment never leave a tenant behind with zero members.
 *
 * Overlap is forced, not hoped for: a separate connection holds the tenant row lock, both requests are fired and queue on
 * it, then the lock is released so both start their count at the same moment.
 *
 * Skips unless TEST_DATABASE_URL is set (db-harness.ts); runs in the `test:db` CI step.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;

d("DELETE /users/me last-member decision (real Postgres)", () => {
  let db: PrismaClient;
  let handler: Handler;
  const tenants: string[] = [];

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    const { userRouter } = await import("../../modules/user/user.router");
    const layer = (userRouter as Router as any).stack.find((l: any) => l.route?.path === "/me" && l.route.methods.delete);
    handler = layer.route.stack.at(-1).handle;
  });
  afterAll(async () => { await dropTenants(db, tenants); await db.$disconnect(); });

  async function tenant(owners: number, members = 0) {
    const id = randomUUID();
    tenants.push(id);
    await db.tenant.create({ data: { id, name: "T-del", slug: `t-del-${id.slice(0, 8)}`, plan: "INDIVIDUAL" } });
    const users: string[] = [];
    for (let i = 0; i < owners + members; i++) {
      const uid = randomUUID();
      users.push(uid);
      await db.user.create({
        data: { id: uid, tenantId: id, email: `${uid}@example.invalid`, role: i < owners ? "OWNER" : "MEMBER", createdAt: new Date(2026, 0, 1 + i) },
      });
    }
    // Each user is the sole OWNER of their own company, so the ownership-transfer branch runs too.
    for (const uid of users) {
      const cid = randomUUID();
      await db.company.create({
        data: { id: cid, tenantId: id, name: "C", slug: `c-${cid.slice(0, 8)}`, status: "ACTIVE", members: { create: { tenantId: id, userId: uid, role: "OWNER" } } },
      });
    }
    return { tenantId: id, users };
  }

  async function del(userId: string, tenantId: string) {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const res: any = { statusCode: 200, body: undefined, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    let err: any;
    await runWithTenant(tenantId, async () => {
      await handler({ headers: {}, body: { confirm: "DELETE" }, auth: { userId, tenantId, role: "OWNER" } }, res, (e?: any) => { err = e; });
    });
    return { res, err };
  }

  /** Hold the tenant row lock on a separate connection while `fire` queues its requests, then release. */
  async function overlapped<T>(tenantId: string, fire: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let ready!: () => void;
    const gotLock = new Promise<void>((r) => { ready = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`;
      ready();
      await hold;
    }, { timeout: 30_000 });
    await gotLock;
    const pending = fire();
    await sleep(400);
    release();
    await holder;
    return pending;
  }

  const tenantExists = async (id: string) => (await db.tenant.count({ where: { id } })) === 1;
  const memberCount = (id: string) => db.user.count({ where: { tenantId: id } });

  it("the last two owners erasing themselves at once: exactly one erasure removes the tenant, none leaves it memberless", async () => {
    const { tenantId, users } = await tenant(2);
    const [r1, r2] = await overlapped(tenantId, () => Promise.all([del(users[0], tenantId), del(users[1], tenantId)]));
    expect(r1.err).toBeUndefined();
    expect(r2.err).toBeUndefined();
    expect([r1.res.body.tenantDeleted, r2.res.body.tenantDeleted].filter(Boolean)).toHaveLength(1);
    expect(await tenantExists(tenantId)).toBe(false);
    expect(await memberCount(tenantId)).toBe(0);
  }, 30_000);

  it("two of three members erasing themselves at once: the tenant stays with exactly one member", async () => {
    const { tenantId, users } = await tenant(1, 2);
    const [r1, r2] = await overlapped(tenantId, () => Promise.all([del(users[1], tenantId), del(users[2], tenantId)]));
    expect(r1.err).toBeUndefined();
    expect(r2.err).toBeUndefined();
    expect(r1.res.body.tenantDeleted).toBe(false);
    expect(r2.res.body.tenantDeleted).toBe(false);
    expect(await tenantExists(tenantId)).toBe(true);
    expect(await memberCount(tenantId)).toBe(1);
  }, 30_000);

  it("a join racing the last member's erasure: the tenant is never left holding only a ghost, and no orphan user row appears", async () => {
    const { tenantId, users } = await tenant(1);
    const newId = randomUUID();
    const join = async () => {
      try {
        await db.user.create({ data: { id: newId, tenantId, email: `${newId}@example.invalid`, role: "MEMBER" } });
        return "joined" as const;
      } catch {
        return "rejected" as const;
      }
    };
    const [r, joined] = await overlapped(tenantId, () => Promise.all([del(users[0], tenantId), join()]));
    expect(r.err).toBeUndefined();
    const exists = await tenantExists(tenantId);
    const n = await memberCount(tenantId);
    // Either the join landed first (tenant kept with the new member) or the erasure won (tenant gone, join rejected).
    if (joined === "joined") {
      expect(r.res.body.tenantDeleted).toBe(false);
      expect(exists).toBe(true);
      expect(n).toBe(1);
    } else {
      expect(r.res.body.tenantDeleted).toBe(true);
      expect(exists).toBe(false);
      expect(n).toBe(0);
    }
  }, 30_000);
});
