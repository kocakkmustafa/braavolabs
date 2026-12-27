/**
 * What a phone is told before it sells a plan, and what is kept of a Google purchase while GOOGLE_PURCHASE_LINEAGE is
 * off. Real routes and PostgreSQL (owner and aicos_app); Google is a fake behind `fetch`, no provider is called.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const DAY = 86_400_000;
const PRODUCT = "com.braavolabs.individual.monthly";
const stripe = vi.hoisted(() => ({ subscription: null as null | Record<string, unknown> }));
vi.mock("@ai-company-os/integrations", async (original) => ({
  ...await original<typeof import("@ai-company-os/integrations")>(), getSubscription: async () => stripe.subscription,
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
  let server: Server;
  let base = "";
  let env: typeof import("../../config/env").env;
  let streamOf: typeof import("../../modules/billing/entitlement-mapping").iapLedgerStreamId;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("JWT_SECRET", randomUUID());
    vi.stubEnv("STRIPE_SECRET_KEY", randomUUID());
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", randomUUID());
    vi.stubEnv("GOOGLE_PLAY_PACKAGE_NAME", "com.example.plan");
    vi.stubEnv("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON", Buffer.from(JSON.stringify({ client_email: "x@example.invalid", private_key: randomUUID() })).toString("base64"));
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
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
  beforeEach(() => { stripe.subscription = null; env.GOOGLE_PURCHASE_LINEAGE_ENABLED = false; });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
    (await import("../../lib/redis")).redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function workspace(tenant: { plan?: "FREE" | "MANUAL_REVIEW"; legacyPlan?: "BUSINESS"; stripeSubscriptionId?: string } = {}) {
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
    return { tenantId, call, bought, review, said };
  }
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

  it("an old plan stands in the way until the purchases it came from are over", async () => {
    const old = { plan: "MANUAL_REVIEW", legacyPlan: "BUSINESS" } as const;
    expect(await (await workspace(old)).said()).toEqual({ ...nothing, unrecordedPlan: true });
    const w = await workspace(old);
    const first = await w.bought("expired", 3, { autoRenew: false });
    await w.review(first.id);
    expect(await w.said()).toEqual({ ...nothing, hasManualReview: true, manualReviewEnded: true });
    await w.bought("active", -5);
    expect(await w.said()).toEqual({ ...nothing, hasManualReview: true, manualReviewEnded: true, unrecordedPlan: true });
    // A web subscription on record may be what the old plan is.
    const web = await workspace({ ...old, stripeSubscriptionId: `sub_${randomUUID()}` });
    await web.bought("expired", 3, { autoRenew: false });
    expect(await web.said()).toEqual({ ...nothing, unrecordedPlan: true });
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
    }
  });

  it("says when Stripe did not answer about a subscription on record", async () => {
    const w = await workspace({ stripeSubscriptionId: `sub_${randomUUID()}` });
    expect((await w.call("GET", "/billing/subscription")).body).toMatchObject({ subscription: null, subscriptionUnread: true });
    stripe.subscription = { id: "sub_x", status: "canceled", current_period_end: 1, cancel_at_period_end: false };
    expect((await w.call("GET", "/billing/subscription")).body).not.toHaveProperty("subscriptionUnread");
    expect((await (await workspace()).call("GET", "/billing/subscription")).body).not.toHaveProperty("subscriptionUnread");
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
