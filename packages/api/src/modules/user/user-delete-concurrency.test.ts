/**
 * YENI-31 / YENI-20 — DELETE /users/me: last-member decision is serialized by a tenant row lock,
 * and neither the audit row nor the log output carries a raw e-mail address.
 * In-memory fake DB whose `SELECT ... FROM tenants ... FOR UPDATE` is a real mutex held until the
 * transaction callback returns; a delay between count and delete widens the race window.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";
import { Writable } from "node:stream";

const st = vi.hoisted(() => ({
  users: [] as Array<{ id: string; tenantId: string }>,
  tenants: new Set<string>(),
  audits: [] as any[],
  lockWaiters: new Map<string, Array<() => void>>(),
  held: new Set<string>(),
  inTx: 0,
  netInTx: 0,
  lines: [] as string[],
  ledgerCalls: [] as number[],
  failTombstone: false,
  ghost: false,
}));

const tick = () => new Promise((r) => setTimeout(r, 5));

vi.mock("../../lib/db", () => {
  const acquire = async (id: string) => {
    while (st.held.has(id)) await new Promise<void>((res) => { (st.lockWaiters.get(id) ?? st.lockWaiters.set(id, []).get(id)!).push(res); });
    st.held.add(id);
  };
  const release = (id: string) => { st.held.delete(id); st.lockWaiters.get(id)?.shift()?.(); };
  return {
    prisma: {
      user: { findUnique: vi.fn(async ({ where }: any) => st.ghost || st.users.some((u) => u.id === where.id)
        ? { email: "a@example.invalid", role: "OWNER", appleId: null, tenant: { plan: "FREE", stripeSubscriptionId: null } } : null) },
    },
    tenantTx: async (fn: any) => {
      const locks: string[] = [];
      st.inTx++;
      const tx = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
          const q = strings.join("?");
          if (/FROM tenants WHERE id = \?\s+FOR UPDATE/.test(q)) { await acquire(vals[0]); locks.push(vals[0]); return [{ id: vals[0] }]; }
          if (/FROM users WHERE id = \?\s+AND tenant_id = \?/.test(q)) return st.users.some((u) => u.id === vals[0]) ? [{ id: vals[0] }] : [];
          return [{ id: vals[0] }];
        }),
        user: {
          count: vi.fn(async ({ where }: any) => { const n = st.users.filter((u) => u.tenantId === where.tenantId && u.id !== where.NOT.id).length; await tick(); return n; }),
          delete: vi.fn(async ({ where }: any) => { st.users = st.users.filter((u) => u.id !== where.id); }),
        },
        tenant: { delete: vi.fn(async ({ where }: any) => { st.tenants.delete(where.id); st.users = st.users.filter((u) => u.tenantId !== where.id); }) },
        activityLog: { create: vi.fn(async ({ data }: any) => { st.audits.push(data); }) },
        companyMember: { findMany: vi.fn(async () => []) },
      };
      try { return await fn(tx); } finally { st.inTx--; locks.forEach(release); }
    },
  };
});
vi.mock("../../middleware/auth", () => ({ authMiddleware: (_a: unknown, _b: unknown, next: () => void) => next() }));
vi.mock("../../lib/logger", async () => {
  const pino = (await import("pino")).default;
  const { logOptions } = await vi.importActual<typeof import("../../lib/logger")>("../../lib/logger");
  const stream = new Writable({ write(c, _e, cb) { st.lines.push(c.toString()); cb(); } });
  return { logger: pino({ ...logOptions, level: "debug" }, stream) };
});
vi.mock("../../services/trial-llm", () => ({ getTrialStatus: vi.fn() }));
vi.mock("../../config/env", () => ({ env: { ERASURE_LEDGER_PATH: "/synthetic/ledger.jsonl" } }));
vi.mock("./apple-revocation", async (orig) => ({
  ...(await orig<typeof import("./apple-revocation")>()),
  revokeAppleAccess: vi.fn(async () => { st.netInTx += st.inTx; return "NOT_APPLICABLE"; }),
}));
const detached = vi.hoisted(() => ({ tenant: vi.fn(), user: vi.fn() }));
vi.mock("./detached-data", () => ({ eraseDetachedTenantData: detached.tenant, eraseDetachedUserData: detached.user }));
vi.mock("./erasure-tombstones", () => ({
  recordErasureTombstones: vi.fn(async () => { if (st.failTombstone) throw new Error("tombstone failed"); return [{ kind: "user", hash: "h", erasedAt: new Date(), expiresAt: new Date() }]; }),
  appendErasureLedger: vi.fn(async () => { st.ledgerCalls.push(st.inTx); }),
}));

const { userRouter } = await import("./user.router");

async function del(userId: string, tenantId = "t1") {
  const layer = (userRouter as Router as any).stack.find((l: any) => l.route?.path === "/me" && l.route.methods.delete);
  const res: any = { body: undefined, status() { return this; }, json(p: unknown) { this.body = p; return this; } };
  let err: any;
  await layer.route.stack.at(-1).handle({ headers: {}, body: { confirm: "DELETE" }, auth: { userId, tenantId } }, res, (e?: any) => { err = e; });
  return { res, err };
}

beforeEach(() => {
  st.users = [{ id: "a", tenantId: "t1" }, { id: "b", tenantId: "t1" }];
  st.tenants = new Set(["t1"]);
  st.audits = []; st.lines = []; st.held.clear(); st.lockWaiters.clear(); st.inTx = 0; st.netInTx = 0; st.ledgerCalls = []; st.failTombstone = false; st.ghost = false;
});

describe("DELETE /users/me concurrency + privacy", () => {
  it("two members deleted concurrently: the tenant is never left behind without members", async () => {
    const [r1, r2] = await Promise.all([del("a"), del("b")]);
    expect(r1.err).toBeUndefined();
    expect(r2.err).toBeUndefined();
    const members = st.users.filter((u) => u.tenantId === "t1").length;
    expect(st.tenants.has("t1") ? members : 0).toBe(0); // tenant gone, or still has members
    expect(st.tenants.has("t1")).toBe(false); // both members erased -> the tenant goes with the last one
    expect([r1.res.body.tenantDeleted, r2.res.body.tenantDeleted].filter(Boolean)).toHaveLength(1);
  });

  it("takes the tenant row lock first, scoped by tenant id with a bound parameter", async () => {
    const src = (await import("node:fs")).readFileSync(new URL("./user.router.ts", import.meta.url), "utf8");
    expect(src).toMatch(/\$queryRaw`SELECT id FROM tenants WHERE id = \$\{tenantId\} FOR UPDATE`/);
  });

  it("no external call (Apple revocation) runs inside the transaction", async () => {
    await del("a");
    expect(st.netInTx).toBe(0);
  });

  it("audit row and captured log output contain no e-mail shaped string", async () => {
    await Promise.all([del("a"), del("b")]);
    const shape = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/;
    expect(st.audits.length).toBe(2);
    expect(JSON.stringify(st.audits)).not.toMatch(shape);
    expect(st.lines.length).toBeGreaterThan(0);
    expect(st.lines.join("")).not.toMatch(shape);
  });

  it("ledger file is appended after commit (outside the transaction), once per deletion", async () => {
    await del("a");
    expect(st.ledgerCalls).toEqual([0]);
  });

  it("a rolled-back deletion leaves no ledger entry", async () => {
    st.failTombstone = true;
    const { err } = await del("a");
    expect(err).toBeDefined();
    expect(st.ledgerCalls).toEqual([]);
    expect(st.users.map((u) => u.id)).toContain("a");
  });

  it("double click: the second request for an already erased user gets 404, not 500", async () => {
    const first = await del("a");
    expect(first.err).toBeUndefined();
    const second = await del("a");
    expect(second.err).toMatchObject({ statusCode: 404 });
  });

  it("tenant locked but the user row is gone (read-then-lock race): 404, nothing written", async () => {
    st.ghost = true; // the pre-transaction read still sees the user
    st.users = [{ id: "b", tenantId: "t1" }]; // "a" vanished before the lock
    const { err } = await del("a");
    expect(err).toMatchObject({ statusCode: 404 });
    expect(st.tenants.has("t1")).toBe(true);
    expect(st.audits).toEqual([]);
    expect(st.ledgerCalls).toEqual([]);
  });
});
