/**
 * Deleting an account ends its web subscription: the mounted routes and the retry against a real PostgreSQL. Only the call to
 * the payment provider is a stand-in; its own behaviour is proven in packages/integrations (end-subscriptions.test.ts).
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
type Ids = { tenantId: string; customerId: string | null; subscriptionId: string | null };
const { provider, log } = vi.hoisted(() => ({
  provider: vi.fn(), log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock("@ai-company-os/integrations", async original => ({
  ...await original<typeof import("@ai-company-os/integrations")>(),
  // Orders of other test files are left alone.
  endSubscriptions: async (_config: unknown, ids: Ids) =>
    [ids.customerId, ids.subscriptionId].some(id => id?.includes("subend")) ? provider(ids) : "unread",
  constructWebhookEvent: (_config: unknown, body: Buffer) => JSON.parse(body.toString()),
}));
vi.mock("../../lib/logger", () => ({ logger: log }));
vi.mock("../../middleware/auth", async () => {
  const { runWithTenant } = await import("../../lib/tenant-context");
  return {
    authMiddleware: (req: express.Request & { auth?: unknown }, _res: unknown, next: () => void) => {
      const tenantId = String(req.headers["x-tenant"]);
      req.auth = { tenantId, userId: String(req.headers["x-user"]), role: "OWNER" };
      runWithTenant(tenantId, next);
    },
  };
});

const MINUTE = 60_000;

describe.skipIf(!hasTestDb)("the web subscription of a deleted account", () => {
  let db: PrismaClient;
  let base: string;
  let close: () => Promise<void>;
  let env: typeof import("../../config/env")["env"];
  let mod: typeof import("../../modules/billing/subscription-end");
  const tenants: string[] = [];
  const customers: string[] = [];
  const events: string[] = [];

  beforeAll(async () => {
    db = makeClient();
    ({ env } = await import("../../config/env"));
    mod = await import("../../modules/billing/subscription-end");
    const { userRouter } = await import("../../modules/user/user.router");
    const { stripeWebhookRouter } = await import("../../modules/billing/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use("/hooks", stripeWebhookRouter);
    app.use("/users", express.json(), userRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise(done => { server.close(() => done()); });
  });
  afterAll(async () => {
    await close?.();
    await db.subscriptionEnd.deleteMany({ where: { stripeCustomerId: { in: customers } } });
    await db.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { in: events } } });
    await dropTenants(db, tenants);
    await db.$disconnect();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    provider.mockReset().mockResolvedValue("ended");
    Object.assign(env, { STRIPE_SECRET_KEY: "synthetic", STRIPE_WEBHOOK_SECRET: "synthetic" });
  });

  async function account({ paid = true, members = 1 } = {}) {
    const tenantId = randomUUID(), customerId = `cus_subend_${randomUUID()}`, subscriptionId = `sub_subend_${randomUUID()}`;
    tenants.push(tenantId); customers.push(customerId);
    await db.tenant.create({ data: { id: tenantId, name: "T", slug: tenantId, plan: "INDIVIDUAL",
      ...(paid ? { stripeCustomerId: customerId, stripeSubscriptionId: subscriptionId } : {}) } });
    const users = Array.from({ length: members }, () => randomUUID());
    for (const id of users) await db.user.create({ data: { id, tenantId, role: "OWNER", email: `${id}@example.invalid` } });
    const erase = async (userId = users[0]!) => {
      const res = await fetch(`${base}/users/me`, { method: "DELETE", body: JSON.stringify({ confirm: "DELETE" }),
        headers: { "Content-Type": "application/json", "x-tenant": tenantId, "x-user": userId } });
      return { status: res.status, body: await res.json() };
    };
    /** Everything the provider confirmed right after the deletion waits for one last look, an hour later. */
    const onlyTheLastLook = async () => expect(await orders()).toMatchObject([{ lastOutcome: "ended" }]);
    const orders = () => db.subscriptionEnd.findMany({ where: { stripeCustomerId: customerId } });
    const exists = async () => await db.tenant.count({ where: { id: tenantId } }) === 1;
    return { tenantId, customerId, subscriptionId, users, erase, orders, onlyTheLastLook, exists };
  }
  const later = (minutes: number) => mod.runSubscriptionEnds(new Date(Date.now() + minutes * MINUTE));
  const asked = (a: { customerId: string }) => provider.mock.calls.filter(([ids]) => ids.customerId === a.customerId).length;

  it("is ended with the account, and nothing about it stays after one last look", async () => {
    const a = await account();
    provider.mockImplementation(async () => {
      expect(await a.exists()).toBe(false); // the erasure is committed before the provider is asked
      expect(await a.orders()).toHaveLength(1); // and so is the order
      return "ended";
    });
    expect(await a.erase()).toMatchObject({ status: 200, body: {
      success: true, tenantDeleted: true, subscriptionCancellation: "ENDED", stripeRequiresManualCancellation: false } });
    const ids = { tenantId: a.tenantId, customerId: a.customerId, subscriptionId: a.subscriptionId };
    expect(provider.mock.calls).toEqual([[ids]]);
    await a.onlyTheLastLook();
    await later(60);
    expect(asked(a)).toBe(1);
    // The provider's search may have been behind: a second customer of the workspace is found now at the latest.
    provider.mockResolvedValue("ended");
    await later(70);
    expect(provider.mock.calls).toEqual([[ids], [ids]]);
    expect(await a.orders()).toEqual([]);
  });

  it("a second call finds no account and asks the provider nothing", async () => {
    const a = await account();
    const both = await Promise.all([a.erase(), a.erase()]);
    expect(both.map(r => r.status).sort()).toEqual([200, 404]);
    expect((await a.erase()).status).toBe(404);
    expect(asked(a)).toBe(1);
  });

  it.each(["unread", "unknown", "throws"] as const)("%s: the account goes, the order stays until the end is proven", async (answer) => {
    const a = await account();
    if (answer === "throws") provider.mockRejectedValue(new Error("connection reset"));
    else provider.mockResolvedValue(answer);
    expect(await a.erase()).toMatchObject({ status: 200, body: {
      success: true, tenantDeleted: true, subscriptionCancellation: "PENDING", stripeRequiresManualCancellation: true } });
    expect(await a.exists()).toBe(false);
    const lastOutcome = answer === "throws" ? "unread" : answer;
    const [order] = await a.orders();
    // Everything that is kept: nothing of a person.
    expect(order).toEqual({ id: expect.any(String), tenantId: a.tenantId, stripeCustomerId: a.customerId, stripeSubscriptionId: a.subscriptionId,
      attempts: 1, nextAttemptAt: expect.any(Date), lastOutcome, createdAt: expect.any(Date) });
    // The operator sees it, without the provider's ids.
    const told = log.error.mock.calls.filter(([line]) => line?.orderId === order!.id);
    expect(told).toEqual([[expect.objectContaining({ outcome: lastOutcome, attempts: 1 }), expect.stringContaining("may still be charged")]]);
    expect(JSON.stringify(told)).not.toMatch(/subend/);

    await later(4);
    expect(asked(a)).toBe(1); // not due yet
    await later(6);
    expect(asked(a)).toBe(2);
    expect(await a.orders()).toMatchObject([{ attempts: 2, lastOutcome }]);
    provider.mockResolvedValue("ended");
    await later(30);
    await a.onlyTheLastLook();
    await later(70);
    expect(await a.orders()).toEqual([]);
    await later(60 * 24 * 30);
    expect(asked(a)).toBe(4);
  });

  it("a checkout page that cannot be closed keeps the order open until the page is over by itself", async () => {
    const a = await account();
    provider.mockResolvedValue("pages_open");
    expect((await a.erase()).body.subscriptionCancellation).toBe("PENDING");
    for (const hours of [1, 3, 9, 24]) {
      await later(hours * 60);
      expect(await a.orders()).toMatchObject([{ lastOutcome: "pages_open" }]);
    }
    await later(24 * 60 * 3); // Stripe closes a page after 24 hours, and the look after that found nothing that runs.
    expect(await a.orders()).toEqual([]);
  });

  it("a provider that never answers does not hold the person up", async () => {
    const a = await account();
    let answer!: (v: string) => void;
    provider.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    const order = await db.subscriptionEnd.create({ data: { tenantId: a.tenantId, stripeCustomerId: a.customerId, nextAttemptAt: new Date(Date.now() + 5 * MINUTE) } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    expect(await runWithTenant(a.tenantId, () => mod.endSubscriptionNow(order, 50))).toBe("PENDING");
    expect(await a.orders()).toHaveLength(1);
    // The answer that comes late still counts.
    answer("ended");
    await vi.waitFor(a.onlyTheLastLook);
    expect(mod.REQUEST_WAIT_MS).toBeLessThanOrEqual(10_000);
  });

  it("is never given up, and asked at least once a day", async () => {
    const a = await account();
    provider.mockResolvedValue("unread");
    await a.erase();
    let at = Date.now();
    for (let i = 2; i <= 9; i++) {
      const [order] = await a.orders();
      expect(order!.nextAttemptAt.getTime() - at).toBeLessThanOrEqual(24 * 60 * MINUTE + 5_000);
      at = order!.nextAttemptAt.getTime();
      await mod.runSubscriptionEnds(new Date(at));
      expect(await a.orders()).toMatchObject([{ attempts: i }]);
    }
  });

  it("two servers do not ask for the same order at once", async () => {
    const a = await account();
    provider.mockResolvedValue("unread");
    await a.erase();
    const at = new Date(Date.now() + 6 * MINUTE);
    await Promise.all([mod.runSubscriptionEnds(at), mod.runSubscriptionEnds(at), mod.runSubscriptionEnds(at)]);
    expect(asked(a)).toBe(2);
  });

  it("without a subscription nothing is written and nobody is asked", async () => {
    const a = await account({ paid: false });
    expect(await a.erase()).toMatchObject({ status: 200, body: { tenantDeleted: true, subscriptionCancellation: "NONE", stripeRequiresManualCancellation: false } });
    expect(provider).not.toHaveBeenCalled();
    expect(await a.exists()).toBe(false);
  });

  it("a customer whose payment was not reported yet is asked about too", async () => {
    const a = await account();
    await db.tenant.update({ where: { id: a.tenantId }, data: { stripeSubscriptionId: null } });
    expect((await a.erase()).body.subscriptionCancellation).toBe("ENDED");
    expect(provider).toHaveBeenCalledWith({ tenantId: a.tenantId, customerId: a.customerId, subscriptionId: null });
  });

  it("payment not configured: the deletion works, and a subscription on record is kept as an open order", async () => {
    Object.assign(env, { STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined });
    const none = await account({ paid: false });
    expect(await none.erase()).toMatchObject({ status: 200, body: { success: true, tenantDeleted: true, subscriptionCancellation: "NONE" } });
    const a = await account();
    expect(await a.erase()).toMatchObject({ status: 200, body: { success: true, tenantDeleted: true, stripeRequiresManualCancellation: true } });
    expect(await a.orders()).toMatchObject([{ lastOutcome: "not_configured" }]);
    expect(provider).not.toHaveBeenCalled();
    // Once payment is configured, the open order is worked off.
    Object.assign(env, { STRIPE_SECRET_KEY: "synthetic" });
    await later(6);
    await a.onlyTheLastLook();
  });

  it("a workspace that lives on keeps its subscription; the last member ends it", async () => {
    const a = await account({ members: 2 });
    expect(await a.erase(a.users[0])).toMatchObject({ status: 200, body: {
      tenantDeleted: false, subscriptionCancellation: "NONE", stripeRequiresManualCancellation: false } });
    expect(provider).not.toHaveBeenCalled();
    expect(await a.orders()).toEqual([]);
    expect(await db.tenant.findUnique({ where: { id: a.tenantId } })).toMatchObject({ stripeSubscriptionId: a.subscriptionId });
    expect((await a.erase(a.users[1])).body).toMatchObject({ tenantDeleted: true, subscriptionCancellation: "ENDED" });
  });

  it("two last members who leave at the same time end it exactly once", async () => {
    const a = await account({ members: 2 });
    const both = await Promise.all(a.users.map(id => a.erase(id)));
    expect(both.map(r => r.body.subscriptionCancellation).sort()).toEqual(["ENDED", "NONE"]);
    expect(asked(a)).toBe(1);
  });

  it("an erasure that is rolled back leaves no order and ends nothing", async () => {
    const a = await account();
    const { tenantTx } = await import("../../lib/db");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await expect(runWithTenant(a.tenantId, () => tenantTx(async tx => {
      await mod.recordSubscriptionEnd(tx, a.tenantId, a);
      throw new Error("rolled back");
    }))).rejects.toThrow("rolled back");
    expect(await a.orders()).toEqual([]);
  });

  it.each(["customer.subscription.deleted", "customer.subscription.updated", "checkout.session.completed", "invoice.payment_failed"])(
    "the later notice %s about an account that is gone is accepted and changes nothing", async (type) => {
      const a = await account();
      await a.erase();
      const id = `evt_subend_${randomUUID()}`;
      events.push(id);
      const res = await fetch(`${base}/hooks/stripe`, { method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": "synthetic" },
        body: JSON.stringify({ id, type, created: Math.floor(Date.now() / 1000), data: { object: {
          id: a.subscriptionId, customer: a.customerId, subscription: a.subscriptionId, status: "canceled", items: { data: [] } } } }) });
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { received: true } });
      expect((await db.stripeWebhookEvent.findUniqueOrThrow({ where: { stripeEventId: id } })).processedAt).toBeInstanceOf(Date);
      expect(await a.exists()).toBe(false);
      expect(await db.entitlementEvent.count({ where: { streamId: a.subscriptionId } })).toBe(0);
      await a.onlyTheLastLook();
    });
});
