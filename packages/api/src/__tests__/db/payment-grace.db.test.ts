/**
 * NO_PAYMENT_GRACE: a plan runs exactly as long as it is paid (modules/billing/payment-grace.ts). Real routes and PostgreSQL
 * (owner and aicos_app). Google and Apple are fakes behind `fetch`, Stripe's reads are replaced; invented data, no provider is called.
 */
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const DAY = 86_400_000;
const INDIVIDUAL = "com.braavolabs.individual.monthly";
const TEAM = "com.braavolabs.team.monthly";
const APP = "com.example.plan";
const stripe = vi.hoisted(() => ({ reasons: {} as Record<string, string | null>, asked: 0, running: false, live: null as object | null, sent: [] as number[] }));
vi.mock("@ai-company-os/integrations", async (original) => ({
  ...await original<typeof import("@ai-company-os/integrations")>(),
  getInvoiceChange: async (_config: unknown, id: string) => {
    stripe.asked += 1;
    if (!(id in stripe.reasons)) throw new Error("no answer");
    return { reason: stripe.reasons[id], subscriptionId: null, lines: [] };
  },
  askSubscription: async () => stripe.running ? { state: "found", subscription: { id: "sub_x", status: "past_due", current_period_end: 1, cancel_at_period_end: false } } : { state: "none" },
  getSubscription: async () => stripe.live,
  updateSubscriptionSeats: async (_config: unknown, _id: string, _item: string, quantity: number) => { stripe.sent.push(quantity); },
  createCustomer: async () => `cus_${randomUUID()}`,
  createCheckoutSession: async () => "https://checkout.example.invalid",
}));
vi.mock("../../modules/billing/iap/jws", async (original) => ({
  ...await original<typeof import("../../modules/billing/iap/jws")>(),
  verifyAppleJws: async (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString()),
}));
vi.mock("google-auth-library", () => ({
  JWT: class { transporter = { interceptors: { request: { add: () => undefined } } }; async getAccessToken() { return { token: randomUUID() }; } },
  OAuth2Client: class {
    transporter = { interceptors: { request: { add: () => undefined } } };
    async verifyIdToken() { return { getPayload: () => ({ email: "push@example.invalid", email_verified: true }) }; }
  },
}));

type Store = "apple" | "google";

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("a plan runs as long as it is paid (Postgres)", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  const prices = { INDIVIDUAL: `price_${randomUUID()}`, TEAM: `price_${randomUUID()}` };
  /** What the store says about a purchase. `ends`: the end of the paid time; in grace Google names the end of its extension instead. */
  interface Said { state: "active" | "grace" | "hold" | "canceled"; ends: number; productId?: string }
  const store = new Map<string, Said>();
  const GRACE_ENDS = Date.now() + 5 * DAY;
  const signed = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${"A".repeat(86)}`;
  const transaction = (id: string, s: Said) => signed({ originalTransactionId: id, bundleId: APP, productId: s.productId ?? INDIVIDUAL,
    environment: "Production", originalPurchaseDate: Date.now() - 90 * DAY, expiresDate: s.ends });
  const renewal = (id: string, s: Said) => signed({ originalTransactionId: id, productId: s.productId ?? INDIVIDUAL, environment: "Production",
    autoRenewStatus: 1, ...(s.state === "grace" ? { gracePeriodExpiresDate: GRACE_ENDS } : {}) });
  function answer(url: string, init?: RequestInit): Response {
    if (url.startsWith("https://api.storekit")) {
      const id = decodeURIComponent(url.split("/subscriptions/")[1] ?? "");
      const s = store.get(id);
      if (!s || url.includes("sandbox")) return new Response("{}", { status: 404 });
      return Response.json({ data: [{ subscriptionGroupIdentifier: "g", lastTransactions: [{ originalTransactionId: id,
        status: { active: 1, canceled: 1, hold: 3, grace: 4 }[s.state], signedTransactionInfo: transaction(id, s), signedRenewalInfo: renewal(id, s) }] }] });
    }
    if (init?.method === "POST") return new Response("{}");
    const s = store.get(decodeURIComponent(url.split("/tokens/")[1] ?? ""));
    if (!s) return new Response("{}", { status: 410 });
    return Response.json({
      subscriptionState: `SUBSCRIPTION_STATE_${{ active: "ACTIVE", hold: "ON_HOLD", grace: "IN_GRACE_PERIOD", canceled: "CANCELED" }[s.state]}`,
      startTime: new Date(Date.now() - 40 * DAY).toISOString(), acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
      lineItems: [{ productId: s.productId ?? INDIVIDUAL, expiryTime: new Date(s.state === "grace" ? GRACE_ENDS : s.ends).toISOString(), autoRenewingPlan: { autoRenewEnabled: true } }],
    });
  }

  let server: Server;
  let base = "";
  let ledger: typeof import("../../modules/billing/entitlement-ledger.service");
  let context: typeof import("../../lib/tenant-context");
  let sweeper: typeof import("../../modules/billing/iap/reverify-sweeper");
  beforeAll(async () => {
    for (const [name, value] of Object.entries({
      REDIS_URL: process.env.TEST_REDIS_URL!, JWT_SECRET: randomUUID(), GOOGLE_PLAY_PACKAGE_NAME: APP, APPLE_BUNDLE_ID: APP, APPLE_KEY_ID: "K1", APPLE_ISSUER_ID: randomUUID(),
      GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify({ client_email: "x@example.invalid", private_key: randomUUID() })).toString("base64"),
      GOOGLE_PUBSUB_AUDIENCE: "https://example.invalid", GOOGLE_PUBSUB_SA_EMAIL: "push@example.invalid",
      APPLE_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      STRIPE_SECRET_KEY: randomUUID(), STRIPE_WEBHOOK_SECRET: randomUUID(), STRIPE_CREATOR_PRICE_ID: prices.INDIVIDUAL, STRIPE_PRO_PRICE_ID: prices.TEAM,
    })) vi.stubEnv(name, value);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) =>
      /^https:\/\/(api\.storekit|androidpublisher)/.test(String(url)) ? answer(String(url), init) : real(url, init));
    ledger = await import("../../modules/billing/entitlement-ledger.service");
    context = await import("../../lib/tenant-context");
    sweeper = await import("../../modules/billing/iap/reverify-sweeper");
    const { billingRouter, stripeWebhookRouter } = await import("../../modules/billing/router");
    const { iapRouter } = await import("../../modules/billing/iap/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use("/webhooks", stripeWebhookRouter);
    app.use(express.json());
    app.use("/billing/iap", iapRouter);
    app.use("/billing", billingRouter);
    app.use(errorHandler);
    await new Promise<void>((done) => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  beforeEach(async () => {
    await (await import("../../lib/redis")).redis.del("rl:iap:webhook:127.0.0.1");
    for (const [name, value] of Object.entries({ NO_PAYMENT_GRACE: "true", WEB_CHECKOUT: "true", TEAM_SEATS: "", TEAM_SINGLE_SEAT_SINCE: "", IAP_ACCOUNT_TOKEN_CHECK: "" })) vi.stubEnv(name, value);
    store.clear();
    Object.assign(stripe, { reasons: { in_cycle: "subscription_cycle", in_change: "subscription_update", in_unnamed: null }, asked: 0, running: false, live: null, sent: [] });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
    (await import("../../lib/redis")).redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function workspace() {
    const [tenantId, userId] = [randomUUID(), randomUUID()];
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "plan", slug: tenantId, plan: "FREE", stripeCustomerId: `cus_${tenantId}` } });
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    const session = jwt.sign({ userId, tenantId, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    const call = async (method: string, path: string, body?: object) => {
      const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${session}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    return {
      tenantId, call,
      handIn: (provider: Store, receipt: string, productId = INDIVIDUAL) => call("POST", "/billing/iap/verify", { provider, receipt, productId }),
      says: async () => (await call("GET", "/billing/iap/entitlement")).body,
      /** What every limit of the plan asks, here and in the worker. */
      plan: () => context.runWithTenant(tenantId, () => ledger.getEffectivePlan(tenantId, null)),
      events: async () => (await db.entitlementEvent.findMany({ where: { tenantId }, orderBy: [{ sourceTimestamp: "asc" }, { createdAt: "asc" }] })).map(e => e.type),
      /** The paid time passes: the end we have on record lies `days` back. */
      passes: async (days: number) => {
        const expiresAt = new Date(Date.now() - days * DAY);
        await db.entitlementEvent.updateMany({ where: { tenantId }, data: { expiresAt } });
        await db.mobileSubscription.updateMany({ where: { tenantId }, data: { expiresAt } });
      },
    };
  }
  const purchase = (s: Said) => { const id = randomBytes(12).toString("hex"); store.set(id, s); return id; };
  const push = async (path: string, body: object) => {
    const res = await fetch(base + path, { method: "POST", headers: { authorization: "Bearer push", "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(await res.json()).toMatchObject({ ok: true });
  };
  /** The store reports on a purchase as it is now. */
  const report = (provider: Store, id: string) => provider === "google"
    ? push("/billing/iap/google/notify", { message: { messageId: randomUUID(), publishTime: new Date().toISOString(), data: Buffer.from(JSON.stringify({ packageName: APP, subscriptionNotification: { notificationType: 6, purchaseToken: id } })).toString("base64") } })
    : push("/billing/iap/apple/notify", { signedPayload: signed({ notificationType: "DID_FAIL_TO_RENEW", notificationUUID: randomUUID(), signedDate: Date.now(),
      data: { bundleId: APP, environment: "Production", signedTransactionInfo: transaction(id, store.get(id)!), signedRenewalInfo: renewal(id, store.get(id)!) } }) });
  const soon = () => Date.now() + 20 * DAY;

  describe.each(["apple", "google"] as const)("%s", (provider) => {
    async function unpaid(daysAgo = 1) {
      const w = await workspace();
      const id = purchase({ state: "active", ends: soon() });
      expect(await w.handIn(provider, id)).toMatchObject({ status: 200, body: { outcome: "granted", effectiveTier: "INDIVIDUAL" } });
      expect(await w.plan()).toBe("INDIVIDUAL");
      await w.passes(daysAgo);
      store.set(id, { state: "grace", ends: Date.now() - daysAgo * DAY });
      await report(provider, id);
      return { w, id };
    }

    it("a failed renewal ends the plan at once, and the payment brings it back", async () => {
      const { w, id } = await unpaid();
      expect(await w.plan()).toBe("MANUAL_REVIEW");
      expect((await db.tenant.findUnique({ where: { id: w.tenantId } }))!.plan).toBe("MANUAL_REVIEW");
      const said = await w.says();
      expect(said).toMatchObject({ hasActiveMobileSubscription: false, effectiveTier: null, status: "inactive", gracePeriodExpiresAt: null, hasManualReview: false, paymentRetry: provider });
      expect(said).not.toHaveProperty("unrecordedPlan");
      // Nobody is sold a second plan while the store may still collect the first.
      expect(await w.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" })).toMatchObject({ status: 409, body: { code: "PLAN_ALREADY_PAID" } });
      // Told once more, also after the store has given up its grace: nothing else.
      await report(provider, id);
      store.set(id, { state: "hold", ends: Date.now() - DAY });
      await report(provider, id);
      expect(await w.says()).toMatchObject({ effectiveTier: null, paymentRetry: provider });
      const ends = soon();
      store.set(id, { state: "active", ends });
      await report(provider, id);
      expect(await w.plan()).toBe("INDIVIDUAL");
      expect(await w.says()).toMatchObject({ effectiveTier: "INDIVIDUAL", status: "active", expiresAt: new Date(ends).toISOString(), autoRenew: true });
    });

    it("the payment brings it back from the grace itself too", async () => {
      const { w, id } = await unpaid();
      store.set(id, { state: "active", ends: soon() });
      await report(provider, id);
      expect(await w.plan()).toBe("INDIVIDUAL");
      expect(await w.events()).toEqual(["purchase", "grace", "renewal"]);
    });

    it("time that is paid is never cut", async () => {
      const { w } = await unpaid(-2);
      expect(await w.plan()).toBe("INDIVIDUAL");
      // No grace, and the end is that of the paid time.
      expect(await w.says()).toMatchObject({ effectiveTier: "INDIVIDUAL", status: "active", gracePeriodExpiresAt: null });
      const ends = Date.parse((await w.says()).expiresAt);
      expect(Math.abs(ends - Date.now() - 2 * DAY)).toBeLessThan(60_000);
      expect(await context.runWithTenant(w.tenantId, () => ledger.getEffectivePlan(w.tenantId, null, { now: new Date(ends + 1) }))).toBe("MANUAL_REVIEW");
    });

    it("handed in while it is unpaid it gives nothing, and the phone hears so", async () => {
      const w = await workspace();
      const id = purchase({ state: "grace", ends: Date.now() - DAY });
      const { status, body } = await w.handIn(provider, id);
      expect({ status, body }).toMatchObject({ status: 200, body: { outcome: "inactive", receiptTier: null, effectiveTier: null, providerStatus: "inactive" } });
      expect(body).not.toHaveProperty("reviewCaseId");
      expect(await w.says()).toMatchObject({ effectiveTier: null, paymentRetry: provider });
      store.set(id, { state: "active", ends: soon() });
      expect(await w.handIn(provider, id)).toMatchObject({ body: { outcome: "granted", effectiveTier: "INDIVIDUAL" } });
    });

    it("switched off everything is as before, and the switch also holds for a retry that began earlier", async () => {
      vi.stubEnv("NO_PAYMENT_GRACE", "false");
      const { w, id } = await unpaid();
      const before = { effectiveTier: "INDIVIDUAL", status: "in_grace_period", gracePeriodExpiresAt: new Date(GRACE_ENDS).toISOString() };
      expect(await w.says()).toMatchObject(before);
      expect(await w.handIn(provider, id)).toMatchObject({ body: { outcome: "granted", effectiveTier: "INDIVIDUAL", providerStatus: "in_grace_period" } });
      vi.stubEnv("NO_PAYMENT_GRACE", "true");
      expect([await w.plan(), (await w.says()).effectiveTier]).toEqual(["MANUAL_REVIEW", null]);
      vi.stubEnv("NO_PAYMENT_GRACE", "");
      expect(await w.plan()).toBe("INDIVIDUAL");
      expect(await w.says()).toMatchObject(before);
    });

    it("another plan that is paid stays", async () => {
      const { w } = await unpaid();
      const other = purchase({ state: "active", ends: soon() });
      await w.handIn(provider === "apple" ? "google" : "apple", other);
      expect(await w.says()).toMatchObject({ effectiveTier: "INDIVIDUAL", status: "active" });
    });
  });

  it("cancelled in Google's grace: the end Google names then is the one that counts", async () => {
    const w = await workspace();
    const id = purchase({ state: "active", ends: soon() });
    await w.handIn("google", id);
    await w.passes(1);
    for (const [state, ends, plan] of [["grace", 0, "MANUAL_REVIEW"], ["canceled", Date.now() - DAY, "MANUAL_REVIEW"], ["canceled", soon(), "INDIVIDUAL"]] as const) {
      store.set(id, { state, ends });
      await report("google", id);
      expect(await w.plan()).toBe(plan);
    }
  });

  it("the check that runs by the clock ends it too, and takes the payment", async () => {
    const w = await workspace();
    const id = purchase({ state: "active", ends: soon() });
    await w.handIn("apple", id);
    await w.passes(1);
    const sweep = () => context.runWithoutTenant("test:payment-grace", () => sweeper.sweepIapReverify({
      enabled: true, dryRun: false, configured: true, tenantId: w.tenantId, claim: async () => true, pause: async () => undefined }));
    store.set(id, { state: "grace", ends: Date.now() - DAY });
    await sweep();
    expect([await w.plan(), await w.events()]).toEqual(["MANUAL_REVIEW", ["purchase", "grace"]]);
    store.set(id, { state: "active", ends: soon() });
    await sweep();
    expect(await w.plan()).toBe("INDIVIDUAL");
  });

  describe("stripe", () => {
    const now = () => Math.floor(Date.now() / 1000);
    // Stripe has begun the new period already when its payment fails. One fixed time: every event names the same end.
    const PERIOD = { current_period_start: now() - 3600, current_period_end: now() + 30 * 86_400 };
    interface More { invoice?: unknown; plan?: keyof typeof prices; ago?: number; quantity?: number; cancels?: boolean }
    const subscription = (w: { tenantId: string }, status: string, more: More = {}) => ({ id: `sub_${w.tenantId}`, customer: `cus_${w.tenantId}`, status,
      cancel_at_period_end: more.cancels ?? false, latest_invoice: more.invoice, ...PERIOD,
      items: { data: [{ id: "si_1", quantity: more.quantity ?? 1, price: { id: prices[more.plan ?? "INDIVIDUAL"] } }] } });
    async function send(type: string, object: object, ago = 0) {
      const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: "event", type, livemode: false, created: now() - ago, data: { object } });
      const v1 = createHmac("sha256", process.env.STRIPE_WEBHOOK_SECRET!).update(`${now()}.${payload}`).digest("hex");
      return (await fetch(`${base}/webhooks/stripe`, { method: "POST", body: payload, headers: { "content-type": "application/json", "stripe-signature": `t=${now()},v1=${v1}` } })).status;
    }
    const says = (w: { tenantId: string }, status: string, more: More = {}) => send("customer.subscription.updated", subscription(w, status, more), more.ago);
    /** Stripe reports the failed payment itself as well, and says there what the invoice is for. */
    const fails = (w: { tenantId: string }, reason: string | null, ago: number, end = PERIOD.current_period_end) => send("invoice.payment_failed", {
      id: "in_1", customer: `cus_${w.tenantId}`, subscription: `sub_${w.tenantId}`, billing_reason: reason, amount_due: 100, attempt_count: 1,
      lines: { data: [{ period: { end: end - 30 * 86_400 } }, { period: { end } }] } }, ago);

    it.each([["in_cycle"], ["in_unnamed"], [undefined]])("a failed renewal ends the plan at once, and the payment brings it back: %s", async (invoice) => {
      const w = await workspace();
      expect(await says(w, "active", { ago: 100 })).toBe(200);
      expect(await w.plan()).toBe("INDIVIDUAL");
      expect(await says(w, "past_due", { invoice, ago: 50 })).toBe(200);
      expect(await w.plan()).toBe("MANUAL_REVIEW");
      expect(await w.says()).toMatchObject({ effectiveTier: null, status: "inactive" });
      stripe.running = true;
      expect(await w.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" })).toMatchObject({ status: 409, body: { code: "PLAN_ALREADY_PAID" } });
      // Later attempts change nothing.
      expect(await says(w, "past_due", { invoice, ago: 20 })).toBe(200);
      expect(await w.plan()).toBe("MANUAL_REVIEW");
      expect(await says(w, "active", { ago: 5 })).toBe(200);
      expect(await w.plan()).toBe("INDIVIDUAL");
    });

    it("an unpaid change within the period leaves the plan that is paid", async () => {
      const w = await workspace();
      await says(w, "active", { ago: 100 });
      expect(await says(w, "past_due", { invoice: "in_change", plan: "TEAM", ago: 50 })).toBe(200);
      expect([await w.plan(), await w.events()]).toEqual(["INDIVIDUAL", ["renewal", "auto_renew"]]);
      // The next renewal is not paid either.
      await says(w, "past_due", { invoice: "in_cycle", plan: "TEAM", ago: 20 });
      expect(await w.plan()).toBe("MANUAL_REVIEW");
      // A change does not bring it back.
      await says(w, "past_due", { invoice: "in_change", plan: "TEAM", ago: 10 });
      expect(await w.plan()).toBe("MANUAL_REVIEW");
    });

    it("a cancellation beside an unpaid change is taken over, and its withdrawal too; the paid time stays", async () => {
      const w = await workspace();
      await says(w, "active", { ago: 100 });
      const { expiresAt } = await w.says();
      await says(w, "past_due", { invoice: "in_change", plan: "TEAM", cancels: true, ago: 50 });
      expect(await w.says()).toMatchObject({ effectiveTier: "INDIVIDUAL", status: "active", autoRenew: false, expiresAt });
      await says(w, "past_due", { invoice: "in_change", plan: "TEAM", ago: 40 });
      expect(await w.says()).toMatchObject({ effectiveTier: "INDIVIDUAL", autoRenew: true, expiresAt });
      // An event from before, delivered late, changes nothing.
      await says(w, "past_due", { invoice: "in_change", plan: "TEAM", cancels: true, ago: 45 });
      expect(await w.says()).toMatchObject({ autoRenew: true, expiresAt });
    });

    it("an unpaid change does not end a plan from before the ledger", async () => {
      const w = await workspace();
      await db.tenant.update({ where: { id: w.tenantId }, data: { plan: "PRO" } });
      expect(await says(w, "past_due", { invoice: "in_change", plan: "TEAM", cancels: true, ago: 50 })).toBe(200);
      expect(await w.events()).toEqual([]);
      expect((await db.tenant.findUnique({ where: { id: w.tenantId } }))!.plan).toBe("PRO");
    });

    describe("seats nobody has paid yet", () => {
      async function team(quantity = 2, people = 5) {
        vi.stubEnv("TEAM_SEATS", "true");
        const w = await workspace();
        for (let i = 1; i < people; i++) {
          const id = randomUUID();
          await db.user.create({ data: { id, tenantId: w.tenantId, role: "MEMBER", email: `${id}@example.invalid`, emailVerifiedAt: new Date() } });
        }
        await says(w, "active", { plan: "TEAM", quantity, ago: 100 });
        const view = (b: Record<string, any>) => ({ state: b.state, capacity: b.capacity, canAssign: b.canAssign, renews: b.renews, works: b.members.filter((m: any) => m.seat === "active").length });
        return { ...w,
          seats: async () => view((await w.call("GET", "/billing/seats")).body),
          refresh: async (status: string, now: number) => {
            stripe.live = subscription(w, status, { plan: "TEAM", quantity: now, invoice: "in_change" });
            const { body } = await w.call("POST", "/billing/seats/refresh");
            expect(body.unread).toBe(0);
            return view(body);
          },
          change: (to: number, seen: number) => w.call("POST", "/billing/seats/quantity", { quantity: to, expectedQuantity: seen }),
        };
      }
      const two = { state: "team-active", capacity: 2, canAssign: false, renews: true, works: 2 };

      it("do not count, neither as reported nor when read again, and count with the payment", async () => {
        const w = await team();
        expect(await w.seats()).toEqual(two);
        await says(w, "past_due", { plan: "TEAM", quantity: 10, invoice: "in_change", ago: 50 });
        expect(await w.seats()).toEqual(two);
        expect(await w.refresh("past_due", 10)).toEqual(two);
        expect(await w.refresh("unpaid", 10)).toEqual(two);
        // Fewer than are paid count at once.
        expect(await w.refresh("past_due", 1)).toMatchObject({ capacity: 1, works: 1 });
        expect(await w.refresh("active", 10)).toEqual({ ...two, capacity: 10, canAssign: true, works: 5 });
      });

      it("a cancellation beside them is seen", async () => {
        const w = await team();
        await says(w, "past_due", { plan: "TEAM", quantity: 10, invoice: "in_change", cancels: true, ago: 50 });
        expect(await w.seats()).toEqual({ ...two, state: "team-ending", renews: false });
      });

      it("a first number is not taken from an unpaid one", async () => {
        const w = await team(2, 2);
        await db.activityLog.deleteMany({ where: { tenantId: w.tenantId, action: "team_seats.capacity" } });
        expect(await w.refresh("past_due", 10)).toMatchObject({ capacity: null, canAssign: false });
      });

      it("the manager changes the number that is paid, and adds none meanwhile", async () => {
        const w = await team(3, 2);
        await says(w, "past_due", { plan: "TEAM", quantity: 10, invoice: "in_change", ago: 50 });
        stripe.live = subscription(w, "past_due", { plan: "TEAM", quantity: 10 });
        expect(await w.change(4, 3)).toMatchObject({ status: 409, body: { code: "SEATS_NO_TERM" } });
        expect(await w.change(11, 10)).toMatchObject({ status: 409, body: { code: "SEATS_NO_TERM" } });
        expect(await w.change(1, 3)).toMatchObject({ status: 409, body: { code: "SEATS_IN_USE" } });
        expect(await w.change(2, 4)).toMatchObject({ status: 409, body: { code: "SEATS_STALE" } });
        expect(stripe.sent).toEqual([]);
        expect(await w.change(2, 3)).toMatchObject({ status: 202 });
        expect(stripe.sent).toEqual([2]);
      });

      it("switched off everything is as before", async () => {
        vi.stubEnv("NO_PAYMENT_GRACE", "false");
        const w = await team();
        await says(w, "past_due", { plan: "TEAM", quantity: 10, invoice: "in_change", ago: 50 });
        expect(await w.seats()).toMatchObject({ state: "team-grace", capacity: 10, canAssign: false });
        expect(await w.refresh("past_due", 12)).toMatchObject({ capacity: 12 });
        expect(await w.change(2, 2)).toMatchObject({ body: { code: "SEATS_STALE" } });
        expect(await w.change(5, 12)).toMatchObject({ status: 202 });
      });
    });

    it("without an answer about the invoice nothing is recorded and Stripe has to repeat the event", async () => {
      const w = await workspace();
      await says(w, "active", { ago: 100 });
      expect(await says(w, "past_due", { invoice: "in_lost", ago: 50 })).toBe(500);
      expect(await w.events()).toEqual(["renewal"]);
    });

    it("switched off the plan stays while Stripe tries again, and no invoice is asked for", async () => {
      vi.stubEnv("NO_PAYMENT_GRACE", "false");
      const w = await workspace();
      await says(w, "active", { ago: 100 });
      await says(w, "past_due", { invoice: "in_cycle", ago: 50 });
      expect(await fails(w, "subscription_cycle", 50)).toBe(200);
      expect(await w.says()).toMatchObject({ effectiveTier: "INDIVIDUAL", status: "in_grace_period" });
      expect(stripe.asked).toBe(0);
      vi.stubEnv("NO_PAYMENT_GRACE", "true");
      expect(await w.plan()).toBe("MANUAL_REVIEW");
    });

    it("switched on later: an unpaid change from before never cut what is paid", async () => {
      vi.stubEnv("NO_PAYMENT_GRACE", "false");
      vi.stubEnv("TEAM_SEATS", "true");
      const w = await workspace();
      await says(w, "active", { plan: "TEAM", quantity: 2, ago: 100 });
      const { expiresAt } = await w.says();
      expect(await fails(w, "subscription_update", 50)).toBe(200);
      await says(w, "past_due", { plan: "TEAM", quantity: 2, invoice: "in_change", ago: 50 });
      expect([await w.events(), stripe.asked]).toEqual([["renewal", "grace"], 0]);
      vi.stubEnv("NO_PAYMENT_GRACE", "true");
      const paid = async () => {
        expect(await w.says()).toMatchObject({ effectiveTier: "TEAM", status: "active", expiresAt });
        expect((await w.call("GET", "/billing/seats")).body).toMatchObject({ state: "team-active", capacity: 2 });
      };
      await paid();
      // Tried again, and reported again.
      await fails(w, "subscription_update", 40);
      await says(w, "past_due", { plan: "TEAM", quantity: 2, invoice: "in_change", ago: 40 });
      // An invoice of an earlier period says nothing about this one.
      await fails(w, "subscription_cycle", 30, PERIOD.current_period_end - 30 * 86_400);
      await paid();
      // The paid time passes: then it is over.
      await w.passes(1);
      expect(await w.plan()).toBe("MANUAL_REVIEW");
    });

    it.each(["before", "after"])("switched on later: a renewal that failed meanwhile gives nothing, its failure told %s the state", async (when) => {
      vi.stubEnv("NO_PAYMENT_GRACE", "false");
      const w = await workspace();
      await says(w, "active", { ago: 100 });
      if (when === "before") await fails(w, "subscription_cycle", 51);
      await says(w, "past_due", { invoice: "in_cycle", ago: 50 });
      if (when === "after") await fails(w, "subscription_cycle", 49);
      await fails(w, "subscription_cycle", 30); // recorded once for a period
      expect((await w.events()).filter(t => t === "period_unpaid")).toHaveLength(1);
      expect(await w.says()).toMatchObject({ effectiveTier: "INDIVIDUAL", status: "in_grace_period" });
      vi.stubEnv("NO_PAYMENT_GRACE", "true");
      expect(await w.plan()).toBe("MANUAL_REVIEW");
      await says(w, "active", { ago: 20 });
      expect(await w.plan()).toBe("INDIVIDUAL");
      // Paid: an unpaid change afterwards cuts nothing.
      vi.stubEnv("NO_PAYMENT_GRACE", "false");
      await says(w, "past_due", { invoice: "in_change", ago: 10 });
      vi.stubEnv("NO_PAYMENT_GRACE", "true");
      expect(await w.plan()).toBe("INDIVIDUAL");
    });

    it("switched on later: a renewal without that report runs to the end on record, and the next attempt tells", async () => {
      vi.stubEnv("NO_PAYMENT_GRACE", "false");
      const w = await workspace();
      await says(w, "active", { ago: 100 });
      await says(w, "past_due", { invoice: "in_cycle", ago: 50 });
      vi.stubEnv("NO_PAYMENT_GRACE", "true");
      expect(await w.plan()).toBe("INDIVIDUAL");
      await fails(w, "subscription_cycle", 10);
      expect(await w.plan()).toBe("MANUAL_REVIEW");
    });

    it.each(["false", "true"])("a failed payment alone neither ends a plan from before the ledger nor fails the event (%s)", async (value) => {
      vi.stubEnv("NO_PAYMENT_GRACE", value);
      const w = await workspace();
      await db.tenant.update({ where: { id: w.tenantId }, data: { plan: "PRO" } });
      expect(await fails(w, "subscription_cycle", 50)).toBe(200);
      expect(await send("invoice.payment_failed", { id: "in_2", customer: `cus_${w.tenantId}`, amount_due: 1, attempt_count: 1 })).toBe(200);
      expect(await w.events()).toEqual([]);
      expect((await db.tenant.findUnique({ where: { id: w.tenantId } }))!.plan).toBe("PRO");
    });

    it("the seats of a team rest and are all there again after the payment", async () => {
      vi.stubEnv("TEAM_SEATS", "true");
      const w = await workspace();
      const seats = async () => (await w.call("GET", "/billing/seats")).body;
      await says(w, "active", { plan: "TEAM", quantity: 2, ago: 100 });
      const before = await seats();
      expect(before).toMatchObject({ state: "team-active" });
      await says(w, "past_due", { plan: "TEAM", quantity: 2, invoice: "in_cycle", ago: 50 });
      stripe.running = true;
      expect(await seats()).toMatchObject({ state: "not-team" });
      expect(await w.call("POST", "/billing/seats/quantity", { quantity: 3, expectedQuantity: 2 })).toMatchObject({ status: 409, body: { code: "SEATS_NO_TERM" } });
      await says(w, "active", { plan: "TEAM", quantity: 2, ago: 5 });
      expect(await seats()).toEqual(before);
    });
  });

  it("a team in the store: no seat works while it is unpaid, all are back with the payment", async () => {
    vi.stubEnv("TEAM_SEATS", "true");
    const w = await workspace();
    const seats = async () => (await w.call("GET", "/billing/seats")).body;
    const id = purchase({ state: "active", ends: soon(), productId: TEAM });
    expect(await w.handIn("apple", id, TEAM)).toMatchObject({ body: { outcome: "granted", effectiveTier: "TEAM" } });
    const before = await seats();
    await w.passes(1);
    store.set(id, { state: "grace", ends: Date.now() - DAY, productId: TEAM });
    await report("apple", id);
    expect(await seats()).toMatchObject({ state: "not-team" });
    store.set(id, { state: "active", ends: soon(), productId: TEAM });
    await report("apple", id);
    expect((await seats()).state).toBe(before.state);
  });
});
