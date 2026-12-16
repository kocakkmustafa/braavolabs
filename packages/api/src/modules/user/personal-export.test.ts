/**
 * BRA-145 — GET /users/me/export: the requester's OWN personal data as a JSON download.
 * In-memory fake Prisma: every findMany/findUnique applies the `where` it is given, so a missing
 * user/tenant condition would surface other people's rows here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Router } from "express";

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  users: [] as Row[], tenants: [] as Row[], members: [] as Row[], approvals: [] as Row[], runs: [] as Row[],
  devices: [] as Row[], prefs: [] as Row[], publishers: [] as Row[], logs: [] as Row[], mobileSubs: [] as Row[],
  selects: [] as unknown[], created: [] as Row[], windows: [] as Row[],
}));

vi.mock("../../lib/db", () => {
  const eq = (row: Row, where: Row): boolean => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && "tenantId" in (v as Row) && (k === "run" || k === "company")) return row[k]?.tenantId === (v as Row).tenantId;
    if (k === "OR") return (v as Row[]).some((w) => eq(row, w));
    if (v instanceof Date) return row[k].getTime() === v.getTime();
    if (v && typeof v === "object" && "lt" in v) return row[k] < v.lt;
    if (v && typeof v === "object" && "gt" in v) return row[k] > v.gt;
    return row[k] === v;
  });
  const many = (rows: () => Row[]) => vi.fn(async (a: Row) => {
    db.selects.push(a.select);
    db.windows.push({ take: a.take, orderBy: a.orderBy });
    return rows().filter((r) => eq(r, a.where ?? {})).slice(0, a.take);
  });
  const one = (rows: () => Row[], key: string) => vi.fn(async (a: Row) => { db.selects.push(a.select); return rows().find((r) => r[key] === a.where[key]) ?? null; });
  return {
    prisma: {
      user: {
        findUnique: vi.fn(async (a: Row) => {
          db.selects.push(a.select);
          const u = db.users.find((x) => x.id === a.where.id);
          return u ? { ...u, tenant: db.tenants.find((t) => t.id === u.tenantId) } : null;
        }),
      },
      companyMember: { findMany: many(() => db.members) },
      approval: { findMany: many(() => db.approvals) },
      run: { findMany: many(() => db.runs) },
      device: { findMany: many(() => db.devices) },
      notificationPref: { findUnique: one(() => db.prefs, "userId") },
      skillPublisher: { findUnique: one(() => db.publishers, "userId") },
      activityLog: { findMany: many(() => db.logs), create: vi.fn(async (a: Row) => { db.created.push(a.data); }) },
      mobileSubscription: { findMany: many(() => db.mobileSubs) },
    },
  };
});
vi.mock("../../middleware/auth", () => ({ authMiddleware: (_a: unknown, _b: unknown, next: () => void) => next() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: vi.fn(() => (_a: unknown, _b: unknown, next: () => void) => next()) }));
vi.mock("../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../services/trial-llm", () => ({ getTrialStatus: vi.fn() }));
vi.mock("../../config/env", () => ({ env: { ERASURE_LEDGER_PATH: "/synthetic/ledger.jsonl" } }));

const { userRouter } = await import("./user.router");
const { rateLimit } = await import("../../middleware/rateLimit");

const SECRET_KEYS = [
  "passwordHash", "password_hash", "pushToken", "pushTokenHash", "pushPayloadHash", "tokenHash", "encryptedApiKey",
  "apiKey", "totpSecret", "recoveryCodes", "refreshToken", "accessToken", "webhookSecret", "stripeCustomerId",
  "stripeSubscriptionId", "latestReceipt", "originalTransactionId", "resetTokenHash", "emailVerifyTokenHash", "ip",
  "googleId", "githubId", "appleId", "oidcSubject",
];

function seed() {
  db.tenants = [
    { id: "tA", name: "Tenant A", plan: "TEAM", trialRunsUsed: 1, trialRunsLimit: 3, stripeCustomerId: "cus_SECRET", stripeSubscriptionId: "sub_SECRET", createdAt: new Date("2026-01-01") },
    { id: "tB", name: "Tenant B", plan: "INDIVIDUAL", trialRunsUsed: 0, trialRunsLimit: 3, stripeCustomerId: "cus_B", createdAt: new Date("2026-01-02") },
  ];
  const secretUser = {
    passwordHash: "HASH_SECRET", resetTokenHash: "RESET_SECRET", emailVerifyTokenHash: "VERIFY_SECRET", githubId: "gh1", appleId: null, oidcSubject: null,
  };
  db.users = [
    { id: "uA", tenantId: "tA", email: "a@example.invalid", name: "Alice", role: "OWNER", googleId: "g1", aiConsentAt: null, createdAt: new Date("2026-02-01"), ...secretUser },
    { id: "uA2", tenantId: "tA", email: "a2@example.invalid", name: "Alice Two", role: "MEMBER", googleId: null, createdAt: new Date("2026-02-02"), ...secretUser },
    { id: "uB", tenantId: "tB", email: "b@example.invalid", name: "Bob", role: "OWNER", googleId: null, createdAt: new Date("2026-02-03"), ...secretUser },
  ];
  db.members = [
    { id: "m1", tenantId: "tA", companyId: "cA", userId: "uA", role: "OWNER", createdAt: new Date(), company: { tenantId: "tA", name: "Co A" }, tenant: { name: "Tenant A" } },
    { id: "m2", tenantId: "tB", companyId: "cB", userId: "uA", role: "MEMBER", createdAt: new Date(), company: { tenantId: "tB", name: "Co B" }, tenant: { name: "Tenant B" } }, // member of both
    { id: "m3", tenantId: "tB", companyId: "cB", userId: "uB", role: "OWNER", createdAt: new Date(), company: { tenantId: "tB", name: "Co B" }, tenant: { name: "Tenant B" } },
    { id: "m4", tenantId: "tA", companyId: "cA", userId: "uA2", role: "MEMBER", createdAt: new Date(), company: { tenantId: "tA", name: "Co A" }, tenant: { name: "Tenant A" } },
  ];
  db.approvals = [
    { id: "ap1", decidedBy: "uA", run: { tenantId: "tA" }, runId: "r1", type: "SPEND", status: "APPROVED", decidedAt: new Date(), createdAt: new Date(), amountUsd: "1.00", description: "x", metadata: {} },
    { id: "ap2", decidedBy: "uB", run: { tenantId: "tB" }, runId: "r2", type: "SPEND", status: "REJECTED", decidedAt: new Date(), createdAt: new Date(), amountUsd: "9.00" },
    { id: "ap3", decidedBy: "uA2", run: { tenantId: "tA" }, runId: "r1", type: "SPEND", status: "APPROVED", decidedAt: new Date(), createdAt: new Date(), amountUsd: "2.00" },
  ];
  db.runs = [
    { id: "r1", tenantId: "tA", ownerUserId: "uA", status: "COMPLETED", trigger: "manual", createdAt: new Date(), completedAt: null, deliveryApprovedAt: null, input: { secret: "RUN_INPUT" } },
    { id: "r2", tenantId: "tB", ownerUserId: "uB", status: "FAILED", trigger: "manual", createdAt: new Date(), completedAt: null, deliveryApprovedAt: null },
    // Same user id, OTHER tenant: must not appear while the session tenant is A.
    { id: "r3", tenantId: "tB", ownerUserId: "uA", status: "FAILED", trigger: "manual", createdAt: new Date(), completedAt: null, deliveryApprovedAt: null },
  ];
  db.approvals.push({ id: "ap4", decidedBy: "uA", run: { tenantId: "tB" }, runId: "r3", type: "SPEND", status: "APPROVED", decidedAt: new Date(), createdAt: new Date() });
  db.devices = [
    { id: "d1", userId: "uA", platform: "ios", deviceName: "Phone A", osVersion: "19", locale: "tr", lastSeenAt: new Date(), createdAt: new Date(), pushToken: "ExponentPushToken[SECRET]", pushTokenHash: "H" },
    { id: "d2", userId: "uB", platform: "android", deviceName: "Phone B", osVersion: "16", locale: "en", lastSeenAt: new Date(), createdAt: new Date() },
  ];
  db.prefs = [
    { userId: "uA", approvals: true, risks: true, runs: false, drafts: false },
    { userId: "uB", approvals: false, risks: false, runs: true, drafts: true },
  ];
  db.publishers = [{ userId: "uA", handle: "alice", verified: true, official: false, status: "ACTIVE", strikes: 0, createdAt: new Date() }];
  db.logs = [
    { id: "l1", tenantId: "tA", actor: "uA", action: "user.update", resource: "user", resourceId: "uA", createdAt: new Date(), ip: "10.0.0.1", details: { x: "LOG_DETAIL" } },
    { id: "l2", tenantId: "tA", actor: "uA2", action: "user.update", resource: "user", resourceId: "uA2", createdAt: new Date(), ip: "10.0.0.2" },
    { id: "l3", tenantId: "tB", actor: "uB", action: "run.start", resource: "run", resourceId: "r2", createdAt: new Date() },
    { id: "l4", tenantId: "tB", actor: "uA", action: "other.tenant.action", resource: "run", resourceId: "r3", createdAt: new Date() },
  ];
  db.mobileSubs = [
    { id: "s1", tenantId: "tA", provider: "apple", productId: "p", status: "active", planTier: "TEAM", startedAt: new Date(), expiresAt: new Date(), autoRenew: true, originalTransactionId: "OTX_SECRET", latestReceipt: "RECEIPT_SECRET" },
    { id: "s2", tenantId: "tB", provider: "google", productId: "q", status: "active", planTier: "INDIVIDUAL", startedAt: new Date(), expiresAt: new Date(), autoRenew: true, originalTransactionId: "OTX_B" },
  ];
  db.selects = []; db.created = []; db.windows = [];
}

function route(more = false) {
  const path = more ? "/me/export/page" : "/me/export";
  const layer = (userRouter as Router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[more ? "post" : "get"]);
  if (!layer) throw new Error(`No route ${path}`);
  return layer.route;
}
async function exportFor(userId: string, tenantId: string, options?: { body?: unknown }) {
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: 200, body: undefined,
    setHeader(k: string, v: string) { headers[k] = v; return this; },
    status(c: number) { this.statusCode = c; return this; },
    json(p: unknown) { this.body = p; return this; },
  };
  let err: any;
  await route(!!options && "body" in options).stack.at(-1).handle({
    headers: {}, auth: { userId, tenantId }, query: options ? { paged: "1" } : {}, body: options?.body,
  }, res, (e?: any) => { err = e; });
  return { res, headers, err };
}

describe("BRA-145: personal data export", () => {
  beforeEach(seed);

  it("exists as GET /users/me/export behind a per-user hourly rate limit", () => {
    expect(route().stack.length).toBeGreaterThan(1); // limiter + handler
    const opts = vi.mocked(rateLimit).mock.calls.find(([o]) => o.keyPrefix === "rl:user:export")?.[0];
    if (!opts) throw new Error("Missing export limiter");
    expect(opts.windowMs).toBe(60 * 60 * 1000);
    expect(opts.maxRequests).toBeLessThanOrEqual(10);
    expect(opts.identify?.({ auth: { tenantId: "tA", userId: "uA" } } as Request)).toBe("tA:uA");
  });

  it("answers as a no-store JSON attachment named by date", async () => {
    const { headers, res, err } = await exportFor("uA", "tA");
    expect(err).toBeUndefined();
    expect(headers["Cache-Control"]).toBe("no-store");
    expect(headers["Content-Disposition"]).toMatch(/^attachment; filename="braavolabs-data-export-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(res.statusCode).toBe(200);
  });

  it("reads one extra row per list with a unique tie-breaker on equal timestamps", async () => {
    await exportFor("uA", "tA");
    const windowFor = (direction: string) => ({ take: 1001, orderBy: [{ createdAt: direction }, { id: direction }] });
    expect(db.windows).toEqual([windowFor("asc"), ...Array(5).fill(windowFor("desc"))]);
  });

  it.each([999, 1000, 1001])("reports truncation only beyond the cap for %i owned runs", async count => {
    const [mine, otherOwner, otherTenant] = db.runs;
    db.runs = [otherOwner, otherTenant, ...Array.from({ length: count }, (_, i) => ({ ...mine, id: `owned-${i}` }))];
    const { res } = await exportFor("uA", "tA");
    expect(res.body.exportLimits).toEqual({ perList: 1000, truncatedLists: count > 1000 ? ["ownedRuns"] : [] });
    expect(res.body.ownedRuns).toHaveLength(Math.min(count, 1000));
    expect(res.body.ownedRuns.at(-1).id).toBe(`owned-${Math.min(count, 1000) - 1}`);
    expect(JSON.stringify(res.body)).not.toContain("owned-1000");
  });

  it.each([
    ["members", "companyMemberships", "companyId"],
    ["approvals", "approvalDecisions", "id"],
    ["devices", "devices", "id"],
    ["logs", "activity", "resourceId"],
    ["mobileSubs", "subscription.storeSubscriptions", "productId"],
  ] as const)("reports only the overflowing %s list and excludes its extra row", async (table, path, field) => {
    const row = db[table][0];
    db[table] = Array.from({ length: 1001 }, (_, i) => ({ ...row, [field]: `entry-${i}` }));
    const { res } = await exportFor("uA", "tA");
    expect(res.body.exportLimits).toEqual({ perList: 1000, truncatedLists: [path] });
    expect(res.body).toHaveProperty(`${path}.length`, 1000);
    expect(JSON.stringify(res.body)).not.toContain("entry-1000");
  });

  it("lists all truncated sections for this request only", async () => {
    db.runs = Array(1001).fill(db.runs[0]);
    db.logs = Array(1001).fill(db.logs[0]);
    const a = await exportFor("uA", "tA");
    const b = await exportFor("uB", "tB");
    expect(a.res.body.exportLimits.truncatedLists).toEqual(["ownedRuns", "activity"]);
    expect(b.res.body.exportLimits.truncatedLists).toEqual([]);
  });

  it("contains the requester's profile, memberships, decisions, devices and subscription summary", async () => {
    const { res } = await exportFor("uA", "tA");
    const b = res.body;
    expect(b.profile).toMatchObject({ id: "uA", email: "a@example.invalid", name: "Alice" });
    expect(b.profile.signInProviders.sort()).toEqual(["github", "google"]);
    expect(b.tenant).toMatchObject({ id: "tA", name: "Tenant A", role: "OWNER" });
    expect(b.companyMemberships.map((m: Row) => m.companyId).sort()).toEqual(["cA"]); // the row in tenant B (member of both) is not exported here
    expect(b.approvalDecisions.map((a: Row) => a.id)).toEqual(["ap1"]);
    expect(b.devices.map((d: Row) => d.id)).toEqual(["d1"]);
    expect(b.notificationPreferences).toMatchObject({ approvals: true });
    expect(b.skillPublisher).toMatchObject({ handle: "alice" });
    expect(b.subscription.plan).toBe("TEAM");
    expect(b.subscription.storeSubscriptions.map((s: Row) => s.productId)).toEqual(["p"]);
    expect(b.ownedRuns.map((r: Row) => r.id)).toEqual(["r1"]);
    expect(b.activity.map((l: Row) => l.action)).toEqual(["user.update"]);
  });

  it("never leaks secret fields or values, even when the rows carry them", async () => {
    const { res } = await exportFor("uA", "tA");
    const json = JSON.stringify(res.body);
    for (const k of SECRET_KEYS) expect(json, `key ${k}`).not.toContain(`"${k}"`);
    for (const v of ["HASH_SECRET", "RESET_SECRET", "VERIFY_SECRET", "ExponentPushToken", "cus_SECRET", "sub_SECRET", "OTX_SECRET", "RECEIPT_SECRET", "10.0.0.1", "RUN_INPUT", "LOG_DETAIL"]) {
      expect(json).not.toContain(v);
    }
  });

  it("never asks the database for secret columns", async () => {
    await exportFor("uA", "tA");
    const asked = JSON.stringify(db.selects);
    for (const k of ["passwordHash", "pushToken", "pushTokenHash", "encryptedApiKey", "resetTokenHash", "emailVerifyTokenHash", "latestReceipt", "originalTransactionId", "stripeCustomerId", "stripeSubscriptionId", "ip"]) {
      expect(asked, k).not.toContain(`"${k}"`);
    }
  });

  it("omits an inconsistent membership pointing to a company in another tenant", async () => {
    db.members.push({ ...db.members[0], companyId: "foreign-company", company: db.members[1].company });
    for (const options of [undefined, {}]) {
      const { res } = await exportFor("uA", "tA", options);
      expect(res.body.companyMemberships.map((m: Row) => m.companyId)).toEqual(["cA"]);
    }
  });

  it("tenant separation: B's rows and the other member's rows are absent from A's export", async () => {
    const { res } = await exportFor("uA", "tA");
    const json = JSON.stringify(res.body);
    for (const v of ["uB", "b@example.invalid", "Bob", "uA2", "a2@example.invalid", "Phone B", "ap2", "ap3", "ap4", "\"r2\"", "\"r3\"", "\"s2\"", "run.start", "other.tenant.action"]) {
      expect(json, v).not.toContain(v);
    }
    // The same user's rows in ANOTHER tenant are not exported under tenant A's session.
    expect(res.body.ownedRuns.map((r: Row) => r.id)).toEqual(["r1"]);
    expect(res.body.approvalDecisions.map((a: Row) => a.id)).toEqual(["ap1"]);
    expect(res.body.activity.map((l: Row) => l.action)).toEqual(["user.update"]);
    expect(res.body.tenant.id).toBe("tA");
    expect(res.body.activity.every((l: Row) => l.resource !== "run")).toBe(true);
  });

  it("the symmetric export for B holds none of A's rows", async () => {
    const { res } = await exportFor("uB", "tB");
    const json = JSON.stringify(res.body);
    for (const v of ["a@example.invalid", "Alice", "Phone A", "ap1", "Tenant A", "alice"]) expect(json, v).not.toContain(v);
    expect(res.body.approvalDecisions.map((a: Row) => a.id)).toEqual(["ap2"]);
  });

  it("an unknown user is a 404 and an export is audit-logged otherwise", async () => {
    const miss = await exportFor("ghost", "tA");
    expect(miss.err?.statusCode).toBe(404);
    await exportFor("uA", "tA");
    expect(db.created.some((l) => l.action === "user.data_export" && l.actor === "uA" && l.tenantId === "tA")).toBe(true);
  });
});

describe("BRA-145: explicit paged downloads", () => {
  beforeEach(() => {
    seed();
    vi.stubEnv("ENCRYPTION_KEY", "synthetic-export-test-key".repeat(2));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  const first = () => exportFor("uA", "tA", {});
  const more = (cursor: unknown) => exportFor("uA", "tA", { body: { cursor } });
  const stamp = new Date("2025-01-01T00:00:00Z");

  it("uses a separate per-user continuation quota without charging a fresh export", () => {
    const opts = vi.mocked(rateLimit).mock.calls.find(([o]) => o.keyPrefix === "rl:auth:export-page")?.[0];
    expect(opts).toMatchObject({ windowMs: 60000, maxRequests: 20 });
    expect(route(true).stack.length).toBeGreaterThan(1);
  });

  it("ends at exactly the cap without a phantom page", async () => {
    db.runs = Array.from({ length: 1000 }, (_, i) => ({ ...db.runs[0], id: String(1000 - i) }));
    const { headers, res } = await first();
    expect(headers["Content-Disposition"]).toBeUndefined();
    expect(res.body.exportLimits).toEqual({ perList: 1000, page: 1, truncatedLists: [], nextCursor: null });
  });

  it("continues each list independently across ties, a deleted boundary and a later insert", async () => {
    const rows = (base: Row, prefix: string, count: number, asc = false) => Array.from({ length: count }, (_, i) => ({
      ...base, id: prefix + String(asc ? i : count - i).padStart(5, "0"), createdAt: stamp,
    }));
    db.members = rows(db.members[0], "m", 1001, true).map(r => ({ ...r, companyId: r.id }));
    db.approvals = rows(db.approvals[0], "a", 1001);
    db.devices = rows(db.devices[0], "d", 1001);
    db.logs = rows(db.logs[0], "private-log-", 1001).map((r, i) => ({ ...r, resourceId: String(i) }));
    db.mobileSubs = rows(db.mobileSubs[0], "private-sub-", 1001).map((r, i) => ({ ...r, productId: String(i) }));
    const runs = rows(db.runs[0], "run", 2001);
    db.runs = [...runs, { ...runs[0], id: "old", createdAt: new Date(stamp.getTime() - 1) }];
    const a = (await first()).res.body;
    expect(a.exportLimits).toMatchObject({ page: 1, nextCursor: expect.any(String) });
    expect(a.exportLimits.truncatedLists).toHaveLength(6);
    db.runs.splice(999, 1);
    db.runs.unshift({ ...runs[0], id: "new", createdAt: new Date(stamp.getTime() + 1) });
    db.runs.push({ ...runs[0], id: "other", tenantId: "tB", createdAt: new Date(0) });
    db.runs.push({ ...runs[0], id: "not-mine", ownerUserId: "uA2", createdAt: new Date(0) });
    const b = (await more(a.exportLimits.nextCursor)).res.body;
    expect(b.exportLimits).toMatchObject({ page: 2, truncatedLists: ["ownedRuns"] });
    expect(b.companyMemberships.map((r: Row) => r.companyId)).toEqual(["m01000"]);
    expect(b.approvalDecisions.map((r: Row) => r.id)).toEqual(["a00001"]);
    expect(b.devices.map((r: Row) => r.id)).toEqual(["d00001"]);
    expect(b.activity.map((r: Row) => r.resourceId)).toEqual(["1000"]);
    expect(b.subscription.storeSubscriptions.map((r: Row) => r.productId)).toEqual(["1000"]);
    expect(JSON.stringify([a, b])).not.toMatch(/private-log-|private-sub-|OTX_SECRET|LOG_DETAIL|HASH_SECRET/);
    db.windows = [];
    const c = (await more(b.exportLimits.nextCursor)).res.body;
    expect(c.exportLimits).toEqual({ perList: 1000, page: 3, truncatedLists: [], nextCursor: null });
    expect(db.windows).toHaveLength(1);
    expect([c.companyMemberships, c.approvalDecisions, c.devices, c.activity, c.subscription.storeSubscriptions]).toEqual([[], [], [], [], []]);
    expect([...a.ownedRuns, ...b.ownedRuns, ...c.ownedRuns].map(r => r.id)).toEqual([...runs.map(r => r.id), "old"]);
    expect((await more(b.exportLimits.nextCursor)).res.body.ownedRuns).toEqual(c.ownedRuns);
  });

  it("rejects foreign, modified, noncanonical or expired cursors and never restarts on invalid input", async () => {
    db.runs = Array(1001).fill(db.runs[0]);
    const cursor = (await first()).res.body.exportLimits.nextCursor as string;
    expect(cursor).toBeTypeOf("string");
    const options = { body: { cursor } };
    expect((await exportFor("uA2", "tA", options)).err?.statusCode).toBe(400);
    expect((await exportFor("uB", "tB", options)).err?.statusCode).toBe(400);
    const modified = cursor.slice(0, 12) + (cursor[12] === "a" ? "b" : "a") + cursor.slice(13);
    for (const bad of [undefined, null, 4, [], "", "v3:old", "x".repeat(8193), modified, cursor + "!"]) {
      expect((await more(bad)).err?.statusCode).toBe(400);
    }
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 3600001);
    expect((await more(cursor)).err?.statusCode).toBe(400);
    expect(db.created).toHaveLength(1);
    expect(db.windows).toHaveLength(6);
  });
});
