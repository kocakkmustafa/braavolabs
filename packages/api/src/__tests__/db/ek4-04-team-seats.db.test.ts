/**
 * EK4-04: Team seats from the purchase to the refused run, with TEAM_SEATS on. Real routes, real login, real
 * PostgreSQL and Redis; only the two stores are stood in: Stripe's signed event is signed here with a random secret,
 * Apple's server is a small fake behind `fetch`, and Apple's certificate chain (tested in jws*.test.ts) is not built.
 * Run it as the schema owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
const DAY = 86_400_000;

const stripe = vi.hoisted(() => ({
  subscription: null as null | Record<string, any>,
  /** What Stripe says about the subscription on record, when that is not simply `subscription`. */
  said: null as null | { state: "unread" | "unknown" },
  updates: [] as { itemId: string; quantity: number; more: boolean }[],
  checkout: [] as number[],
  read: null as null | (() => Promise<void>),
  invoices: {} as Record<string, { reason: string; subscriptionId?: string; lines: { priceId: string; quantity: number; amount: number; proration: boolean; periodEnd: number }[] }>,
}));
vi.mock("@ai-company-os/integrations", async (original) => ({
  ...await original<typeof import("@ai-company-os/integrations")>(),
  getSubscription: async () => { await stripe.read?.(); return stripe.subscription; },
  updateSubscriptionSeats: async (_c: unknown, _s: string, itemId: string, quantity: number, more: boolean) => {
    stripe.updates.push({ itemId, quantity, more });
    await new Promise(go => setTimeout(go, 100));
  },
  getInvoiceChange: async (_c: unknown, id: string) => ({ subscriptionId: stripe.subscription!.id, ...stripe.invoices[id] }),
  askSubscription: async () => stripe.said ?? (stripe.subscription ? { state: "found", subscription: stripe.subscription } : { state: "none" }),
  createCustomer: async () => `cus_${randomUUID()}`,
  createCheckoutSession: async (...args: unknown[]) => { stripe.checkout.push(args[5] as number); return "https://checkout.example.invalid"; },
}));
vi.mock("../../modules/billing/iap/jws", async (original) => ({
  ...await original<typeof import("../../modules/billing/iap/jws")>(),
  verifyAppleJws: async (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString()),
}));

/** The part of the App Store Server API this path uses. */
const apple = {
  chain: "", boughtDaysAgo: 1, environment: "Production", seats: 0, management: "DEVELOPER", ownership: "PURCHASED", down: false,
  product: "com.braavolabs.team.monthly", graceEnds: 0, account: undefined as string | undefined,
  claims: new Map<string, string>(), requests: [] as string[],
  /** The seat a request got, also after it was taken back: a repeated request hears the same answer. */
  given: new Map<string, string>(),
  /** The seat is claimed, and the answer never arrives. */
  mute: false,
  /** Holds the next claim until go(). */
  slow: null as Promise<void> | null, go: () => {}, waiting: 0,
};
const jws = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${"A".repeat(86)}`;
const appleTx = () => ({
  originalTransactionId: apple.chain, bundleId: process.env.APPLE_BUNDLE_ID, productId: apple.product,
  purchaseDate: Date.now() - DAY, originalPurchaseDate: Date.now() - apple.boughtDaysAgo * DAY, expiresDate: Date.now() + (apple.graceEnds ? -1 : 20) * DAY,
  environment: apple.environment, inAppOwnershipType: apple.ownership, appAccountToken: apple.account,
  // No management = an ordinary purchase without a seat number.
  ...(apple.management ? { quantity: apple.seats, multiSeatInfo: { invitationManagement: apple.management } } : {}),
});
async function held(init?: RequestInit) {
  if (init?.method !== "POST" || !apple.slow) return;
  apple.waiting += 1;
  await apple.slow;
}
function appleServer(url: string, init?: RequestInit): Response {
  const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.includes("/inApps/v1/subscriptions/")) {
    return json({ data: [{ subscriptionGroupIdentifier: "g", lastTransactions: [{ originalTransactionId: apple.chain, status: apple.graceEnds ? 4 : 1,
      signedTransactionInfo: jws(appleTx()), signedRenewalInfo: jws({ autoRenewStatus: 1, ...(apple.graceEnds ? { gracePeriodExpiresDate: apple.graceEnds } : {}) }) }] }] });
  }
  if (apple.down) return json({ errorCode: 5000001 }, 500);
  const [, claimId] = url.match(/\/seats\/([^/]+)$/) ?? [];
  if (init?.method === "DELETE") {
    const hit = [...apple.claims].find(([, id]) => id === claimId);
    if (!hit) return json({ errorCode: 4040025 }, 404);
    apple.claims.delete(hit[0]);
    return json({});
  }
  if (init?.method === "POST") {
    const { requestIdentifier } = JSON.parse(String(init.body)) as { requestIdentifier: string };
    apple.requests.push(requestIdentifier);
    if (!apple.given.has(requestIdentifier)) {
      if (apple.claims.size >= apple.seats - 1) return json({ errorCode: 4000251 }, 400);
      apple.claims.set(requestIdentifier, randomUUID());
      apple.given.set(requestIdentifier, apple.claims.get(requestIdentifier)!);
    }
    if (apple.mute) return json({ errorCode: 5000001 }, 500);
    return json({ seatClaimId: apple.given.get(requestIdentifier) });
  }
  return json({ totalSeatCount: apple.seats, availableSeatCount: apple.seats - 1 - apple.claims.size, assignedSeatClaimIds: [...apple.claims.values()] });
}

const googleId = () => `google:${randomBytes(32).toString("hex")}`;
type Person = { id: string; tenantId: string; token: string };

describe.skipIf(!hasTestDb || !redisUrl)("EK4-04 Team seats, whole path (Postgres)", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  const price = `price_${randomUUID()}`;
  const periodEnd = Math.floor((Date.now() + 20 * DAY) / 1000);
  let server: Server;
  let base = "";
  let iapLedgerStreamId: typeof import("../../modules/billing/entitlement-mapping").iapLedgerStreamId;
  let closeAccount: typeof import("../../modules/user/account-closure").closeAccount;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;

  beforeAll(async () => {
    const set = (name: string, value: string) => vi.stubEnv(name, value);
    set("REDIS_URL", redisUrl!);
    set("JWT_SECRET", randomUUID());
    set("STRIPE_SECRET_KEY", randomUUID());
    set("STRIPE_WEBHOOK_SECRET", randomUUID());
    set("STRIPE_PRO_PRICE_ID", price);
    set("STRIPE_CREATOR_PRICE_ID", `price_${randomUUID()}`);
    set("APPLE_ISSUER_ID", randomUUID());
    set("APPLE_KEY_ID", "K1");
    set("APPLE_BUNDLE_ID", "com.example.seats");
    set("APPLE_PRIVATE_KEY", generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
      String(url).startsWith("https://api.storekit") ? held(init).then(() => appleServer(String(url), init)) : real(url, init));

    ({ iapLedgerStreamId } = await import("../../modules/billing/entitlement-mapping"));
    ({ closeAccount } = await import("../../modules/user/account-closure"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    const { billingRouter, stripeWebhookRouter } = await import("../../modules/billing/router");
    const { iapRouter } = await import("../../modules/billing/iap/router");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { companyRouter } = await import("../../modules/company/router");
    const { onboardingRouter } = await import("../../modules/onboarding/router");
    const { webhookTemplateRouter } = await import("../../modules/webhook/router");
    const { runRouter } = await import("../../modules/run/router");
    const { researchRouter } = await import("../../modules/research/research.router");
    const { mediaRouter } = await import("../../modules/media/media.router");
    const { voiceRouter } = await import("../../modules/voice/voice.router");
    const { userRouter } = await import("../../modules/user/user.router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use("/webhooks", stripeWebhookRouter);
    app.use(express.json());
    app.use("/billing/iap", iapRouter);
    app.use("/billing", billingRouter);
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use("/research", researchRouter);
    app.use("/media", mediaRouter);
    app.use("/voice", voiceRouter);
    app.use("/jobs", (await import("../../modules/jobs/router")).jobsRouter);
    app.use("/companies", companyRouter);
    app.use("/onboarding", onboardingRouter);
    app.use("/hooks", webhookTemplateRouter);
    app.use("/users", userRouter);
    app.use("/outreach", (await import("../../modules/outreach/router")).outreachRouter);
    app.use("/evaluations", (await import("../../modules/bench/tenant-evaluation.router")).tenantEvaluationRouter);
    app.use(errorHandler);
    await new Promise<void>((done) => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  beforeEach(() => {
    vi.stubEnv("TEAM_SEATS", "true");
    vi.stubEnv("WEB_CHECKOUT", "true");
    vi.stubEnv("TEAM_SEAT_MONTHLY_USD", "");
    vi.stubEnv("TEAM_SINGLE_SEAT_SINCE", "");
    vi.stubEnv("TEAM_SEATS_REVIEW_TENANTS", "");
    Object.assign(stripe, { subscription: null, updates: [], checkout: [] });
    Object.assign(apple, { chain: String(Math.floor(Math.random() * 1e15)), boughtDaysAgo: 1, environment: "Production", seats: 3, management: "DEVELOPER", ownership: "PURCHASED", down: false, product: "com.braavolabs.team.monthly", graceEnds: 0, account: undefined, claims: new Map(), given: new Map(), mute: false, requests: [], slow: null, waiting: 0 });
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

  /** A workspace whose members joined in the order owner, a, b, c. */
  async function team() {
    const seed = await seedTenant(db, "seats");
    tenants.push(seed.tenantId);
    const people: Person[] = [];
    for (const [i, role] of (["OWNER", "MEMBER", "MEMBER", "MEMBER"] as const).entries()) {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId: seed.tenantId, role, email: `${id}@example.invalid`, emailVerifiedAt: new Date(), createdAt: new Date(Date.now() - DAY + i * 1000) } });
      await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role } });
      people.push({ id, tenantId: seed.tenantId, token: jwt.sign({ userId: id, tenantId: seed.tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "10m" }) });
    }
    const [owner, a, b, c] = people as [Person, Person, Person, Person];
    return { seed, owner, a, b, c };
  }
  async function call(p: Person | null, method: string, path: string, body?: object) {
    const res = await fetch(base + path, {
      method, headers: { ...(p ? { authorization: `Bearer ${p.token}` } : {}), "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  }
  const seats = async (p: Person) => (await call(p, "GET", "/billing/seats")).body;
  const change = (p: Person, revision: number, ...changes: [action: "assign" | "revoke", who: Person][]) =>
    call(p, "POST", "/billing/seats", { revision, changes: changes.map(([action, who]) => ({ action, userId: who.id })) });
  /** 403 SEAT_REQUIRED, or 422 of the empty test pipeline: that check comes right after the seat check. */
  const start = async (seed: Seed, p: Person) => {
    const { status, body } = await call(p, "POST", `/pipelines/${seed.pipelineId}/run`, {});
    return status === 422 ? "may start" : `${status} ${body.code}`;
  };
  async function link(seed: Seed) {
    const customer = `cus_${seed.tenantId}`;
    await db.tenant.update({ where: { id: seed.tenantId }, data: { stripeCustomerId: customer } });
    return customer;
  }
  /** Stripe's signed event: the subscription has this many seats, said this many seconds ago. */
  async function stripeSays(seed: Seed, quantity: number, secondsAgo: number, status = "active") {
    const object = {
      id: `sub_${seed.tenantId}`, customer: `cus_${seed.tenantId}`, status, cancel_at_period_end: false,
      current_period_start: periodEnd - 30 * 86_400, current_period_end: periodEnd, items: { data: [{ id: "si_team", quantity, price: { id: price } }] },
    };
    stripe.subscription = object;
    await stripeEvent("customer.subscription.updated", secondsAgo, object);
  }
  async function stripeEvent(type: string, secondsAgo: number, object: object) {
    const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: "event", type, livemode: false,
      created: Math.floor(Date.now() / 1000) - secondsAgo, data: { object } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", process.env.STRIPE_WEBHOOK_SECRET!).update(`${t}.${payload}`).digest("hex");
    const res = await fetch(`${base}/webhooks/stripe`, { method: "POST", body: payload,
      headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${v1}` } });
    expect(res.status).toBe(200);
  }
  const rows = (tenantId: string) => db.activityLog.count({ where: { tenantId, action: { startsWith: "team_seats." } } });

  it("web purchase: the bought number decides who may start, a manager moves seats, more seats let everybody in", async () => {
    const { seed, owner, a, b, c } = await team();
    await link(seed);
    // The plan is Team, but nobody told us a number yet: nobody is locked out.
    await stripeSays(seed, 2, 500);
    expect(await seats(owner)).toMatchObject({ state: "team-active", capacity: 2, stripeQuantity: 2, revision: 0, canAssign: false, monthlyUsdEstimate: null });
    expect(await seats(b)).toEqual(expect.objectContaining({ hasSeat: false }));
    expect((await seats(b)).members).toBeUndefined();
    expect([await start(seed, owner), await start(seed, a), await start(seed, b)]).toEqual(["may start", "may start", "403 SEAT_REQUIRED"]);

    expect((await change(b, 0, ["assign", b])).status).toBe(403);
    expect((await change(owner, 0, ["revoke", a])).body).toMatchObject({ result: "applied", revision: 1 });
    expect((await change(owner, 0, ["assign", c])).body.code).toBe("SEATS_STALE");
    // Everybody without a revision had a seat on record: b moves up, and the second seat is b's.
    expect([await start(seed, a), await start(seed, b), await start(seed, c)]).toEqual(["403 SEAT_REQUIRED", "may start", "403 SEAT_REQUIRED"]);
    expect((await change(owner, 1, ["revoke", c], ["assign", a])).body.code).toBe("SEATS_FULL");

    vi.stubEnv("TEAM_SEAT_MONTHLY_USD", "12.50");
    expect((await seats(owner)).monthlyUsdEstimate).toBe(25);

    expect((await call(owner, "POST", "/billing/seats/quantity", { quantity: 4, expectedQuantity: 9 })).body.code).toBe("SEATS_STALE");
    expect((await call(a, "POST", "/billing/seats/quantity", { quantity: 4, expectedQuantity: 2 })).status).toBe(403);
    expect((await call(owner, "POST", "/billing/seats/quantity", { quantity: 1, expectedQuantity: 2 })).body.code).toBe("SEATS_IN_USE");
    expect(stripe.updates).toEqual([]);
    expect((await call(owner, "POST", "/billing/seats/quantity", { quantity: 4, expectedQuantity: 2 })).status).toBe(202);
    expect(stripe.updates).toEqual([{ itemId: "si_team", quantity: 4, more: true }]);
    expect((await seats(owner)).capacity).toBe(2); // only the signed event counts

    await stripeSays(seed, 4, 100);
    await stripeSays(seed, 1, 300); // delivered late: older than the answer we have
    expect((await seats(owner)).capacity).toBe(4);
    expect((await change(owner, 1, ["assign", a])).body).toMatchObject({ result: "applied", revision: 2 });
    expect(await Promise.all([owner, a, b, c].map(p => start(seed, p)))).toEqual(Array(4).fill("may start"));
  });

  it("two managers buy seats at once: one number goes to Stripe, the other manager loads again", async () => {
    const { seed, owner } = await team();
    await link(seed);
    await stripeSays(seed, 2, 400);
    const both = await Promise.all([5, 7].map(quantity => call(owner, "POST", "/billing/seats/quantity", { quantity, expectedQuantity: 2 })));
    expect(both.map(r => r.status).sort()).toEqual([202, 409]);
    expect(both.find(r => r.status === 409)!.body.code).toBe("SEATS_STALE");
    expect(stripe.updates).toHaveLength(1);
  });

  it("a manager whose claim on the number has ended changes nothing and leaves the claim of the next one alone", async () => {
    const { seed, owner } = await team();
    await link(seed);
    await stripeSays(seed, 2, 400);
    const { redis } = await import("../../lib/redis");
    const claim = `team-seats:quantity:${seed.tenantId}`;
    stripe.read = async () => { stripe.read = null; await redis.set(claim, "the next one", "EX", 60); };
    const late = await call(owner, "POST", "/billing/seats/quantity", { quantity: 5, expectedQuantity: 2 });
    expect([late.status, late.body.code]).toEqual([409, "SEATS_STALE"]);
    expect(stripe.updates).toEqual([]);
    expect(await redis.get(claim)).toBe("the next one");
    await redis.del(claim);
    expect((await call(owner, "POST", "/billing/seats/quantity", { quantity: 5, expectedQuantity: 2 })).status).toBe(202);
    expect(await redis.get(claim)).toBeNull();
  });

  it("two managers change the same seats at once: exactly one wins", async () => {
    const { seed, owner, a, b, c } = await team();
    await link(seed);
    await stripeSays(seed, 4, 100);
    await db.user.update({ where: { id: a.id }, data: { role: "ADMIN" } });
    a.token = jwt.sign({ userId: a.id, tenantId: a.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    const answers = await Promise.all([change(owner, 0, ["revoke", b]), change(a, 0, ["revoke", c])]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    // Demoted in the meantime: the old session no longer changes seats.
    await db.user.update({ where: { id: a.id }, data: { role: "MEMBER" } });
    expect(await change(a, 1, ["revoke", owner])).toMatchObject({ status: 403 });
  });

  it("whoever leaves frees the seat, and a closed account buys none", async () => {
    const { seed, owner, a, b, c } = await team();
    await link(seed);
    await stripeSays(seed, 2, 100);
    expect((await change(owner, 0, ["revoke", b], ["revoke", c])).status).toBe(200);
    expect((await call(a, "DELETE", "/users/me", { confirm: "DELETE" })).status).toBe(200);
    expect(await seats(owner)).toMatchObject({ revision: 2, canAssign: true });
    expect((await change(owner, 2, ["assign", b])).status).toBe(200);

    vi.stubEnv("ACCOUNT_CLOSURE", "true");
    try {
      await runWithTenant(b.tenantId, () => closeAccount({ userId: b.id, tenantId: b.tenantId }, { reference: "SUP-1", adminId: "admin" }));
      const state = await seats(owner);
      expect(state.revision).toBe(4);
      expect(state.members.map((m: { id: string }) => m.id)).toEqual([owner.id, c.id]);
      expect((await change(owner, 4, ["assign", b])).body.code).toBe("SEATS_NOT_A_MEMBER");
      // Team runs: a second subscription is not sold beside it.
      expect(await call(owner, "POST", "/billing/checkout", { plan: "TEAM" })).toMatchObject({ status: 409, body: { code: "PLAN_ALREADY_PAID" } });
      expect((await call(owner, "POST", "/billing/checkout", { plan: "INDIVIDUAL" })).status).toBe(409);
      expect(stripe.checkout).toEqual([]);
      stripe.subscription!.status = "canceled";
      await stripeEvent("customer.subscription.deleted", 10, stripe.subscription!);
      expect((await call(owner, "POST", "/billing/checkout", { plan: "TEAM" })).status).toBe(200);
      expect(stripe.checkout).toEqual([2]);
    } finally { vi.stubEnv("ACCOUNT_CLOSURE", ""); }
  });

  it("App Store purchase: seats that somebody else bought in the same chain are not counted here", async () => {
    vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", "true");
    try {
      const { purchaseAccountToken } = await import("../../modules/billing/iap/purchase-account");
      const { owner } = await team();
      apple.account = purchaseAccountToken(owner.tenantId, owner.id);
      expect((await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: apple.product })).body).toMatchObject({ outcome: "granted" });
      Object.assign(apple, { seats: 9, account: purchaseAccountToken(randomUUID(), randomUUID()) });
      expect((await call(owner, "POST", "/billing/seats/refresh")).body).toMatchObject({ unread: 1, capacity: 3 });
      apple.account = purchaseAccountToken(owner.tenantId, owner.id);
      expect((await call(owner, "POST", "/billing/seats/refresh")).body).toMatchObject({ unread: 0, capacity: 9 });
    } finally { vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", ""); }
  });

  it("App Store purchase: seats are counted at Apple, claimed for members and given back", async () => {
    const { seed, owner, a, b, c } = await team();
    const bought = await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
    expect(bought.body).toMatchObject({ outcome: "granted", effectiveTier: "TEAM" });
    // Three seats: the buyer and two members. The buyer is never claimed.
    expect(await seats(owner)).toMatchObject({ capacity: 3, stripeQuantity: null });
    expect(apple.claims.size).toBe(2);
    expect([await start(seed, b), await start(seed, c)]).toEqual(["may start", "403 SEAT_REQUIRED"]);
    expect((await change(owner, 0, ["revoke", owner])).body.code).toBe("SEATS_PURCHASER");

    // Apple is down while a seat moves: our seats are right at once, Apple follows with the refresh.
    apple.down = true;
    expect((await change(owner, 0, ["revoke", a])).body).toMatchObject({ result: "applied", store: "pending" });
    expect([await start(seed, a), await start(seed, c)]).toEqual(["403 SEAT_REQUIRED", "may start"]);
    apple.down = false;
    const before = apple.requests.length;
    expect((await call(owner, "POST", "/billing/seats/refresh")).body).toMatchObject({ store: "ok", unread: 0 });
    expect(apple.claims.size).toBe(2);
    expect(apple.requests.length).toBe(before + 1);
    expect((await call(owner, "POST", "/billing/seats/refresh")).body.store).toBe("none");

    const notify = (body: object) => call(null, "POST", "/billing/iap/apple/notify", { signedPayload: jws({ notificationUUID: randomUUID(), signedDate: Date.now(), ...body }) });
    const data = () => ({ bundleId: process.env.APPLE_BUNDLE_ID, environment: "Production", signedTransactionInfo: jws(appleTx()), signedRenewalInfo: jws({ autoRenewStatus: 1 }) });
    // A seat is added in the App Store: the signed notification makes us count again, the free seat goes to a.
    apple.seats = 4;
    expect((await notify({ notificationType: "DID_CHANGE_RENEWAL_PREF", subtype: "INCREASE_QUANTITY", data: data() })).body).toEqual({ ok: true });
    expect((await change(owner, 1, ["assign", a])).body).toMatchObject({ result: "applied", store: "ok" });
    expect(apple.claims.size).toBe(3);

    // The App Store takes one member's seat back.
    const claim = (await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: "team_seats.claim" } }))
      .map(r => r.details as Record<string, string>).find(d => d.userId === b.id && d.phase === "claimed")!;
    for (const [id, seatClaimId] of apple.claims) if (seatClaimId === claim.seatClaimId) apple.claims.delete(id);
    expect((await notify({ notificationType: "UNCLAIM_SEATS", unclaimInfo: { bundleId: process.env.APPLE_BUNDLE_ID, environment: "Production",
      originalTransactionId: apple.chain, unclaimSeatIds: [claim.seatClaimId] } })).status).toBe(200);
    expect([await start(seed, b), await start(seed, a), await start(seed, c)]).toEqual(["403 SEAT_REQUIRED", "may start", "may start"]);
    expect(apple.claims.size).toBe(2);

    // A smaller renewal: the last one on the list waits, and Apple's claim is released.
    apple.seats = 2;
    expect((await notify({ notificationType: "DID_RENEW", data: data() })).body).toEqual({ ok: true });
    expect([await start(seed, owner), await start(seed, c), await start(seed, a)]).toEqual(["may start", "may start", "403 SEAT_REQUIRED"]);
    expect(apple.claims.size).toBe(1);
  });

  it("a seat the App Store takes back while Team seats are off is gone when they are on again", async () => {
    const { seed, owner, a, b } = await team();
    await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
    expect(await seats(owner)).toMatchObject({ capacity: 3 });
    const claims = (await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: "team_seats.claim" } })).map(r => r.details as Record<string, string>);
    const seatClaimId = claims.find(d => d.userId === b.id && d.phase === "claimed")!.seatClaimId!;
    const notify = (id: string) => call(null, "POST", "/billing/iap/apple/notify", { signedPayload: jws({ notificationUUID: randomUUID(), signedDate: Date.now(), notificationType: "UNCLAIM_SEATS",
      unclaimInfo: { bundleId: process.env.APPLE_BUNDLE_ID, environment: "Production", originalTransactionId: apple.chain, unclaimSeatIds: [id] } }) });
    vi.stubEnv("TEAM_SEATS", "");
    const before = await rows(seed.tenantId);
    // A seat we never gave writes nothing.
    expect((await notify(randomUUID())).status).toBe(200);
    expect(await rows(seed.tenantId)).toBe(before);
    expect((await notify(seatClaimId)).status).toBe(200);
    expect(await start(seed, b)).toBe("may start");
    vi.stubEnv("TEAM_SEATS", "true");
    expect([await start(seed, a), await start(seed, b)]).toEqual(["may start", "403 SEAT_REQUIRED"]);
  });

  /** A bought group of three seats whose two claims reached Apple, but no answer reached us. */
  async function unanswered() {
    const people = await team();
    const { seed, owner } = people;
    apple.mute = true;
    expect((await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" })).status).toBe(200);
    apple.mute = false;
    const log = async (action: string) => (await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action } })).map(r => r.details as Record<string, string>);
    const open = await log("team_seats.claim");
    expect([open.length, open.every(d => d.phase === "requested"), apple.claims.size]).toEqual([2, true, 2]);
    /** Apple takes the seat of this member back. */
    const takeBack = (p: Person) => {
      const { requestId } = open.find(d => d.userId === p.id)!;
      const seat = apple.claims.get(requestId!)!;
      apple.claims.delete(requestId!);
      return seat;
    };
    const notify = (ids: string[], notificationUUID = randomUUID()) => call(null, "POST", "/billing/iap/apple/notify", { signedPayload: jws({ notificationUUID, signedDate: Date.now(),
      notificationType: "UNCLAIM_SEATS", unclaimInfo: { bundleId: process.env.APPLE_BUNDLE_ID, environment: "Production", originalTransactionId: apple.chain, unclaimSeatIds: ids } }) });
    return { ...people, log, takeBack, notify };
  }

  it("a seat the App Store takes back before its claim was answered is gone with the answer", async () => {
    const { seed, owner, a, b, c, log, takeBack, notify } = await unanswered();
    apple.down = true;
    const seat = takeBack(b);
    // Accepted at once, however often it is said: Apple does not have to say it until the claim is answered.
    const delivery = randomUUID();
    for (const id of [delivery, delivery, randomUUID()]) expect((await notify([seat], id)).status).toBe(200);
    expect(await log("team_seats.unclaimed")).toEqual([{ seatClaimId: seat }]);
    // Nobody can say yet whose seat it is.
    expect([await start(seed, a), await start(seed, b)]).toEqual(["may start", "may start"]);

    apple.down = false;
    expect((await call(owner, "POST", "/billing/seats/refresh")).body).toMatchObject({ store: "ok", capacity: 3 });
    // The seat is free for the next one on the list, and no seat is claimed twice.
    expect([await start(seed, a), await start(seed, b), await start(seed, c)]).toEqual(["may start", "403 SEAT_REQUIRED", "may start"]);
    expect([apple.claims.size, new Set(apple.requests).size]).toEqual([2, 3]);
    expect((await log("team_seats.claim")).filter(d => d.userId === b.id).map(d => d.phase).sort()).toEqual(["claimed", "released", "requested"]);

    // Said once more, or given a new seat afterwards: the old message takes nothing.
    expect((await notify([seat])).status).toBe(200);
    expect((await call(owner, "POST", "/billing/seats/refresh")).body.store).toBe("none");
    const { revision } = await seats(owner);
    expect((await change(owner, revision, ["revoke", c], ["assign", b])).body).toMatchObject({ result: "applied", store: "ok" });
    expect((await notify([seat])).status).toBe(200);
    expect([await start(seed, b), await start(seed, c), apple.claims.size]).toEqual(["may start", "403 SEAT_REQUIRED", 2]);
  });

  it("one message about an answered and an unanswered seat takes both, also while Team seats are off", async () => {
    const { seed, owner, a, b, log, takeBack, notify } = await unanswered();
    // The answer for a arrives, the one for b does not.
    const [seatA, seatB] = [takeBack(a), takeBack(b)];
    const { requestId } = (await log("team_seats.claim")).find(d => d.userId === a.id)!;
    await db.activityLog.create({ data: { id: `seatclaim_${requestId}_claimed`, tenantId: seed.tenantId, actor: "system", action: "team_seats.claim", resource: "tenant",
      resourceId: iapLedgerStreamId("apple", apple.chain), details: { requestId, userId: a.id, phase: "claimed", seatClaimId: seatA } } });
    vi.stubEnv("TEAM_SEATS", "");
    expect((await notify([seatA, seatB])).status).toBe(200);
    vi.stubEnv("TEAM_SEATS", "true");
    expect(await start(seed, a)).toBe("403 SEAT_REQUIRED");
    expect((await call(owner, "POST", "/billing/seats/refresh")).body.store).toBe("ok");
    expect([await start(seed, a), await start(seed, b)]).toEqual(["403 SEAT_REQUIRED", "403 SEAT_REQUIRED"]);
  });

  it("a seat taken back that is nobody's here leaves every open claim alone", async () => {
    const { seed, owner, a, b, notify } = await unanswered();
    apple.down = true;
    expect((await notify([randomUUID()])).status).toBe(200);
    apple.down = false;
    expect((await call(owner, "POST", "/billing/seats/refresh")).body.store).toBe("ok");
    expect([await start(seed, a), await start(seed, b), apple.claims.size]).toEqual(["may start", "may start", 2]);
  });

  it.each(["unchanged", "renewed"])("the acting check counts the seats again (%s), and asks later when Apple cannot count", async (answer) => {
    const { seed, owner } = await team();
    await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
    expect((await seats(owner)).capacity).toBe(3);
    const { sweepIapReverify } = await import("../../modules/billing/iap/reverify-sweeper");
    const { verifyAppleReceipt } = await import("../../modules/billing/iap/apple");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const row = () => db.mobileSubscription.findFirstOrThrow({ where: { tenantId: seed.tenantId } });
    const { expiresAt } = await row();
    const longAgo = new Date(Date.now() - 10 * DAY);
    const sweep = async () => {
      await db.mobileSubscription.updateMany({ where: { tenantId: seed.tenantId }, data: { lastVerifiedAt: longAgo, ...(answer === "renewed" ? { expiresAt: new Date(Date.now() + 3_600_000) } : {}) } });
      await runWithoutTenant("test:seats", () => sweepIapReverify({
        enabled: true, dryRun: false, shadow: false, configured: true, bundleId: process.env.APPLE_BUNDLE_ID, claim: async () => true, pause: async () => undefined,
        // Only this test's row: rows of other files get an answer that changes nothing (an error would cut the check short).
        verify: async (id, product, options) => {
          if (id !== apple.chain) return { originalTransactionId: id, status: "paused" as const, startedAt: new Date(), expiresAt: new Date(), autoRenew: false };
          return { ...await verifyAppleReceipt(id, product, options), expiresAt };
        },
      }));
      return row();
    };
    apple.seats = 5;
    apple.down = true;
    const failed = await sweep();
    expect(failed.lastVerifiedAt).toEqual(longAgo);
    // The plan does not wait for the seats.
    if (answer === "renewed") expect(failed.expiresAt).toEqual(expiresAt);
    expect((await seats(owner)).capacity).toBe(3);
    apple.down = false;
    expect((await sweep()).lastVerifiedAt.getTime()).toBeGreaterThan(longAgo.getTime());
    expect((await seats(owner)).capacity).toBe(5);
    vi.stubEnv("TEAM_SEATS", "");
    apple.seats = 7;
    const quiet = await rows(seed.tenantId);
    await sweep();
    expect(await rows(seed.tenantId)).toBe(quiet);
  });

  it("a failed count at Apple makes the notification come again; a group Apple hosts locks nobody out", async () => {
    const { seed, owner, c } = await team();
    apple.management = "APPLE";
    await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
    expect(await seats(owner)).toMatchObject({ state: "team-active", capacity: null, canAssign: false });
    expect(await start(seed, c)).toBe("may start");
    expect((await change(owner, 0, ["revoke", c])).status).toBe(200);
    expect((await change(owner, 1, ["assign", c])).body.code).toBe("SEATS_UNKNOWN");
    apple.management = "DEVELOPER";
    apple.down = true;
    const again = () => call(null, "POST", "/billing/iap/apple/notify", { signedPayload: jws({ notificationType: "DID_RENEW", notificationUUID: "n-1", signedDate: Date.now(),
      data: { bundleId: process.env.APPLE_BUNDLE_ID, environment: "Production", signedTransactionInfo: jws(appleTx()), signedRenewalInfo: jws({ autoRenewStatus: 1 }) } }) });
    expect((await again()).status).toBe(503);
    apple.down = false;
    expect((await again()).status).toBe(200);
    expect((await seats(owner)).capacity).toBe(3);
  });

  it("an ordinary purchase is one seat from the set date on, before it and without a date nobody is refused", async () => {
    apple.management = "";
    const buy = async (boughtDaysAgo: number, individualBefore = false) => {
      const t = await team();
      Object.assign(apple, { boughtDaysAgo, chain: String(Math.floor(Math.random() * 1e15)) });
      if (individualBefore) {
        await db.entitlementEvent.create({ data: { tenantId: t.seed.tenantId, source: "apple", streamId: iapLedgerStreamId("apple", apple.chain), sourceEventId: randomUUID(),
          type: "purchase", planTier: "INDIVIDUAL", sourceTimestamp: new Date(Date.now() - 5 * DAY), expiresAt: new Date(Date.now() + 20 * DAY), autoRenew: true } });
      }
      await call(t.owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
      return t;
    };
    const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
    const old = await buy(0);
    expect([(await seats(old.owner)).capacity, await start(old.seed, old.c)]).toEqual([null, "may start"]);
    vi.stubEnv("TEAM_SINGLE_SEAT_SINCE", day(-2));
    expect((await seats((await buy(0)).owner)).capacity).toBe(null);
    vi.stubEnv("TEAM_SINGLE_SEAT_SINCE", day(0));
    // Bought long ago, first recorded now by a restore: nobody loses the access they had.
    const restored = await buy(90);
    expect((await seats(restored.owner)).capacity).toBe(null);
    expect(await Promise.all([restored.owner, restored.a, restored.b, restored.c].map(p => start(restored.seed, p)))).toEqual(Array(4).fill("may start"));
    // The same old chain, but it was Individual before: Team began now. The buyer may pass the seat on.
    const moved = await buy(90, true);
    expect((await seats(moved.owner)).capacity).toBe(1);
    expect((await change(moved.owner, 0, ["revoke", moved.owner])).body.result).toBe("applied");
    expect([await start(moved.seed, moved.owner), await start(moved.seed, moved.a)]).toEqual(["403 SEAT_REQUIRED", "may start"]);
    const now = await buy(0);
    expect(await seats(now.a)).toMatchObject({ capacity: 1, hasSeat: false, canStart: false });
    expect([await start(now.seed, now.owner), await start(now.seed, now.a)]).toEqual(["may start", "403 SEAT_REQUIRED"]);
    expect(apple.requests).toEqual([]);
    // The one seat is not lost with its buyer.
    await db.user.update({ where: { id: now.a.id }, data: { role: "OWNER" } });
    expect((await call(now.owner, "DELETE", "/users/me", { confirm: "DELETE" })).status).toBe(200);
    expect([await start(now.seed, now.a), await start(now.seed, now.b)]).toEqual(["may start", "403 SEAT_REQUIRED"]);
  });

  it("Google Play: one seat from the set date on, without any seat row", async () => {
    const { seed, owner, a } = await team();
    const chain = googleId();
    const bought = (startedAt: Date) => ({ tenantId: seed.tenantId, provider: "google", productId: "team", originalTransactionId: chain, status: "active", planTier: "TEAM", startedAt, expiresAt: new Date(Date.now() + 20 * DAY) });
    await db.mobileSubscription.create({ data: bought(new Date()) });
    await db.entitlementEvent.create({ data: { tenantId: seed.tenantId, source: "google", streamId: iapLedgerStreamId("google", chain), sourceEventId: randomUUID(),
      type: "renewal", planTier: "TEAM", sourceTimestamp: new Date(), expiresAt: new Date(Date.now() + 20 * DAY), autoRenew: true } });
    expect((await seats(owner)).capacity).toBe(null);
    vi.stubEnv("TEAM_SINGLE_SEAT_SINCE", new Date().toISOString().slice(0, 10));
    expect((await seats(owner)).capacity).toBe(1);
    expect([await start(seed, owner), await start(seed, a)]).toEqual(["may start", "403 SEAT_REQUIRED"]);
    await db.mobileSubscription.updateMany({ where: { tenantId: seed.tenantId }, data: { startedAt: new Date(Date.now() - 90 * DAY) } });
    expect((await seats(owner)).capacity).toBe(null);
  });

  it.each(["in_plan", "in_upgrade", "in_period"])("paying back added seats keeps the plan, paying back the plan ends it (%s)", async (paidBack) => {
    const { seed, owner } = await team();
    await link(seed);
    await stripeSays(seed, 4, 100);
    const line = (priceId: string, quantity: number, amount: number, proration = true) => ({ priceId, quantity, amount, proration, periodEnd });
    stripe.invoices = {
      in_seats: { reason: "subscription_update", lines: [line(price, 2, -500), line(price, 4, 1000)] },
      in_plan: { reason: "subscription_cycle", lines: [line(price, 4, 2000, false)] },
      in_upgrade: { reason: "subscription_update", lines: [line("price_solo", 1, -500), line(price, 4, 1000)] },
      in_period: { reason: "subscription_update", lines: [line("price_other_period", 4, -500), line(price, 4, 9000, false)] },
    };
    const refund = (invoice: string) => stripeEvent("charge.refunded", 10, { id: `ch_${randomUUID()}`, customer: `cus_${seed.tenantId}`, amount: 500, amount_refunded: 500, invoice });
    await refund("in_seats");
    expect(await seats(owner)).toMatchObject({ state: "team-active", capacity: 4 });
    // An invoice of another subscription of this customer does not touch the running one.
    stripe.invoices.in_other = { ...stripe.invoices.in_plan!, subscriptionId: "sub_other" };
    await refund("in_other");
    expect((await seats(owner)).state).toBe("team-active");
    // The month before went back while this one is paid: its own invoice pays for this one. One unread line, and the plan ends.
    const past = { ...line(price, 4, 2000, false), periodEnd: periodEnd - 30 * 86_400 };
    stripe.invoices.in_past = { reason: "subscription_cycle", lines: [past] };
    await refund("in_past");
    expect(await seats(owner)).toMatchObject({ state: "team-active", capacity: 4, unrecordedPlan: false });
    await stripeSays(seed, 4, 50);
    expect((await seats(owner)).state).toBe("team-active");
    await refund(paidBack);
    expect((await seats(owner)).state).toBe("not-team");
    // The subscription still runs at Stripe: a change of it gives nothing back, and nothing is sold beside it.
    await stripeSays(seed, 4, 5);
    expect(await seats(owner)).toMatchObject({ state: "not-team", unrecordedPlan: true });
    expect((await call(owner, "POST", "/billing/checkout", { plan: "TEAM" })).status).toBe(409);
    // An event that does not say when its period began proves no new one.
    for (const start of [undefined, null, "soon"]) {
      await stripeEvent("customer.subscription.updated", 4, { ...stripe.subscription!, current_period_start: start });
      expect((await seats(owner)).state).toBe("not-team");
    }
    // A period that begins after the refund is paid anew, also when it ends earlier (from a year to a month).
    stripe.subscription!.current_period_start = Math.floor(Date.now() / 1000);
    stripe.subscription!.current_period_end -= 5 * 86_400;
    await stripeEvent("customer.subscription.updated", 1, stripe.subscription!);
    expect(await seats(owner)).toMatchObject({ state: "team-active", unrecordedPlan: false, teamPurchases: 1 });
  });

  it("a change that arrives before the refund of its period does not keep Team, one of a new period does", async () => {
    stripe.invoices = { in_plan: { reason: "subscription_cycle", lines: [{ priceId: price, quantity: 4, amount: 2000, proration: false, periodEnd }] } };
    const refund = (seed: Seed) => stripeEvent("charge.refunded", 100, { id: `ch_${randomUUID()}`, customer: `cus_${seed.tenantId}`, amount: 2000, amount_refunded: 2000, invoice: "in_plan" });
    const newPeriod = async (secondsAgo: number) => {
      stripe.subscription!.current_period_start = Math.floor(Date.now() / 1000) - secondsAgo;
      await stripeEvent("customer.subscription.updated", secondsAgo, stripe.subscription!);
    };
    const late = await team();
    await link(late.seed);
    for (const secondsAgo of [500, 90, 60]) await stripeSays(late.seed, 4, secondsAgo);
    expect((await seats(late.owner)).state).toBe("team-active");
    await refund(late.seed);
    expect((await seats(late.owner)).state).toBe("not-team");
    // The next period is paid anew.
    await newPeriod(50);
    expect((await seats(late.owner)).state).toBe("team-active");

    const anew = await team();
    await link(anew.seed);
    await stripeSays(anew.seed, 4, 500);
    await newPeriod(60);
    await refund(anew.seed);
    expect((await seats(anew.owner)).state).toBe("team-active");
  });

  it("a seat given by another team's purchase buys no plan, also when it was accepted before", async () => {
    const { seed, owner } = await team();
    apple.ownership = "ASSIGNED";
    const verify = () => call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
    expect((await verify()).body.code).toBe("APPLE_SEAT_NOT_A_PURCHASE");
    vi.stubEnv("TEAM_SEATS", "");
    expect((await verify()).body.outcome).toBe("granted");
    vi.stubEnv("TEAM_SEATS", "true");
    expect((await seats(owner)).state).toBe("team-active");
    expect((await call(null, "POST", "/billing/iap/apple/notify", { signedPayload: jws({ notificationType: "DID_RENEW", notificationUUID: randomUUID(), signedDate: Date.now() + 1000,
      data: { bundleId: process.env.APPLE_BUNDLE_ID, environment: "Production", signedTransactionInfo: jws(appleTx()), signedRenewalInfo: jws({ autoRenewStatus: 1 }) } }) })).status).toBe(200);
    expect((await seats(owner)).state).toBe("not-team");
    expect(await db.mobileSubscription.findFirst({ where: { tenantId: seed.tenantId }, select: { status: true } })).toEqual({ status: "revoked" });
  });

  it("no other door starts work without a seat: old runs, schedules, the builder; switching off stays open", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    const { seed, owner, c } = await team();
    await link(seed);
    await stripeSays(seed, 1, 100);
    const run = (status: "PAUSED" | "FAILED") => db.run.create({ data: { pipelineId: seed.pipelineId, status } });
    const paused = await run("PAUSED");
    const template = (await import("../../modules/webhook/templates")).WEBHOOK_TEMPLATES[0]!.id;
    const failed = await run("FAILED");
    const steps = [{ name: "one", agentRole: "writer", order: 0 }];
    const doors: [string, string, object][] = [
      ["POST", `/runs/${paused.id}/resume`, {}],
      ["POST", `/runs/${failed.id}/retry`, {}],
      ["POST", `/runs/${paused.id}/continue`, { provider: "OPENAI", model: "m" }],
      ["POST", "/pipelines/from-natural-language", { companyId: seed.companyId, description: "Write a short weekly report for me" }],
      ["POST", "/pipelines", { companyId: seed.companyId, name: "n", steps, trigger: "SCHEDULED", schedule: "0 9 * * *" }],
      ["POST", `/hooks/templates/${template}/install`, { companyId: seed.companyId, pipelineId: seed.pipelineId }],
      ["POST", `/companies/${seed.companyId}/resume`, {}],
      ["POST", "/companies/build", { description: "A small bakery that posts every day" }],
      ["POST", "/companies/build/none/answer", { answer: "yes" }],
      ["POST", "/companies/build/none/confirm", {}],
      ["POST", "/onboarding/hero-company", { companyName: "Bakery" }],
      ["PATCH", `/pipelines/${seed.pipelineId}`, { trigger: "SCHEDULED", schedule: "0 9 * * *" }],
      // Requests that ask a model or a paid service on their own.
      ["POST", "/research", { companyId: seed.companyId, query: "What do bakeries post?" }],
      ["POST", "/research/compare", { companyId: seed.companyId, query: "What do bakeries post?" }],
      ["POST", "/research/compare/selected", {}],
      ["POST", "/research/cascade", { prompt: "Hello" }],
      ["POST", "/research/cascade/selected", {}],
      ["POST", "/jobs/plan", { message: "Write a short post about our bread" }],
      ["POST", "/media/generate", { kind: "image" }],
      ["POST", "/voice/agents/none/dial", {}],
      ["POST", `/runs/${failed.id}/explain`, {}],
      ["POST", `/companies/${seed.companyId}/agents/compose/draft`, { description: "Writes posts" }],
      ["POST", `/companies/${seed.companyId}/agents/none/nl-edit`, { instruction: "Be brief" }],
    ];
    for (const [method, path, body] of doors) {
      const got = await call(c, method, path, body);
      expect([path, got.status, got.body.code]).toEqual([path, 403, "SEAT_REQUIRED"]);
    }
    expect((await call(owner, "POST", `/runs/${paused.id}/continue`, { provider: "OPENAI", model: "m" })).status).toBe(400); // no open handoff
    expect((await db.run.findMany({ where: { id: { in: [paused.id, failed.id] } }, orderBy: { status: "asc" } })).map(r => r.status).sort()).toEqual(["FAILED", "PAUSED"]);
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *", enabled: true } });
    expect((await call(c, "POST", `/pipelines/${seed.pipelineId}/schedule/resume`)).body.code).toBe("SEAT_REQUIRED");
    expect((await call(c, "PATCH", `/pipelines/${seed.pipelineId}`, { name: "other" })).body.code).toBe("SEAT_REQUIRED");
    expect((await call(c, "POST", `/pipelines/${seed.pipelineId}/schedule/pause`)).status).toBe(200);
    expect((await call(c, "PATCH", `/pipelines/${seed.pipelineId}`, { name: "other" })).status).toBe(200);
  });

  it("an admin without a seat arms no trigger, allows no sender and starts no evaluation; taking a consent back stays open", async () => {
    vi.stubEnv("BENCH_TENANT_EVAL", "true");
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const { seed, owner, c } = await team();
    await link(seed);
    await stripeSays(seed, 1, 100);
    await db.user.update({ where: { id: c.id }, data: { role: "ADMIN" } });
    const admin = { ...c, token: jwt.sign({ userId: c.id, tenantId: c.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" }) };
    const hook = `/hooks/pipelines/${seed.pipelineId}`;
    const trigger = { companyId: seed.companyId, events: ["order.paid"], source: "none" };
    for (const [method, path, body] of [["PUT", `${hook}/trigger`, trigger], ["POST", `${hook}/senders`, { companyId: seed.companyId, source: "email", sender: "a@example.invalid" }], ["POST", "/evaluations", {}]] as const) {
      const got = await call(admin, method, path, body);
      expect([path, got.status, got.body.code]).toEqual([path, 403, "SEAT_REQUIRED"]);
    }
    expect((await call(admin, "POST", `${hook}/senders/${randomUUID()}/revoke`, { companyId: seed.companyId })).status).toBe(404); // past the seat check: no such consent
    expect((await call(owner, "PUT", `${hook}/trigger`, trigger)).status).toBe(200);
    expect((await call(owner, "POST", "/evaluations", {})).status).toBe(400); // past the seat check: an empty request
  });

  it("enrolling a contact, whose mails then go by themselves, needs a seat", async () => {
    vi.stubEnv("OUTREACH_SEQUENCES_ENABLED", "true");
    vi.stubEnv("OUTBOUND_EMAIL_ENABLED", "true");
    vi.stubEnv("OUTBOUND_LEGAL_SENDER_ADDRESS", "Synthetic address");
    vi.stubEnv("OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT", "Stop: {url}");
    const { seed, owner, a } = await team();
    await link(seed);
    await stripeSays(seed, 1, 100);
    const enroll = (p: Person) => call(p, "POST", `/outreach/sequences/${randomUUID()}/enroll`, { contactId: randomUUID(), consentBasis: "Asked for the newsletter at the fair on 3 May" });
    expect(await enroll(a)).toMatchObject({ status: 403, body: { code: "SEAT_REQUIRED" } });
    expect((await enroll(owner)).status).toBe(404); // past the seat check: no such sequence
    vi.stubEnv("TEAM_SEATS", "");
    expect((await enroll(a)).status).toBe(404); // switched off: nobody is asked for a seat
  });

  describe("a scheduled step on somebody's computer", () => {
    const switches = ["COMPUTER_ACTIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "WORK_SESSIONS", "EXECUTOR_CONTRACT"];
    beforeEach(() => { for (const name of switches) vi.stubEnv(name, "true"); });
    afterEach(() => { for (const name of switches) vi.stubEnv(name, ""); });

    /** One seat, held by the owner; `a` is an admin, `b` a member. The schedule is as somebody with a seat saved it. */
    async function scheduled() {
      const { seed, owner, a, b, c } = await team();
      await link(seed);
      await stripeSays(seed, 1, 100);
      await db.user.update({ where: { id: a.id }, data: { role: "ADMIN" } });
      a.token = jwt.sign({ userId: a.id, tenantId: a.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
      await db.agent.create({ data: { companyId: seed.companyId, name: "Writer", role: "writer", systemPrompt: "s", tools: [] } });
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *",
        steps: [{ name: "write", agentRole: "writer", order: 0 }] } });
      const path = `/pipelines/${seed.pipelineId}/computer-scope`;
      const allow = async (p: Person, scope: object | null = { apps: ["com.example.notes"] }) => {
        const read = await call(p, "GET", path);
        expect(read.status).toBe(200);
        return call(p, "PUT", path, { step: "write", scope, definition: read.body.steps[0].definition });
      };
      const { admitToSession, bindSchedule } = await import("../../modules/pipeline/schedule-session");
      const { tenantTx } = await import("../../lib/db");
      const pipeline = () => db.pipeline.findUniqueOrThrow({ where: { id: seed.pipelineId } });
      const scope = { tenantId: seed.tenantId, companyId: seed.companyId, pipelineId: seed.pipelineId };
      /** What the tick does under its lock: the person the next scheduled run belongs to, whose computer it may ask. */
      const nextRun = async () => {
        const now = await pipeline();
        return runWithTenant(seed.tenantId, () => tenantTx(async tx => (await admitToSession(tx, scope, now))?.ownerUserId ?? null));
      };
      const session = () => db.workSession.findFirst({ where: { tenantId: seed.tenantId, schedulePipelineId: seed.pipelineId, closed: false } });
      return { seed, owner, a, b, c, allow, nextRun, session, pipeline, bindSchedule };
    }
    const noSeat = { status: 403, body: { code: "SEAT_REQUIRED", error: expect.stringContaining("use your computer") } };

    it("owner and admin allow it only with a seat, a member never, and taking it back needs none", async () => {
      const { seed, owner, a, b, allow, nextRun, session, pipeline } = await scheduled();
      expect(await allow(a)).toMatchObject(noSeat);
      expect((await pipeline()).config).toEqual({}); // nothing was kept
      expect(await session()).toBeNull();
      const member = await allow(b);
      expect(member.status).toBe(403);
      expect(member.body.code).not.toBe("SEAT_REQUIRED");
      expect((await allow(owner)).status).toBe(200);
      expect(await nextRun()).toBe(owner.id);
      expect((await allow(owner, null)).status).toBe(200);

      // The seat moves: now the admin may and the owner of the workspace may not. A paused schedule is no way around it.
      expect((await change(owner, 0, ["revoke", owner], ["assign", a])).body).toMatchObject({ result: "applied" });
      expect(await allow(owner)).toMatchObject(noSeat);
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { enabled: false } });
      expect(await allow(owner)).toMatchObject(noSeat);
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { enabled: true } });
      expect((await allow(a)).status).toBe(200);
      expect(await nextRun()).toBe(a.id);

      expect((await change(owner, 1, ["revoke", a], ["assign", b])).body).toMatchObject({ result: "applied" });
      expect((await allow(b)).status).toBe(403); // a seat makes nobody an admin
      expect((await allow(a, null)).status).toBe(200);
      expect((await pipeline()).config).toEqual({});
    });

    it.each(["owner", "a", "b"] as const)("a step that runs on the computer of %s (owner, admin, member) waits for a seat at the next run", async who => {
      const { seed, owner, c, nextRun, session, pipeline, bindSchedule, ...others } = await scheduled();
      const person = { owner, a: others.a, b: others.b }[who];
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: {
        steps: [{ name: "write", agentRole: "writer", order: 0, config: { executionHost: "computer" } }] } });
      const save = async () => bindSchedule({ tenantId: seed.tenantId, userId: person.id }, await pipeline(), "save");
      vi.stubEnv("TEAM_SEATS", "");
      await save();
      expect(await nextRun()).toBe(person.id);
      vi.stubEnv("TEAM_SEATS", "true");
      // Until the first change everybody is in line for the one seat: leave only the fourth person in it.
      expect((await change(owner, 0, ["revoke", owner], ["revoke", others.a], ["revoke", others.b])).body).toMatchObject({ result: "applied" });
      expect(await nextRun()).toBeNull();
      expect((await change(owner, 1, ["revoke", c], ["assign", person])).body).toMatchObject({ result: "applied" });
      await save();
      expect((await session())?.ownerId).toBe(person.id);
      expect(await nextRun()).toBe(person.id);
    });

    it("a permission from before of somebody without a seat does not count at the next run, and does not come back by itself", async () => {
      const { seed, owner, a, allow, nextRun, session, pipeline, bindSchedule } = await scheduled();
      vi.stubEnv("TEAM_SEATS", "");
      expect((await allow(a)).status).toBe(200);
      const before = (await session())!;
      expect(before.ownerId).toBe(a.id);
      expect(await nextRun()).toBe(a.id);
      vi.stubEnv("TEAM_SEATS", "true");
      expect(await nextRun()).toBeNull();
      expect(await session()).toBeNull();
      expect((await db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, action: "schedule_session.close", resourceId: before.id } })).details)
        .toMatchObject({ reason: "owner_without_seat" });
      // Nothing that binds a schedule takes them back in either.
      for (const act of ["save", "keep", "allow"] as const) await bindSchedule({ tenantId: seed.tenantId, userId: a.id }, await pipeline(), act);
      expect(await session()).toBeNull();
      expect((await change(owner, 0, ["revoke", owner], ["assign", a])).body).toMatchObject({ result: "applied" });
      expect(await nextRun()).toBeNull();
      expect((await allow(a)).status).toBe(200);
      expect(await nextRun()).toBe(a.id);
    });
  });

  it("while a payment fails nobody buys more seats", async () => {
    const { seed, owner } = await team();
    await link(seed);
    await stripeSays(seed, 4, 100);
    await stripeSays(seed, 4, 50, "past_due");
    expect((await seats(owner)).state).toBe("team-grace");
    expect((await call(owner, "POST", "/billing/seats/quantity", { quantity: 9, expectedQuantity: 4 })).body.code).toBe("SEATS_NO_TERM");
    expect(stripe.updates).toEqual([]);
  });

  it("a claim that reaches Apple after its release is given back", async () => {
    const { owner, a } = await team();
    apple.seats = 4;
    apple.slow = new Promise<void>((go) => { apple.go = go; });
    const buying = call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
    await vi.waitFor(() => expect(apple.waiting).toBe(1), { timeout: 10_000 });
    apple.slow = null;
    expect((await change(owner, 0, ["revoke", a])).status).toBe(200);
    apple.go();
    await buying;
    // Two members are left beside the buyer; nothing of the late claim remains.
    await call(owner, "POST", "/billing/seats/refresh");
    expect(apple.claims.size).toBe(2);
    expect((await call(owner, "POST", "/billing/seats/refresh")).body.store).toBe("none");
  });

  it("nothing is sold beside a paid plan our ledger has no row of", async () => {
    const { seed, owner } = await team();
    const { tenantId } = seed;
    const plan = (data: { plan?: "PRO" | "BUSINESS" | "FREE" | "MANUAL_REVIEW"; legacyPlan?: string | null; stripeSubscriptionId?: string | null }) => db.tenant.update({ where: { id: tenantId }, data });
    const sale = async () => [(await seats(owner)).unrecordedPlan, (await call(owner, "POST", "/billing/checkout", { plan: "TEAM" })).status];
    for (const name of ["PRO", "BUSINESS"] as const) {
      await plan({ plan: name });
      expect(await sale()).toEqual([true, 409]);
    }
    // The change of plans moved old free workspaces to the same value as old paid ones.
    await plan({ plan: "MANUAL_REVIEW", legacyPlan: "ENTERPRISE" });
    expect(await sale()).toEqual([true, 409]);
    for (const legacyPlan of ["FREE", null]) {
      await plan({ legacyPlan });
      expect(await sale()).toEqual([false, 200]);
    }
    // An id Stripe proves to be of nothing that runs stands in nobody's way, here and on the phone.
    await plan({ plan: "FREE", stripeSubscriptionId: `sub_${randomUUID()}` });
    expect(await sale()).toEqual([false, 200]);
    for (const [status, answer] of [["canceled", [false, 200]], ["active", [true, 409]], ["unpaid", [true, 409]]] as const) {
      stripe.subscription = { id: "sub_x", status };
      expect(await sale()).toEqual(answer);
    }
    stripe.subscription = null;
    // Not proven, so nothing is sold. Asking again helps only where Stripe did not answer.
    for (const [state, status] of [["unread", 503], ["unknown", 409]] as const) {
      stripe.said = { state };
      expect(await sale()).toEqual([true, status]);
    }
    stripe.said = null;
    await plan({ stripeSubscriptionId: null });
    const mobile = await db.mobileSubscription.create({ data: { tenantId, provider: "google", productId: "p", originalTransactionId: googleId(), status: "active",
      planTier: "INDIVIDUAL", startedAt: new Date(), expiresAt: new Date(Date.now() + DAY) } });
    expect(await sale()).toEqual([true, 409]);
    await db.mobileSubscription.update({ where: { id: mobile.id }, data: { expiresAt: new Date(Date.now() - DAY) } });
    // It may just have renewed; cancelled, it is over.
    expect(await sale()).toEqual([false, 409]);
    await db.mobileSubscription.update({ where: { id: mobile.id }, data: { autoRenew: false } });
    expect(await sale()).toEqual([false, 200]);
    await db.mobileSubscription.update({ where: { id: mobile.id }, data: { status: "in_grace_period" } });
    expect(await sale()).toEqual([true, 409]);
  });

  it("a store's test purchase gives no Team, except in a named workspace", async () => {
    const { seed, owner, c } = await team();
    apple.environment = "Sandbox";
    const verify = (p: Person) => call(p, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" });
    expect(await verify(owner)).toMatchObject({ status: 422, body: { code: "TEAM_TEST_PURCHASE" } });
    expect(await db.mobileSubscription.count({ where: { tenantId: seed.tenantId } })).toBe(0);
    expect(await db.entitlementEvent.count({ where: { tenantId: seed.tenantId } })).toBe(0);

    // Accepted while the switch was off: with it on, neither the rows nor a new notification give Team.
    vi.stubEnv("TEAM_SEATS", "");
    expect((await verify(owner)).body.outcome).toBe("granted");
    vi.stubEnv("TEAM_SEATS", "true");
    expect(await seats(owner)).toMatchObject({ state: "not-team", unrecordedPlan: false });
    expect((await call(null, "POST", "/billing/iap/apple/notify", { signedPayload: jws({ notificationType: "DID_RENEW", notificationUUID: randomUUID(), signedDate: Date.now() + 1000,
      data: { bundleId: process.env.APPLE_BUNDLE_ID, environment: "Sandbox", signedTransactionInfo: jws(appleTx()), signedRenewalInfo: jws({ autoRenewStatus: 1 }) } }) })).status).toBe(200);
    expect((await seats(owner)).state).toBe("not-team");
    expect([await rows(seed.tenantId), apple.requests.length]).toEqual([0, 0]);
    expect((await call(owner, "GET", "/billing/iap/entitlement")).body.effectiveTier).not.toBe("TEAM");

    vi.stubEnv("TEAM_SEATS_REVIEW_TENANTS", seed.tenantId);
    expect((await verify(owner)).body).toMatchObject({ outcome: "granted", effectiveTier: "TEAM" });
    expect(await seats(owner)).toMatchObject({ state: "team-active", capacity: 3 });
    expect(await start(seed, c)).toBe("403 SEAT_REQUIRED");
  });

  it("another workspace sees and changes nothing", async () => {
    const mine = await team();
    const other = await team();
    await link(mine.seed);
    await stripeSays(mine.seed, 1, 100);
    expect(await seats(other.owner)).toMatchObject({ state: "not-team", capacity: null, revision: 0 });
    expect((await change(mine.owner, 0, ["assign", other.a])).body.code).toBe("SEATS_NOT_A_MEMBER");
    expect(await start(other.seed, other.c)).toBe("may start");
  });

  it("switched off: no route, no row, no check, and a purchase works as before", async () => {
    vi.stubEnv("TEAM_SEATS", "");
    const { seed, owner, a, c } = await team();
    await link(seed);
    await stripeSays(seed, 1, 100);
    for (const [method, path] of [["GET", ""], ["POST", ""], ["POST", "/quantity"], ["POST", "/refresh"]] as const) {
      expect((await call(owner, method, `/billing/seats${path}`, method === "POST" ? {} : undefined)).status).toBe(404);
    }
    expect((await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: "com.braavolabs.team.monthly" })).body.outcome).toBe("granted");
    expect(await start(seed, c)).toBe("may start");
    expect((await call(a, "DELETE", "/users/me", { confirm: "DELETE" })).status).toBe(200);
    // Two plans at once are never sold, seats or not.
    expect(await call(owner, "POST", "/billing/checkout", { plan: "TEAM" })).toMatchObject({ status: 409, body: { code: "PLAN_ALREADY_PAID" } });
    expect(stripe.checkout).toEqual([]);
    const free = await team();
    stripe.subscription = null;
    await db.tenant.update({ where: { id: free.seed.tenantId }, data: { plan: "FREE" } });
    expect((await call(free.a, "DELETE", "/users/me", { confirm: "DELETE" })).status).toBe(200);
    expect((await call(free.owner, "POST", "/billing/checkout", { plan: "TEAM" })).status).toBe(200);
    expect(stripe.checkout).toEqual([3]);
    expect([await rows(seed.tenantId), apple.requests.length]).toEqual([0, 0]);
  });

  it("switched off: Restore in grace names the end of the grace, and a plan changed in the App Store is the one read next", async () => {
    vi.stubEnv("TEAM_SEATS", "");
    const { seed, owner } = await team();
    apple.product = "com.braavolabs.individual.monthly";
    apple.graceEnds = Date.now() + 5 * DAY;
    const restored = await call(owner, "POST", "/billing/iap/verify", { provider: "apple", receipt: apple.chain, productId: apple.product });
    expect(restored.body).toMatchObject({ outcome: "granted", providerStatus: "in_grace_period", expiresAt: new Date(apple.graceEnds).toISOString() });

    apple.graceEnds = 0;
    apple.product = "com.braavolabs.team.monthly";
    expect((await call(null, "POST", "/billing/iap/apple/notify", { signedPayload: jws({ notificationType: "DID_CHANGE_RENEWAL_PREF", subtype: "UPGRADE", notificationUUID: randomUUID(), signedDate: Date.now(),
      data: { bundleId: process.env.APPLE_BUNDLE_ID, environment: "Production", signedTransactionInfo: jws(appleTx()), signedRenewalInfo: jws({ autoRenewStatus: 1 }) } }) })).status).toBe(200);
    expect(await db.mobileSubscription.findFirst({ where: { tenantId: seed.tenantId }, select: { productId: true } })).toEqual({ productId: "com.braavolabs.team.monthly" });
  });
});
