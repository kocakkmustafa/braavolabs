/**
 * BRA-067 — exercise the mounted routers, including authentication, with
 * real token pairs, Redis, PostgreSQL and a private restoration ledger.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";
import { OUTSIDE_CASCADE, seedDetached, tablesOutsideCascade } from "./detached-fixture";

bindEnvToTestDb();

const hash = (id: string) => createHash("sha256").update(id).digest("hex");
const redisUrl = process.env.TEST_REDIS_URL;

describe.skipIf(!hasTestDb || !redisUrl)("BRA-067 — account deletion over HTTP", () => {
  it("erases one member, then the last member, without affecting a second tenant", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "bra-067-"));
    const ledger = join(dir, "ledger.jsonl");
    vi.stubEnv("ERASURE_LEDGER_PATH", ledger);
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("JWT_SECRET", randomUUID());
    t.onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    });

    const { userRouter } = await import("../../modules/user/user.router");
    const { authRouter } = await import("../../modules/auth/auth.router");
    const { issueTokenPair } = await import("../../modules/auth/auth.service");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { parseLedger } = await import("../../modules/user/erasure-tombstones");
    // Only the per-address counter of this route: other files count in the same Redis at the same time.
    const counted = await redis.keys("rl:refresh:*");
    if (counted.length) await redis.del(...counted);
    const app = express();
    app.use(express.json());
    app.use("/api/v1/users", userRouter);
    app.use("/api/v1/auth", authRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    const db = makeClient();
    const tenants: string[] = [];
    const hashes: string[] = [];
    t.onTestFinished(async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      redis.disconnect();
      await dropTenants(db, tenants);
      await db.erasureTombstone.deleteMany({ where: { subjectHash: { in: hashes } } });
      await db.$disconnect();
    });

    const primary = await seedTenant(db, "shared");
    tenants.push(primary.tenantId);
    const other = await seedTenant(db, "other");
    tenants.push(other.tenantId);
    hashes.push(...tenants.map(hash));
    const { tenantId, companyId } = primary;
    async function member(tenantId: string, role: "OWNER" | "ADMIN") {
      const userId = randomUUID();
      hashes.push(hash(userId));
      const email = `${userId}@example.invalid`;
      await db.user.create({ data: { id: userId, tenantId, role, email } });
      return { userId, tenantId, role };
    }
    const owner = await member(tenantId, "OWNER");
    const admin = await member(tenantId, "ADMIN");
    const neighbor = await member(other.tenantId, "OWNER");
    await db.companyMember.create({ data: { companyId, tenantId, userId: owner.userId, role: "OWNER" } });
    const first = await runWithTenant(tenantId, () => issueTokenPair(owner));
    const last = await runWithTenant(tenantId, () => issueTokenPair(admin));
    const sessions = () => db.pushSession.count({ where: { tenantId } });
    expect(await sessions()).toBe(2);

    const erase = (token: string, confirm = "DELETE") => fetch(`${base}/users/me`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm }),
    });
    async function checkSessionClosed({ token, refreshToken }: typeof first) {
      expect((await erase(token)).status).toBe(401);
      const refresh = await fetch(`${base}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      expect(refresh.status).toBe(401);
    }
    async function checkTombstones(expected: Array<{ kind: string; hash: string }>) {
      const rows = await db.erasureTombstone.findMany({ where: { subjectHash: { in: hashes } } });
      expect(rows).toHaveLength(expected.length);
      expect(rows.map(r => ({ kind: r.subjectKind, hash: r.subjectHash }))).toEqual(expect.arrayContaining(expected));
      const raw = await readFile(ledger, "utf8");
      const lines = parseLedger(raw);
      expect(lines).toHaveLength(expected.length);
      expect(lines.map(({ kind, hash }) => ({ kind, hash }))).toEqual(expect.arrayContaining(expected));
      for (const id of [...tenants, owner.userId, admin.userId, neighbor.userId]) expect(raw).not.toContain(id);
    }

    expect((await erase(first.token, "delete")).status).toBe(400);
    expect(await db.user.count({ where: { tenantId } })).toBe(2);
    await expect(readFile(ledger)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await db.erasureTombstone.count({ where: { subjectHash: { in: hashes } } })).toBe(0);

    const shared = await erase(first.token);
    expect(shared.status).toBe(200);
    expect(await shared.json()).toMatchObject({ success: true, tenantDeleted: false, appleRevocation: "NOT_LINKED" });
    await checkSessionClosed(first);
    expect(await sessions()).toBe(1);
    expect(await db.user.findMany({ where: { tenantId }, select: { id: true } })).toEqual([{ id: admin.userId }]);
    expect(await db.companyMember.findMany({
      where: { tenantId, companyId }, select: { userId: true, role: true },
    })).toEqual([{ userId: admin.userId, role: "OWNER" }]);
    const erasedOwner = { kind: "user", hash: hash(owner.userId) };
    await checkTombstones([erasedOwner]);

    // Tables without a foreign key to the tenant or the user: the cascade alone would leave these rows behind.
    const detached = await seedDetached(db, primary, admin.userId, other);
    t.onTestFinished(() => detached.drop());
    const neighbours = await detached.neighbours();
    expect(neighbours.installs).toHaveLength(detached.otherInstalls);

    const solo = await erase(last.token);
    expect(solo.status).toBe(200);
    expect(await solo.json()).toMatchObject({ success: true, tenantDeleted: true });
    expect(await detached.left()).toEqual(detached.erased);
    expect(await detached.neighbours()).toEqual(neighbours);
    await checkSessionClosed(last);
    expect(await sessions()).toBe(0);
    expect(await db.tenant.count({ where: { id: tenantId } })).toBe(0);
    expect(await db.user.count({ where: { tenantId } })).toBe(0);
    expect(await db.company.count({ where: { tenantId } })).toBe(0);
    // Check the original pipeline by ID directly: a join through the deleted
    // company would also hide an orphan if the cascade ever broke.
    expect(await db.pipeline.count({ where: { id: primary.pipelineId, companyId } })).toBe(0);
    await checkTombstones([erasedOwner, { kind: "user", hash: hash(admin.userId) }, { kind: "tenant", hash: hash(tenantId) }]);

    expect(await db.user.count({ where: { tenantId: other.tenantId, id: neighbor.userId } })).toBe(1);
    expect(await db.pipeline.count({
      where: { id: other.pipelineId, company: { id: other.companyId, tenantId: other.tenantId } },
    })).toBe(1);
  }, 30_000);

  it("knows every table that a deleted tenant does not cascade into", async (t) => {
    const db = makeClient();
    t.onTestFinished(() => db.$disconnect());
    // Fails for a new table without a required cascading key: add the key, or handle the table in detached-data.ts.
    expect((await tablesOutsideCascade(db)).sort()).toEqual(Object.keys(OUTSIDE_CASCADE).sort());
  });
});
