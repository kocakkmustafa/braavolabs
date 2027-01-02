/**
 * What a phone is told before it sells a plan, and what is kept of a Google purchase while GOOGLE_PURCHASE_LINEAGE is
 * off. Real routes and PostgreSQL (owner and aicos_app); Google and Apple are fakes behind `fetch` (Apple's certificate
 * chain is tested in jws*.test.ts), no provider is called.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const DAY = 86_400_000;
const PRODUCT = "com.braavolabs.individual.monthly";
const BUNDLE = "com.example.plan";
type Answer = { state: "found"; subscription: Record<string, unknown> } | { state: "none"; customerGone?: true } | { state: "unknown" | "unread" };
const stripe = vi.hoisted(() => ({ answer: { state: "none" } as Answer, refused: false, checkouts: 0, asked: [] as object[] }));
vi.mock("@ai-company-os/integrations", async (original) => ({
  ...await original<typeof import("@ai-company-os/integrations")>(), 
  askSubscription: async (_config: unknown, ids: object) => { stripe.asked.push(ids); if (stripe.refused) throw new Error("not allowed"); return stripe.answer; },
  createCustomer: async () => `cus_${randomUUID()}`,
  createCustomerPortalSession: async (_config: unknown, customer: string) => `https://portal.example.invalid/${customer}`,
  createCheckoutSession: async () => { stripe.checkouts += 1; return "https://checkout.example.invalid"; },
}));
vi.mock("../../modules/billing/iap/jws", async (original) => ({
  ...await original<typeof import("../../modules/billing/iap/jws")>(),
  verifyAppleJws: async (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString()),
}));
vi.mock("google-auth-library", () => ({
  JWT: class { transporter = { interceptors: { request: { add: () => undefined } } }; async getAccessToken() { return { token: randomUUID() }; } },
  OAuth2Client: class {},
}));

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("before a plan is sold (Postgres)", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  /** Google: purchase -> the purchase it replaced. A forgotten one answers 410. */
  const google = { linked: new Map<string, string | null>(), forgotten: new Set<string>() };
  /** Apple: purchase -> what it says about it. Without an entry it does not answer. */
  const apple = new Map<string, { status: number; autoRenew: boolean; environment?: string; bundleId?: string; productId?: string; token?: string }>();
  const signed = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${"A".repeat(86)}`;
  function appleServer(url: string): Response {
    const id = decodeURIComponent(url.split("/subscriptions/")[1] ?? "");
    const said = apple.get(id);
    if (!said) return new Response("{}", { status: 500 });
    const { status, autoRenew, environment = "Production", bundleId = BUNDLE, productId = PRODUCT, token } = said;
    if ((environment === "Sandbox") !== url.includes("sandbox")) return new Response("{}", { status: 404 });
    return Response.json({ data: [{ subscriptionGroupIdentifier: "g", lastTransactions: [{ originalTransactionId: id, status,
      signedTransactionInfo: signed({ originalTransactionId: id, bundleId, productId, environment, originalPurchaseDate: Date.now() - 90 * DAY, expiresDate: Date.now() - 3 * DAY, ...(token ? { appAccountToken: token } : {}) }),
      signedRenewalInfo: signed({ originalTransactionId: id, autoRenewStatus: autoRenew ? 1 : 0 }) }] }] });
  }
  let server: Server;
  let base = "";
  let env: typeof import("../../config/env").env;
  let streamOf: typeof import("../../modules/billing/entitlement-mapping").iapLedgerStreamId;
  let tokenOf: typeof import("../../modules/billing/iap/purchase-account").purchaseAccountToken;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("JWT_SECRET", randomUUID());
    vi.stubEnv("STRIPE_SECRET_KEY", randomUUID());
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", randomUUID());
    vi.stubEnv("GOOGLE_PLAY_PACKAGE_NAME", "com.example.plan");
    vi.stubEnv("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON", Buffer.from(JSON.stringify({ client_email: "x@example.invalid", private_key: randomUUID() })).toString("base64"));
    vi.stubEnv("APPLE_ISSUER_ID", randomUUID());
    vi.stubEnv("APPLE_KEY_ID", "K1");
    vi.stubEnv("APPLE_BUNDLE_ID", BUNDLE);
    vi.stubEnv("APPLE_PRIVATE_KEY", generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    vi.stubEnv("STRIPE_CREATOR_PRICE_ID", `price_${randomUUID()}`);
    vi.stubEnv("STRIPE_PRO_PRICE_ID", `price_${randomUUID()}`);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith("https://api.storekit")) return appleServer(String(url));
      if (!String(url).includes("androidpublisher")) return real(url, init);
      const token = decodeURIComponent(String(url).split("/tokens/")[1] ?? "").replace(/:acknowledge$/, "");
      if (init?.method === "POST") return new Response("{}");
      if (google.forgotten.has(token) || !google.linked.has(token)) return new Response("{}", { status: 410 });
      const before = google.linked.get(token);
      return Response.json({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", startTime: new Date(Date.now() - DAY).toISOString(), acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        lineItems: [{ productId: PRODUCT, expiryTime: new Date(Date.now() + 20 * DAY).toISOString(), autoRenewingPlan: { autoRenewEnabled: true } }],
        ...(before ? { linkedPurchaseToken: before } : {}),
      });
    });
    ({ env } = await import("../../config/env"));
    ({ iapLedgerStreamId: streamOf } = await import("../../modules/billing/entitlement-mapping"));
    ({ purchaseAccountToken: tokenOf } = await import("../../modules/billing/iap/purchase-account"));
    const { billingRouter } = await import("../../modules/billing/router");
    const { iapRouter } = await import("../../modules/billing/iap/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/billing/iap", iapRouter);
    app.use("/billing", billingRouter);
    app.use(errorHandler);
    await new Promise<void>((done) => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  beforeEach(() => { Object.assign(stripe, { answer: { state: "none" }, refused: false, checkouts: 0, asked: [] }); apple.clear(); vi.stubEnv("TEAM_SEATS", ""); vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", ""); vi.stubEnv("NO_PAYMENT_GRACE", ""); env.GOOGLE_PURCHASE_LINEAGE_ENABLED = false; });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
    (await import("../../lib/redis")).redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function workspace(tenant: { plan?: "FREE" | "MANUAL_REVIEW"; legacyPlan?: "BUSINESS"; stripeSubscriptionId?: string; stripeCustomerId?: string } = {}) {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "plan", slug: tenantId, plan: "FREE", ...tenant } });
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    const session = jwt.sign({ userId, tenantId, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    const call = async (method: string, path: string, body?: object) => {
      const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${session}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    /** A store purchase whose paid time ended `endedDaysAgo` days ago (negative = still runs). */
    const bought = (status: string, endedDaysAgo: number, more: { provider?: string; autoRenew?: boolean } = {}) => db.mobileSubscription.create({ data: {
      tenantId, provider: "apple", productId: PRODUCT, planTier: "CREATOR", storeEnvironment: "production", status, autoRenew: true,
      originalTransactionId: more.provider === "google" ? `google:${randomBytes(32).toString("hex")}` : randomUUID(),
      startedAt: new Date(Date.now() - 90 * DAY), expiresAt: new Date(Date.now() - endedDaysAgo * DAY), ...more,
    } });
    const review = (subscriptionId: string, reviewKind?: string) => db.activityLog.create({ data: {
      tenantId, actor: "system", action: "billing.iap.manual_review.pending", resource: "iap_manual_review", resourceId: randomUUID(),
      details: { subscriptionId, ...(reviewKind ? { reviewKind } : {}) },
    } });
    const said = async () => {
      const { status, body } = await call("GET", "/billing/iap/entitlement");
      expect(status).toBe(200);
      const { effectiveTier, unrecordedPlan, paymentRetry, storePlanPaused, hasManualReview, manualReviewEnded } = body;
      return Object.fromEntries(Object.entries({ effectiveTier, unrecordedPlan, paymentRetry, storePlanPaused, hasManualReview, manualReviewEnded }).filter(([, v]) => v !== undefined));
    };
    return { tenantId, userId, call, bought, review, said };
  }
  beforeEach(() => { vi.stubEnv("WEB_CHECKOUT", "true"); }); // these tests are about the sale itself
  const nothing = { effectiveTier: null, hasManualReview: false };

  it("a workspace without a plan hears nothing new", async () => {
    expect(await (await workspace()).said()).toEqual(nothing);
    expect(await (await workspace({ plan: "MANUAL_REVIEW" })).said()).toEqual(nothing);
  });

  it.each([
    ["a failed payment the App Store still collects", "expired", 3, {}, { paymentRetry: "apple" }],
    ["the same at Google", "expired", 3, { provider: "google" }, { paymentRetry: "google" }],
    ["a renewal the store has not told us about yet", "active", 1, {}, { paymentRetry: "apple" }],
    ["one nobody told us about for too long", "active", 61, {}, {}],
    ["a cancelled plan we still have as active", "active", 1, { autoRenew: false }, {}],
    ["a cancelled plan that ended", "expired", 3, { autoRenew: false }, {}],
    ["a failed payment the store gave up", "expired", 61, {}, {}],
    ["a refunded plan", "revoked", 3, {}, {}],
    ["a pause at Google", "paused", 10, { provider: "google" }, { storePlanPaused: "google" }],
    ["a pause that must be over", "paused", 101, { provider: "google" }, {}],
    ["a running purchase the ledger does not know", "active", -5, {}, { unrecordedPlan: true }],
  ])("%s", async (_what, status, ended, more, extra) => {
    const w = await workspace();
    await w.bought(status, ended, more);
    expect(await w.said()).toEqual({ ...nothing, ...extra });
    // Another workspace hears nothing of it.
    expect(await (await workspace()).said()).toEqual(nothing);
  });

  it.each([
    ["the App Store", 1, {}, { paymentRetry: "apple" }],
    // Google moves the end forward while it tries again.
    ["Google", -5, { provider: "google" }, { paymentRetry: "google" }],
    ["a store that will not charge again", 1, { autoRenew: false }, {}],
  ])("in the grace of %s, with and without NO_PAYMENT_GRACE", async (_what, ended, more, extra) => {
    const w = await workspace();
    const row = await w.bought("in_grace_period", ended, more);
    const buy = async () => (await w.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" })).status;
    expect(await w.said()).toEqual({ ...nothing, unrecordedPlan: true });
    expect(await buy()).toBe(409);
    vi.stubEnv("NO_PAYMENT_GRACE", "true");
    expect(await w.said()).toEqual({ ...nothing, ...extra });
    expect(await buy()).toBe("paymentRetry" in extra ? 409 : 200);
    const { storeHoldEndsAt } = (await w.call("GET", "/billing/iap/entitlement")).body;
    expect(storeHoldEndsAt).toBe("paymentRetry" in extra ? new Date(row.expiresAt.getTime() + 60 * DAY).toISOString() : undefined);
    if (!("paymentRetry" in extra) || row.provider !== "apple") return;
    // Apple's own answer that it is over frees the way.
    apple.set(row.originalTransactionId, { status: 2, autoRenew: false });
    expect(await w.said()).toEqual(nothing);
  });

  it.each([
    ["the App Store reported an end that still renews", "expired", 3, {}, false, "apple", "apple"],
    ["the same at Google", "expired", 3, { provider: "google" }, false, "google", "google"],
    ["an App Store purchase just past its end, no notice yet", "active", 1, {}, false, "apple", undefined],
    ["a Google purchase just past its end, no notice yet", "active", 1, { provider: "google" }, false, "google", undefined],
    ["the grace of a store, with NO_PAYMENT_GRACE", "in_grace_period", 1, {}, true, "apple", "apple"],
    ["a cancelled plan that ended", "expired", 3, { autoRenew: false }, false, undefined, undefined],
  ])("a payment is reported as failed only when the store said so: %s", async (_what, status, ended, more, noGrace, retry, failed) => {
    if (noGrace) vi.stubEnv("NO_PAYMENT_GRACE", "true");
    const w = await workspace();
    await w.bought(status, ended, more);
    const { body } = await w.call("GET", "/billing/iap/entitlement");
    expect({ paymentRetry: body.paymentRetry, paymentFailed: body.paymentFailed }).toEqual({ paymentRetry: retry, paymentFailed: failed });
  });

  it("a reported failure is named although another purchase only waits for its notice", async () => {
    const w = await workspace();
    await w.bought("active", 1);
    await w.bought("expired", 3, { provider: "google" });
    expect((await w.call("GET", "/billing/iap/entitlement")).body.paymentFailed).toBe("google");
  });

  it("an old plan stands in the way until the purchases it came from are over", async () => {
    const old = { plan: "MANUAL_REVIEW", legacyPlan: "BUSINESS" } as const;
    expect(await (await workspace(old)).said()).toEqual({ ...nothing, unrecordedPlan: true });
    const w = await workspace(old);
    const first = await w.bought("expired", 3, { autoRenew: false });
    await w.review(first.id);
    expect(await w.said()).toEqual({ ...nothing, hasManualReview: true, manualReviewEnded: true });
    await w.bought("active", -5);
    expect(await w.said()).toEqual({ ...nothing, hasManualReview: true, manualReviewEnded: true, unrecordedPlan: true });
  });

  it("sells nothing on the web while WEB_CHECKOUT is off, and a web subscriber still reaches the customer portal", async () => {
    const off = { status: 409, body: { code: "WEB_CHECKOUT_OFF", error: "Plans are not sold on the web. Subscriptions are available in the Braavolabs iOS app." } };
    const w = await workspace();
    for (const value of ["", "false"]) {
      vi.stubEnv("WEB_CHECKOUT", value);
      for (const plan of ["INDIVIDUAL", "TEAM"]) expect(await w.call("POST", "/billing/checkout", { plan })).toMatchObject(off);
    }
    expect([stripe.checkouts, stripe.asked]).toEqual([0, []]);
    expect(await db.tenant.findUnique({ where: { id: w.tenantId }, select: { stripeCustomerId: true } })).toEqual({ stripeCustomerId: null });
    expect(await db.activityLog.count({ where: { tenantId: w.tenantId } })).toBe(0);

    const customer = `cus_${randomUUID()}`;
    const payer = await workspace({ stripeCustomerId: customer });
    expect(await payer.call("POST", "/billing/portal")).toMatchObject({ status: 200, body: { url: `https://portal.example.invalid/${customer}` } });

    vi.stubEnv("WEB_CHECKOUT", "true");
    expect((await w.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" })).status).toBe(200);
    expect(stripe.checkouts).toBe(1);
  });

  it("a web subscription on record may be what the old plan is, until Stripe proves that it is over", async () => {
    const ended = { state: "found", subscription: { id: "sub_x", status: "canceled" } } as const;
    const running = { state: "found", subscription: { id: "sub_x", status: "active" } } as const;
    for (const store of [true, false]) {
      const ids = { stripeSubscriptionId: `sub_${randomUUID()}`, stripeCustomerId: `cus_${randomUUID()}` };
      const w = await workspace({ plan: "MANUAL_REVIEW", legacyPlan: "BUSINESS", ...ids });
      if (store) await w.bought("expired", 3, { autoRenew: false });
      const buy = async () => { const { status, body } = await w.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" }); return [status, body.code]; };
      for (const answer of [running, { state: "unread" }, { state: "unknown" }] as const) {
        stripe.answer = answer;
        expect(await w.said()).toEqual({ ...nothing, unrecordedPlan: true });
        expect(await buy()).toEqual([409, "PLAN_NOT_CHECKED"]);
      }
      // Our own outbound rules did not let us ask: that proves nothing either.
      stripe.refused = true;
      expect(await w.said()).toEqual({ ...nothing, unrecordedPlan: true });
      stripe.refused = false;
      expect(stripe.checkouts).toBe(store ? 0 : 2);
      expect(stripe.asked.at(-1)).toEqual({ subscriptionId: ids.stripeSubscriptionId, customerId: ids.stripeCustomerId });
      for (const answer of [ended, { state: "none" }] as const) {
        stripe.answer = answer;
        expect(await w.said()).toEqual(nothing);
        expect(await buy()).toEqual([200, undefined]);
      }
      // Only read: the id goes with the next purchase or with Stripe's own notice.
      expect(await db.tenant.findUnique({ where: { id: w.tenantId } })).toMatchObject(ids);
      // What runs in a store pays, whatever the web subscription is.
      await w.bought("active", -5);
      expect(await w.said()).toEqual({ ...nothing, unrecordedPlan: true });
      expect(await buy()).toEqual([409, "PLAN_ALREADY_PAID"]);
    }
  });

  it("a review of a running purchase, or of a chain that waits for proof, is not over", async () => {
    for (const [ended, kind] of [[-5, undefined], [3, "google_lineage"]] as const) {
      const w = await workspace();
      await w.review((await w.bought("expired", 3, { autoRenew: false })).id);
      await w.review((await w.bought(ended < 0 ? "active" : "expired", ended, { autoRenew: false })).id, kind);
      expect(await w.said()).toMatchObject({ hasManualReview: true });
      expect(await w.said()).not.toHaveProperty("manualReviewEnded");
    }
  });

  it("a review of a purchase that may just have renewed is not over", async () => {
    const w = await workspace();
    await w.review((await w.bought("active", 1)).id);
    expect(await w.said()).toEqual({ ...nothing, hasManualReview: true, paymentRetry: "apple" });
  });

  it("a plan only support can place counts while it runs", async () => {
    for (const [days, waits] of [[5, true], [-5, false]] as const) {
      const w = await workspace();
      await db.entitlementEvent.create({ data: { tenantId: w.tenantId, source: "apple", streamId: streamOf("apple", randomUUID()), sourceEventId: randomUUID(),
        type: "purchase", planTier: "BUSINESS", sourceTimestamp: new Date(Date.now() - 40 * DAY), expiresAt: new Date(Date.now() + days * DAY), autoRenew: false } });
      expect(await w.said()).toMatchObject({ effectiveTier: null, hasManualReview: waits });
      expect((await w.call("POST", "/billing/checkout", { plan: "TEAM" })).status).toBe(waits ? 409 : 200);
    }
  });

  it("says when Stripe did not answer about a subscription on record", async () => {
    const w = await workspace({ stripeSubscriptionId: `sub_${randomUUID()}` });
    stripe.answer = { state: "unread" };
    expect((await w.call("GET", "/billing/subscription")).body).toMatchObject({ subscription: null, subscriptionUnread: true });
    expect((await w.call("GET", "/billing/subscription")).body).not.toHaveProperty("subscriptionUnknown");
    stripe.answer = { state: "found", subscription: { id: "sub_x", status: "canceled", current_period_end: 1, cancel_at_period_end: false } };
    expect((await w.call("GET", "/billing/subscription")).body).not.toHaveProperty("subscriptionUnread");
    stripe.answer = { state: "unread" };
    expect((await (await workspace()).call("GET", "/billing/subscription")).body).not.toHaveProperty("subscriptionUnread");
    // Paid on the web a moment ago, the notice is late: the customer is asked about, so the phone sells nothing beside it.
    const late = await workspace({ stripeCustomerId: `cus_${randomUUID()}` });
    expect((await late.call("GET", "/billing/subscription")).body).toMatchObject({ subscription: null, subscriptionUnread: true });
    stripe.answer = { state: "found", subscription: { id: "sub_y", status: "active", current_period_end: 1, cancel_at_period_end: false } };
    expect((await late.call("GET", "/billing/subscription")).body).toMatchObject({ subscription: { status: "active" } });
  });

  it("a subscription Stripe no longer has is none; one it cannot place needs a person", async () => {
    const w = await workspace({ stripeSubscriptionId: `sub_${randomUUID()}`, stripeCustomerId: `cus_${randomUUID()}` });
    const read = async () => (await w.call("GET", "/billing/subscription")).body;
    expect(await read()).toMatchObject({ subscription: null });
    expect(await read()).not.toHaveProperty("subscriptionUnread");
    stripe.answer = { state: "unknown" };
    // An older phone reads the first word, a newer one the second.
    expect(await read()).toMatchObject({ subscription: null, subscriptionUnread: true, subscriptionUnknown: true });
  });

  it.each([
    ["the purchase was cancelled", { status: 2, autoRenew: false }, true],
    ["it was cancelled while the payment failed", { status: 3, autoRenew: false }, true],
    ["it was refunded", { status: 5, autoRenew: true }, true],
    ["it still collects the payment", { status: 3, autoRenew: true }, false],
    ["it renewed", { status: 1, autoRenew: true }, false],
    ["it runs until its end", { status: 1, autoRenew: false }, false],
    ["it is in grace", { status: 4, autoRenew: false }, false],
    ["nothing (no answer)", null, false],
    ["something about another app", { status: 2, autoRenew: false, bundleId: "com.example.other" }, false],
    ["something about another product", { status: 2, autoRenew: false, productId: "com.example.other" }, false],
    ["something about a test purchase", { status: 2, autoRenew: false, environment: "Sandbox" }, false],
  ])("a cancel we were never told of: Apple says %s", async (_what, answer, free) => {
    for (const status of ["active", "expired"]) {
      const w = await workspace();
      const row = await w.bought(status, 3);
      await w.review(row.id);
      if (answer) apple.set(row.originalTransactionId, answer);
      expect(await w.said()).toEqual({ ...nothing, hasManualReview: true, ...(free ? { manualReviewEnded: true } : { paymentRetry: "apple" }) });
      const { body } = await w.call("GET", "/billing/iap/entitlement");
      // Until the store has to have given up, at the latest.
      if (free) expect(body).not.toHaveProperty("storeHoldEndsAt");
      else expect(body.storeHoldEndsAt).toBe(new Date(row.expiresAt.getTime() + 60 * DAY).toISOString());
      expect(await w.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" })).toMatchObject(free ? { status: 200 } : { status: 409, body: { code: "PLAN_ALREADY_PAID" } });
      // Only read: what the store says is written by its own notices and the sweeper.
      expect(await db.mobileSubscription.findUnique({ where: { id: row.id } })).toMatchObject({ status, autoRenew: true });
    }
  });

  describe("the App Store chain goes on, with the account of the purchase compared", () => {
    const TEAM = "com.braavolabs.team.monthly";
    it.each([
      ["for somebody else", { status: 1, autoRenew: true }, "other", true],
      ["for somebody else, with another product", { status: 1, autoRenew: true, productId: TEAM }, "other", true],
      ["for somebody else, whose payment is tried again", { status: 3, autoRenew: true }, "other", true],
      ["for somebody else, in grace", { status: 4, autoRenew: true }, "other", true],
      ["for this buyer", { status: 1, autoRenew: true }, "own", false],
      ["for this buyer, with another product", { status: 1, autoRenew: true, productId: TEAM }, "own", false],
      ["for this buyer, who ended another product", { status: 2, autoRenew: false, productId: TEAM }, "own", false],
      ["for a purchase that names nobody", { status: 1, autoRenew: true }, "none", false],
      ["for somebody else in another app", { status: 1, autoRenew: true, bundleId: "com.example.other" }, "other", false],
      ["for somebody else in the test store", { status: 1, autoRenew: true, environment: "Sandbox" }, "other", false],
    ] as const)("%s", async (_what, answer, whose, free) => {
      for (const check of ["true", ""]) {
        vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", check);
        for (const status of ["active", "expired"]) {
          const [w, other] = [await workspace(), await workspace()];
          const row = await w.bought(status, 3);
          const buyer = whose === "own" ? w : other;
          apple.set(row.originalTransactionId, { ...answer, ...(whose === "none" ? {} : { token: tokenOf(buyer.tenantId, buyer.userId) }) });
          const sold = free && check === "true";
          expect(await w.said()).toEqual({ ...nothing, ...(sold ? {} : { paymentRetry: "apple" }) });
          expect(await w.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" })).toMatchObject(sold ? { status: 200 } : { status: 409, body: { code: "PLAN_ALREADY_PAID" } });
          expect(await db.mobileSubscription.findUnique({ where: { id: row.id } })).toMatchObject({ status, autoRenew: true, expiresAt: row.expiresAt });
        }
      }
    });
  });

  it("the web sells no second plan beside one that pays, or may pay, somewhere else, seats on or off", async () => {
    const refused = { status: 409, body: { code: "PLAN_ALREADY_PAID" } };
    for (const seats of ["", "true"]) {
      vi.stubEnv("TEAM_SEATS", seats);
      stripe.checkouts = 0;
      const running = await workspace();
      const row = await running.bought("active", -5);
      for (const plan of ["INDIVIDUAL", "TEAM"]) expect(await running.call("POST", "/billing/checkout", { plan })).toMatchObject(refused);
      await db.entitlementEvent.create({ data: { tenantId: running.tenantId, source: "apple", streamId: streamOf("apple", row.originalTransactionId), sourceEventId: randomUUID(),
        type: "purchase", planTier: "INDIVIDUAL", sourceTimestamp: new Date(Date.now() - DAY), expiresAt: row.expiresAt, autoRenew: true } });
      expect(await running.call("POST", "/billing/checkout", { plan: "TEAM" })).toMatchObject(refused);
      for (const [status, ended] of [["expired", 3], ["paused", 10]] as const) {
        const w = await workspace();
        await w.bought(status, ended, { provider: "google" });
        expect(await w.call("POST", "/billing/checkout", { plan: "TEAM" })).toMatchObject(refused);
      }
      // Nobody knows where to end these: the answer sends to support instead.
      const unplaced = { status: 409, body: { code: "PLAN_NOT_CHECKED" } };
      const old = await workspace({ plan: "MANUAL_REVIEW", legacyPlan: "BUSINESS" });
      expect(await old.call("POST", "/billing/checkout", { plan: "TEAM" })).toMatchObject(unplaced);
      const review = await workspace();
      await review.review(randomUUID());
      expect(await review.call("POST", "/billing/checkout", { plan: "TEAM" })).toMatchObject(unplaced);
      expect([stripe.asked, stripe.checkouts]).toEqual([[], 0]);

      // Stripe is asked last, by the customer too: a subscription whose notice never came is found.
      const ids = { stripeSubscriptionId: `sub_${randomUUID()}`, stripeCustomerId: `cus_${randomUUID()}` };
      const web = await workspace(ids);
      const buy = () => web.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" });
      const found = (status: string): Answer => ({ state: "found", subscription: { id: "sub_x", status } });
      for (const status of ["active", "past_due", "unpaid", "paused"]) { stripe.answer = found(status); expect(await buy()).toMatchObject(refused); }
      expect(stripe.asked[0]).toEqual({ subscriptionId: ids.stripeSubscriptionId, customerId: ids.stripeCustomerId });
      // Asking again helps only where Stripe did not answer; an id it does not know needs a person.
      for (const [state, status] of [["unread", 503], ["unknown", 409]] as const) {
        stripe.answer = { state };
        expect(await buy()).toMatchObject({ status, body: { code: "PLAN_NOT_CHECKED" } });
      }
      expect(stripe.checkouts).toBe(0);
      for (const answer of [found("canceled"), { state: "none" } as const]) { stripe.answer = answer; expect((await buy()).status).toBe(200); }
      expect(await (await workspace()).call("POST", "/billing/checkout", { plan: "TEAM" })).toMatchObject({ status: 200 });
      expect(stripe.checkouts).toBe(3);
      // A customer of Stripe's test mode cannot pay: a new one is made.
      const testMode = await workspace({ stripeCustomerId: `cus_${randomUUID()}` });
      const before = (await db.tenant.findUniqueOrThrow({ where: { id: testMode.tenantId } })).stripeCustomerId;
      stripe.answer = { state: "none", customerGone: true };
      expect((await testMode.call("POST", "/billing/checkout", { plan: "INDIVIDUAL" })).status).toBe(200);
      expect((await db.tenant.findUniqueOrThrow({ where: { id: testMode.tenantId } })).stripeCustomerId).not.toBe(before);
      stripe.answer = { state: "none" };
      stripe.asked = [];
    }
  });

  it("a Google chain recorded while the lineage switch was off keeps its plan when it is on", async () => {
    const w = await workspace();
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    google.linked.set(first, null).set(second, first).set(third, second);
    const verify = (receipt: string) => w.call("POST", "/billing/iap/verify", { provider: "google", receipt, productId: PRODUCT });
    expect((await verify(first)).body).toMatchObject({ outcome: "granted" });
    expect((await verify(second)).body).toMatchObject({ outcome: "granted" });
    env.GOOGLE_PURCHASE_LINEAGE_ENABLED = true;
    // Google forgets a replaced purchase 60 days after its end.
    google.forgotten.add(first);
    expect((await verify(second)).body).toMatchObject({ outcome: "granted", effectiveTier: "INDIVIDUAL" });
    google.forgotten.add(second);
    expect((await verify(third)).body).toMatchObject({ outcome: "granted", effectiveTier: "INDIVIDUAL" });
  });

  it("a chain without a record of its order still waits for a person, and the phone can read the answer", async () => {
    const w = await workspace();
    const [first, second] = [randomUUID(), randomUUID()];
    google.linked.set(first, null).set(second, first);
    const verify = () => w.call("POST", "/billing/iap/verify", { provider: "google", receipt: second, productId: PRODUCT });
    await verify();
    await db.googlePurchaseAlias.updateMany({ where: { tenantId: w.tenantId }, data: { lineageState: "unknown", lineagePredecessorDigest: null, lineageVerifiedAt: null, lineageEvidenceSource: null } });
    env.GOOGLE_PURCHASE_LINEAGE_ENABLED = true;
    google.forgotten.add(first);
    const { status, body } = await verify();
    expect([status, body.outcome, typeof body.expiresAt]).toEqual([200, "manual_review", "string"]);
  });
});
