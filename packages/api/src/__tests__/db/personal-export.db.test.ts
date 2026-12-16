/**
 * BRA-145 — the personal data export on a REAL Postgres (also under the restricted runtime role when
 * TEST_RUNTIME_DATABASE_URL is set): two tenants, three users. A user who also holds a membership row in
 * the other tenant still only ever receives their own rows; the other tenant's data and the other member's
 * data are absent, and no secret column value rides along.
 *
 * Skips unless TEST_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

d("BRA-145: personal data export is user- and tenant-scoped on a real database", () => {
  let db: PrismaClient;
  let A: Seed;
  let B: Seed;
  let exportHandler: Handler;
  let pageHandler: Handler;
  const uA = randomUUID();
  const uA2 = randomUUID();
  const uB = randomUUID();
  const tag = randomUUID().slice(0, 8);
  // mobile_subscriptions_google_identity_format_check: google rows must be `google:` + 64 lowercase hex.
  const GOOGLE_B_IDENTITY = `google:${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;

  async function exportOf(userId: string, tenantId: string, page?: { cursor?: string }) {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const headers: Record<string, string> = {};
    const res = {
      statusCode: 200, body: undefined as any,
      setHeader(k: string, v: string) { headers[k] = v; return this; },
      status(c: number) { this.statusCode = c; return this; },
      json(p: unknown) { this.body = p; return this; },
    };
    let err: unknown;
    await runWithTenant(tenantId, async () => {
      const handler = page?.cursor !== undefined ? pageHandler : exportHandler;
      const query = page && page.cursor === undefined ? { paged: "1" } : {};
      await handler({ headers: {}, body: page ?? {}, query, auth: { userId, tenantId, role: "OWNER" } }, res, (e?: unknown) => { err = e; });
    });
    if (err) throw err;
    return { body: res.body, headers, json: JSON.stringify(res.body) };
  }

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    A = await seedTenant(db, `exp-a-${tag}`);
    B = await seedTenant(db, `exp-b-${tag}`);
    const mk = (id: string, tenantId: string, name: string) => db.user.create({
      data: { id, tenantId, email: `${id}@example.invalid`, name, role: "OWNER", passwordHash: "PW_HASH_SECRET", githubId: `gh-${id}` },
    });
    await mk(uA, A.tenantId, `Alice-${tag}`);
    await mk(uA2, A.tenantId, `Alice2-${tag}`);
    await mk(uB, B.tenantId, `Bob-${tag}`);

    // uA is a member in BOTH tenants; the others only in their own.
    await db.companyMember.create({ data: { tenantId: A.tenantId, companyId: A.companyId, userId: uA, role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId: B.tenantId, companyId: B.companyId, userId: uA, role: "MEMBER" } });
    await db.companyMember.create({ data: { tenantId: A.tenantId, companyId: A.companyId, userId: uA2, role: "MEMBER" } });
    await db.companyMember.create({ data: { tenantId: B.tenantId, companyId: B.companyId, userId: uB, role: "OWNER" } });

    const runA = await seedRun(db, A, "COMPLETED");
    const runB = await seedRun(db, B, "COMPLETED");
    await db.run.update({ where: { id: runA }, data: { ownerUserId: uA } });
    await db.run.update({ where: { id: runB }, data: { ownerUserId: uB } });
    // The SAME user (uA) also owns a run, decided an approval and acted in tenant B: not part of an export made in tenant A.
    const runAinB = await seedRun(db, B, "COMPLETED");
    await db.run.update({ where: { id: runAinB }, data: { ownerUserId: uA } });
    await db.approval.create({ data: { runId: runAinB, tenantId: B.tenantId, description: `a-in-b-decision-${tag}`, status: "APPROVED", decidedBy: uA, decidedAt: new Date() } });
    await db.activityLog.create({ data: { tenantId: B.tenantId, actor: uA, action: `other.tenant.action.${tag}`, resource: "run", resourceId: runAinB } });
    await db.approval.create({ data: { runId: runA, tenantId: A.tenantId, description: `a-decision-${tag}`, status: "APPROVED", decidedBy: uA, decidedAt: new Date() } });
    await db.approval.create({ data: { runId: runA, tenantId: A.tenantId, description: `a2-decision-${tag}`, status: "APPROVED", decidedBy: uA2, decidedAt: new Date() } });
    await db.approval.create({ data: { runId: runB, tenantId: B.tenantId, description: `b-decision-${tag}`, status: "REJECTED", decidedBy: uB, decidedAt: new Date() } });

    await db.device.create({ data: { userId: uA, pushToken: "ExponentPushToken[A_SECRET]", platform: "ios", deviceName: `PhoneA-${tag}` } });
    await db.device.create({ data: { userId: uB, pushToken: "ExponentPushToken[B_SECRET]", platform: "android", deviceName: `PhoneB-${tag}` } });
    await db.activityLog.create({ data: { tenantId: A.tenantId, actor: uA, action: "user.update", resource: "user", resourceId: uA, ip: "203.0.113.7", details: { note: "LOG_DETAIL_SECRET" } } });
    await db.activityLog.create({ data: { tenantId: A.tenantId, actor: uA2, action: "user.update", resource: "user", resourceId: uA2 } });
    await db.activityLog.create({ data: { tenantId: B.tenantId, actor: uB, action: "run.start", resource: "run", resourceId: runB } });
    await db.mobileSubscription.create({
      data: {
        tenantId: A.tenantId, provider: "apple", productId: `prod-a-${tag}`, originalTransactionId: `OTX-A-${tag}`, status: "active", planTier: "TEAM",
        startedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await db.mobileSubscription.create({
      data: {
        tenantId: B.tenantId, provider: "google", productId: `prod-b-${tag}`, originalTransactionId: GOOGLE_B_IDENTITY, status: "active", planTier: "INDIVIDUAL",
        startedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    const { userRouter } = await import("../../modules/user/user.router");
    exportHandler = getHandler(userRouter as Router, "get", "/me/export");
    pageHandler = getHandler(userRouter as Router, "post", "/me/export/page");
  });

  afterAll(async () => {
    await dropTenants(db, [A.tenantId, B.tenantId]);
    await db.$disconnect();
  });

  it("A's export holds A's own rows, as a no-store attachment", async () => {
    const { body, headers } = await exportOf(uA, A.tenantId);
    expect(headers["Cache-Control"]).toBe("no-store");
    expect(headers["Content-Disposition"]).toMatch(/^attachment; filename="braavolabs-data-export-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(body.profile).toMatchObject({ id: uA, name: `Alice-${tag}`, signInProviders: ["github"] });
    expect(body.tenant).toMatchObject({ id: A.tenantId, role: "OWNER" });
    // Exactly the requester's own row in the session tenant: not the other member's row, not the row in tenant B.
    expect(body.companyMemberships.map((m: { companyId: string; role: string }) => `${m.companyId}:${m.role}`)).toEqual([`${A.companyId}:OWNER`]);
    expect(body.approvalDecisions).toHaveLength(1);
    expect(body.ownedRuns).toHaveLength(1);
    expect(body.activity.map((l: { action: string }) => l.action)).toEqual(["user.update"]);
    expect(body.devices.map((x: { deviceName: string }) => x.deviceName)).toEqual([`PhoneA-${tag}`]);
    expect(body.subscription.storeSubscriptions.map((s: { productId: string }) => s.productId)).toEqual([`prod-a-${tag}`]);
  });

  it("B's data and the other member's data are absent from A's export", async () => {
    const { json } = await exportOf(uA, A.tenantId);
    for (const v of [uB, uA2, B.tenantId, B.companyId, `Bob-${tag}`, `Alice2-${tag}`, `PhoneB-${tag}`, `prod-b-${tag}`, "run.start", `other.tenant.action.${tag}`, `a-in-b-decision-${tag}`]) {
      expect(json, v).not.toContain(v);
    }
  });

  it("A's export never carries a secret column value", async () => {
    const { json } = await exportOf(uA, A.tenantId);
    for (const v of ["PW_HASH_SECRET", "ExponentPushToken", "A_SECRET", "LOG_DETAIL_SECRET", "203.0.113.7", `OTX-A-${tag}`, `gh-${uA}`, "passwordHash", "pushToken"]) {
      expect(json, v).not.toContain(v);
    }
  });

  it("B's export holds none of A's rows", async () => {
    const { json, body } = await exportOf(uB, B.tenantId);
    expect(body.profile.id).toBe(uB);
    for (const v of [uA, uA2, A.tenantId, A.companyId, `Alice-${tag}`, `PhoneA-${tag}`, `prod-a-${tag}`, `a-decision-${tag}`]) {
      expect(json, v).not.toContain(v);
    }
  });

  it("a token for the wrong tenant gets nothing", async () => {
    await expect(exportOf(uA, B.tenantId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("pages tied timestamps in both directions after the boundary rows are removed", async () => {
    const userId = randomUUID();
    const { tenantId } = A;
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "MEMBER" } });
    const createdAt = new Date("2025-01-01T00:00:00Z");
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `${userId}-${String(i).padStart(4, "0")}`);
    const companies = ids(1001);
    await db.company.createMany({ data: companies.map(id => ({ id, tenantId, name: id, slug: id })) });
    await db.companyMember.createMany({
      data: companies.map(companyId => ({ id: companyId, tenantId, companyId, userId, createdAt })),
    });

    const events = ids(2001).reverse();
    const activity = { actor: userId, tenantId, action: "user.update", resource: "user", createdAt };
    await db.activityLog.createMany({
      data: [
        ...events.map(id => ({ ...activity, id, resourceId: id })),
        // Both would land on a later page if either scope predicate went missing.
        { ...activity, id: `${userId}-0001a`, actor: uA2 },
        { ...activity, id: `${userId}-0001b`, tenantId: B.tenantId },
      ],
    });

    const first = await exportOf(userId, tenantId, {});
    expect(first.headers["Cache-Control"]).toBe("no-store");
    expect(first.headers["Content-Disposition"]).toBeUndefined();
    expect(first.body.exportLimits).toMatchObject({
      page: 1, truncatedLists: ["companyMemberships", "activity"], nextCursor: expect.any(String),
    });
    const cursor = first.body.exportLimits.nextCursor;
    await expect(exportOf(uA2, tenantId, { cursor })).rejects.toMatchObject({ statusCode: 400 });
    await expect(exportOf(uB, B.tenantId, { cursor })).rejects.toMatchObject({ statusCode: 400 });
    await db.companyMember.delete({ where: { id: companies[999] } });
    await db.activityLog.delete({ where: { id: events[999] } });

    const second = await exportOf(userId, tenantId, { cursor });
    expect(second.body.exportLimits).toMatchObject({ page: 2, truncatedLists: ["activity"], nextCursor: expect.any(String) });
    const last = await exportOf(userId, tenantId, { cursor: second.body.exportLimits.nextCursor });
    expect(last.body.exportLimits).toEqual({ page: 3, perList: 1000, truncatedLists: [], nextCursor: null });
    const pages = [first.body, second.body, last.body];
    expect(pages.map(p => p.companyMemberships.length)).toEqual([1000, 1, 0]);
    expect(pages.map(p => p.activity.length)).toEqual([1000, 1000, 1]);
    expect(pages.flatMap(p => p.companyMemberships.map((m: { companyId: string }) => m.companyId))).toEqual(companies);
    expect(pages.flatMap(p => p.activity.map((a: { resourceId: string }) => a.resourceId))).toEqual(events);
  }, 30_000);
});
