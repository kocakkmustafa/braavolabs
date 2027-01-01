/**
 * Whose a store purchase is (modules/billing/iap/purchase-account.ts, IAP_ACCOUNT_TOKEN_CHECK). Real routes and
 * PostgreSQL (owner and aicos_app). Google and Apple are fakes behind `fetch` with invented answers; no provider is called.
 */
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, changeSchema, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const DAY = 86_400_000;
const PRODUCT = "com.braavolabs.individual.monthly";
const APP = "com.example.plan";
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
type Person = { tenantId: string; userId: string };
/** Written out here once more, the way the phone app makes it, so that a change of either side shows. */
const tokenOf = ({ tenantId, userId }: Person) => {
  const h = createHash("sha256").update(`braavo.purchase-account.v1\n${tenantId}\n${userId}`).digest("hex");
  const at = (i: number, or: number, and: number) => ((parseInt(h.slice(i, i + 2), 16) & and) | or).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${at(12, 0x80, 0x0f)}${h.slice(14, 16)}-${at(16, 0x80, 0x3f)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
};

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("a store purchase and the account it carries (Postgres)", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  /** What the store says about a purchase. */
  interface Said { state: "active" | "grace" | "expired" | "refunded"; ends: number; token?: unknown; replaced?: string; productId?: string }
  const store = new Map<string, Said>();
  let acknowledged: string[] = [];
  const signed = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${"A".repeat(86)}`;
  const transaction = (id: string, s: Said) => ({
    originalTransactionId: id, bundleId: APP, productId: s.productId ?? PRODUCT, environment: "Production", originalPurchaseDate: Date.now() - 90 * DAY,
    expiresDate: s.ends, ...(s.token === undefined ? {} : { appAccountToken: typeof s.token === "string" ? s.token.toUpperCase() : s.token }),
  });
  const renewal = (id: string, s: Said) => ({ originalTransactionId: id, productId: s.productId ?? PRODUCT, environment: "Production", autoRenewStatus: 1, ...(s.state === "grace" ? { gracePeriodExpiresDate: Date.now() + 5 * DAY } : {}) });
  function answer(url: string, init?: RequestInit): Response {
    if (url.startsWith("https://api.storekit")) {
      const id = decodeURIComponent(url.split("/subscriptions/")[1] ?? "");
      const s = store.get(id);
      if (!s || url.includes("sandbox")) return new Response("{}", { status: 404 });
      return Response.json({ data: [{ subscriptionGroupIdentifier: "g", lastTransactions: [{
        originalTransactionId: id, status: { active: 1, expired: 2, grace: 4, refunded: 5 }[s.state],
        signedTransactionInfo: signed(transaction(id, s)), signedRenewalInfo: signed(renewal(id, s)),
      }] }] });
    }
    const purchase = decodeURIComponent(url.split("/tokens/")[1] ?? "");
    if (init?.method === "POST") { acknowledged.push(purchase.replace(/:acknowledge$/, "")); return new Response("{}"); }
    const s = store.get(purchase);
    if (!s) return new Response("{}", { status: 410 });
    return Response.json({
      subscriptionState: `SUBSCRIPTION_STATE_${{ active: "ACTIVE", grace: "IN_GRACE_PERIOD", expired: "EXPIRED", refunded: "EXPIRED" }[s.state]}`,
      startTime: new Date(Date.now() - DAY).toISOString(), acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
      lineItems: [{ productId: s.productId ?? PRODUCT, expiryTime: new Date(s.ends).toISOString(), autoRenewingPlan: { autoRenewEnabled: true } }],
      ...(s.replaced ? { linkedPurchaseToken: s.replaced } : {}),
      ...(s.token === undefined ? {} : { externalAccountIdentifiers: { obfuscatedExternalAccountId: s.token } }),
    });
  }

  let server: Server;
  let base = "";
  let env: typeof import("../../config/env").env;
  let lib: {
    account: typeof import("../../modules/billing/iap/purchase-account"); sweeper: typeof import("../../modules/billing/iap/reverify-sweeper");
    restore: typeof import("../../modules/billing/iap/restore-owned"); context: typeof import("../../lib/tenant-context");
    mapping: typeof import("../../modules/billing/entitlement-mapping");
  };
  beforeAll(async () => {
    for (const [name, value] of Object.entries({
      REDIS_URL: process.env.TEST_REDIS_URL!, JWT_SECRET: randomUUID(), GOOGLE_PLAY_PACKAGE_NAME: APP, APPLE_BUNDLE_ID: APP, APPLE_KEY_ID: "K1", APPLE_ISSUER_ID: randomUUID(),
      GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify({ client_email: "x@example.invalid", private_key: randomUUID() })).toString("base64"),
      GOOGLE_PUBSUB_AUDIENCE: "https://example.invalid", GOOGLE_PUBSUB_SA_EMAIL: "push@example.invalid",
      APPLE_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    })) vi.stubEnv(name, value);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) =>
      /^https:\/\/(api\.storekit|androidpublisher)/.test(String(url)) ? answer(String(url), init) : real(url, init));
    ({ env } = await import("../../config/env"));
    lib = {
      account: await import("../../modules/billing/iap/purchase-account"), sweeper: await import("../../modules/billing/iap/reverify-sweeper"),
      restore: await import("../../modules/billing/iap/restore-owned"), context: await import("../../lib/tenant-context"),
      mapping: await import("../../modules/billing/entitlement-mapping"),
    };
    const { iapRouter } = await import("../../modules/billing/iap/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json(), iapRouter, errorHandler);
    await new Promise<void>((done) => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  beforeEach(async () => {
    // The notices of all these tests together would pass the number one address may send in a minute.
    await (await import("../../lib/redis")).redis.del("rl:iap:webhook:127.0.0.1");
    vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", "true"); env.IAP_DELIVERY_RELIABILITY_ENABLED = false; store.clear(); acknowledged = [];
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

  const post = async (path: string, body: object, bearer: string) => {
    const res = await fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  async function member(tenantId: string) {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    const session = jwt.sign({ userId, tenantId, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    return {
      tenantId, userId,
      handIn: (provider: Store, receipt: string, productId = PRODUCT) => post("/verify", { provider, receipt, productId }, session),
      decide: (caseId: string, body: object) => post(`/manual-reviews/${caseId}/decide`, body, session),
    };
  }
  async function workspace() {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "plan", slug: tenantId, plan: "FREE" } });
    return member(tenantId);
  }
  /** Everything the workspace has of store purchases. */
  const has = async ({ tenantId }: { tenantId: string }) => ({
    rows: await db.mobileSubscription.findMany({ where: { tenantId }, select: { status: true, expiresAt: true, autoRenew: true, productId: true } }),
    aliases: await db.googlePurchaseAlias.count({ where: { tenantId } }),
    events: (await db.entitlementEvent.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" }, select: { type: true } })).map(e => e.type),
  });
  const nothing = { rows: [], aliases: 0, events: [] };
  const plan = async ({ tenantId }: { tenantId: string }) => (await db.tenant.findUniqueOrThrow({ where: { id: tenantId } })).plan;
  const purchase = (s: Said) => { const id = randomBytes(12).toString("hex"); store.set(id, s); return id; };
  /** What the App Store sends about a purchase as it is now. Sent again it is the same notice. */
  const notice = (id: string, signedDate = Date.now()) => ({ signedPayload: signed({ notificationType: "DID_RENEW", notificationUUID: randomUUID(), signedDate,
    data: { bundleId: APP, environment: "Production", signedTransactionInfo: signed(transaction(id, store.get(id)!)), signedRenewalInfo: signed(renewal(id, store.get(id)!)) } }) });
  const deliver = (sent: object) => post("/apple/notify", sent, "push");
  /** The store reports on a purchase as it is now. */
  const report = (provider: Store, id: string) => provider === "google"
    ? post("/google/notify", { message: { messageId: randomUUID(), publishTime: new Date().toISOString(), data: Buffer.from(JSON.stringify({ packageName: APP, subscriptionNotification: { notificationType: 2, purchaseToken: id } })).toString("base64") } }, "push")
    : deliver(notice(id));
  /** While `work` runs, the database refuses to write one table for this workspace. */
  async function cut<T>({ tenantId }: Person, table: "entitlement_events" | "tenants" | "activity_log", work: () => Promise<T>): Promise<T> {
    const name = `cut_${tenantId.replaceAll("-", "")}`;
    await changeSchema(db, `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cut'; END $$`,
      `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (NEW.${table === "tenants" ? "id" : "tenant_id"} = '${tenantId}') EXECUTE FUNCTION ${name}()`);
    try { return await work(); } finally { await changeSchema(db, `DROP FUNCTION ${name}() CASCADE`); }
  }
  /** The paid time on our side is over, as if it had passed. */
  const timePasses = ({ tenantId }: { tenantId: string }, status = "active") => db.mobileSubscription.updateMany({ where: { tenantId }, data: { status, expiresAt: new Date(Date.now() - DAY), lastVerifiedAt: new Date(Date.now() - DAY) } });
  const soon = () => Date.now() + 20 * DAY;
  const later = () => Date.now() + 50 * DAY;

  it("the token is the one the phone app makes", () => {
    expect(lib.account.purchaseAccountToken("t-anna", "anna")).toBe("ace2933c-7add-841c-9d9e-fa7822d1957c");
    const anna = { tenantId: randomUUID(), userId: randomUUID() };
    expect(lib.account.purchaseAccountToken(anna.tenantId, anna.userId)).toBe(tokenOf(anna));
  });

  describe.each(["apple", "google"] as const)("%s", (provider) => {
    it.each([["no token", undefined], ["an empty one", ""], ["something that is no text", 7]])("a purchase with %s goes on as before", async (_what, token) => {
      const anna = await workspace();
      const id = purchase({ state: "active", ends: soon(), token });
      expect(await anna.handIn(provider, id)).toMatchObject({ status: 200, body: { outcome: "granted", effectiveTier: "INDIVIDUAL" } });
      const ends = later();
      store.set(id, { state: "active", ends, token });
      expect(await report(provider, id)).toMatchObject({ status: 200, body: { ok: true } });
      expect((await has(anna)).rows).toMatchObject([{ status: "active", expiresAt: new Date(ends) }]);
    });

    it("the buyer hands it in and it renews", async () => {
      const anna = await workspace();
      const id = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
      expect(await anna.handIn(provider, id)).toMatchObject({ status: 200, body: { outcome: "granted", effectiveTier: "INDIVIDUAL" } });
      const ends = later();
      store.set(id, { state: "active", ends, token: tokenOf(anna) });
      expect(await report(provider, id)).toMatchObject({ status: 200, body: { ok: true } });
      expect((await has(anna)).rows).toMatchObject([{ status: "active", expiresAt: new Date(ends) }]);
    });

    it("nobody else hands it in, and it stays free for the buyer", async () => {
      const [anna, ben] = [await workspace(), await workspace()];
      const colleague = await member(anna.tenantId);
      for (const state of ["active", "expired"] as const) {
        const id = purchase({ state, ends: state === "active" ? soon() : Date.now() - DAY, token: tokenOf(anna) });
        for (const other of [ben, colleague]) {
          expect(await other.handIn(provider, id)).toMatchObject({ status: 409, body: { code: "IAP_OTHER_ACCOUNT" } });
        }
      }
      const foreign = purchase({ state: "active", ends: soon(), token: "somebody" });
      expect(await anna.handIn(provider, foreign)).toMatchObject({ status: 409, body: { code: "IAP_OTHER_ACCOUNT" } });
      expect([await has(anna), await has(ben)]).toEqual([nothing, nothing]);
      expect(await db.activityLog.count({ where: { tenantId: { in: [anna.tenantId, ben.tenantId] } } })).toBe(0);
      expect(acknowledged).toEqual([]);
      const id = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
      expect((await ben.handIn(provider, id)).status).toBe(409);
      expect(await anna.handIn(provider, id)).toMatchObject({ status: 200, body: { outcome: "granted" } });
      expect(acknowledged).toEqual(provider === "google" ? [id] : []);
      expect([await plan(anna), await plan(ben)]).toEqual(["INDIVIDUAL", "FREE"]);
    });

    it("with the switch off the token says nothing", async () => {
      vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", "false");
      const [anna, ben] = [await workspace(), await workspace()];
      const id = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
      expect(await ben.handIn(provider, id)).toMatchObject({ status: 200, body: { outcome: "granted" } });
      const ends = later();
      store.set(id, { state: "active", ends, token: tokenOf(anna) });
      expect(await report(provider, id)).toMatchObject({ status: 200, body: { ok: true } });
      expect((await has(ben)).rows).toMatchObject([{ status: "active", expiresAt: new Date(ends) }]);
      expect(await anna.handIn(provider, id)).toMatchObject({ status: 409, body: { code: "IAP_OTHER_ACCOUNT" } });
    });

    it("a workspace keeps what it pays for when the buyer has left", async () => {
      const anna = await workspace();
      await member(anna.tenantId);
      const id = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
      await anna.handIn(provider, id);
      await db.user.delete({ where: { id: anna.userId, tenantId: anna.tenantId } });
      const ends = later();
      store.set(id, { state: "active", ends, token: tokenOf(anna) });
      expect(await report(provider, id)).toMatchObject({ status: 200, body: { ok: true } });
      expect((await has(anna)).rows).toMatchObject([{ status: "active", expiresAt: new Date(ends) }]);
    });

    it.each([false, true])("what somebody else bought in the same store account extends nothing here (kept deliveries: %s)", async (reliable) => {
      env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable;
      const [anna, ben] = [await workspace(), await workspace()];
      const first = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
      await anna.handIn(provider, first);
      const before = await has(anna);
      // The App Store goes on in the same chain, Google gives a new purchase that names the one before.
      let next = first;
      if (provider === "google") next = purchase({ state: "active", ends: later(), token: tokenOf(ben), replaced: first });
      else store.set(first, { state: "active", ends: later(), token: tokenOf(ben) });
      expect(await report(provider, next)).toMatchObject({ status: 200, body: reliable ? { disposition: "poisoned" } : { ok: false } });
      expect([await has(anna), await has(ben)]).toEqual([before, nothing]);
      // The chain is Anna's, as before.
      expect(await ben.handIn(provider, next)).toMatchObject({ status: 409, body: { code: "IAP_OTHER_ACCOUNT" } });
      expect([await has(anna), await has(ben)]).toEqual([before, nothing]);
    });

    it.each(["expired", "refunded"] as const)("an end is taken whoever the purchase names: %s", async (state) => {
      const [anna, ben] = [await workspace(), await workspace()];
      const id = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
      await anna.handIn(provider, id);
      store.set(id, { state, ends: Date.now() - 1000, token: tokenOf(ben) });
      expect(await report(provider, id)).toMatchObject({ status: 200, body: { ok: true } });
      expect((await has(anna)).events).toEqual(["purchase", "revoke"]);
      expect(await plan(anna)).toBe("MANUAL_REVIEW");
    });

    it("decides nothing while no member can be read", async () => {
      const anna = await workspace();
      const id = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
      await anna.handIn(provider, id);
      const before = await has(anna);
      await db.user.delete({ where: { id: anna.userId, tenantId: anna.tenantId } });
      store.set(id, { state: "active", ends: later(), token: "somebody" });
      expect((await report(provider, id)).status).toBe(503);
      expect(await has(anna)).toEqual(before);
    });

    it("a review by hand gives no plan for a purchase of somebody else", async () => {
      const old = "com.braavolabs.business.monthly";
      const [anna, ben] = [await workspace(), await workspace()];
      const id = purchase({ state: "active", ends: soon(), token: tokenOf(anna), productId: old });
      const { body } = await anna.handIn(provider, id, old);
      expect(body).toMatchObject({ outcome: "manual_review" });
      const decision = { state: "approved_mapping", targetTier: "INDIVIDUAL", reason: "seen by hand", receipt: id };
      const manager = await member(anna.tenantId);
      store.set(id, { ...store.get(id)!, token: tokenOf(ben) });
      expect((await manager.decide(body.reviewCaseId, decision)).status).toBe(409);
      expect((await has(anna)).events).toEqual([]);
      store.set(id, { ...store.get(id)!, token: tokenOf(anna) });
      expect(await manager.decide(body.reviewCaseId, decision)).toMatchObject({ status: 200, body: { effectiveTier: "INDIVIDUAL" } });
    });
  });

  describe("an App Store chain that goes on for somebody else", () => {
    async function goesOn(status = "active") {
      const [anna, ben] = [await workspace(), await workspace()];
      const id = String(BigInt(`0x${randomBytes(8).toString("hex")}`));
      store.set(id, { state: status === "active" ? "active" : "grace", ends: status === "active" ? soon() : Date.now() - DAY, token: tokenOf(anna) });
      expect(await anna.handIn("apple", id)).toMatchObject({ body: { outcome: "granted" } });
      await timePasses(anna, status);
      store.set(id, { state: "active", ends: later(), token: tokenOf(ben), productId: PRODUCT });
      const sweep = () => lib.context.runWithoutTenant("test:purchase-account", () => lib.sweeper.sweepIapReverify({
        enabled: true, dryRun: false, configured: true, tenantId: anna.tenantId, claim: async () => true, pause: async () => undefined }));
      return { anna, ben, id, sweep };
    }
    const closed = [{ status: "expired", autoRenew: false }];

    it.each(["active", "in_grace_period"])("the paid time that is over is closed by the notice, once: %s", async (status) => {
      const { anna, id } = await goesOn(status);
      const { rows: [{ expiresAt }] } = await has(anna);
      store.set(id, { ...store.get(id)!, productId: "com.braavolabs.team.monthly" });
      expect(await report("apple", id)).toMatchObject({ status: 200, body: { ok: true } });
      const after = await has(anna);
      expect(after.rows).toMatchObject([{ status: "expired", autoRenew: false, expiresAt, productId: PRODUCT }]);
      expect(after.events.at(-1)).toBe("revoke");
      expect(await plan(anna)).toBe("MANUAL_REVIEW");
      expect(await report("apple", id)).toMatchObject({ status: 200, body: { ok: false } });
      expect(await has(anna)).toEqual(after);
    });

    describe.each([false, true])("a notice that is cut short (kept deliveries: %s)", (reliable) => {
      beforeEach(() => { env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable; });
      const taken = { status: 200, body: reliable ? { disposition: "processed" } : { ok: true } };
      const refused = { status: 200, body: reliable ? { disposition: "poisoned" } : { ok: false } };
      const told = ({ tenantId }: Person) => db.activityLog.count({ where: { tenantId, action: "billing.iap.notification" } });

      it.each(["entitlement_events", "tenants", "activity_log"] as const)("is finished when it comes again: %s", async (table) => {
        const { anna, id } = await goesOn("in_grace_period");
        const sent = notice(id);
        expect((await cut(anna, table, () => deliver(sent))).status).toBe(503);
        expect(await deliver(sent)).toMatchObject(taken);
        const after = await has(anna);
        expect(after).toMatchObject({ rows: closed, events: ["grace", "revoke"] });
        expect([await plan(anna), await told(anna)]).toEqual(["MANUAL_REVIEW", 1]);
        expect(await report("apple", id)).toMatchObject(refused);
        expect([await has(anna), await told(anna)]).toEqual([after, 1]);
      });

      it("or by the next one, and then it has nothing left to do", async () => {
        const { anna, id } = await goesOn("in_grace_period");
        const sent = notice(id);
        expect((await cut(anna, "entitlement_events", () => deliver(sent))).status).toBe(503);
        expect(await report("apple", id)).toMatchObject(taken);
        const after = await has(anna);
        expect(after).toMatchObject({ rows: closed, events: ["grace", "revoke"] });
        expect(await plan(anna)).toBe("MANUAL_REVIEW");
        expect(await deliver(sent)).toMatchObject(refused);
        expect(await has(anna)).toEqual(after);
      });

      it.each(["first", "last"])("also when it told of the own end and the chain went on before it came again: it comes %s", async (order) => {
        const { anna, ben, id } = await goesOn("in_grace_period");
        store.set(id, { state: "refunded", ends: Date.now() - DAY, token: tokenOf(anna) });
        const own = notice(id);
        expect((await cut(anna, "entitlement_events", () => deliver(own))).status).toBe(503);
        store.set(id, { state: "active", ends: later(), token: tokenOf(ben) });
        const next = notice(id);
        const [one, two] = order === "first" ? [own, next] : [next, own];
        expect(await deliver(one!)).toMatchObject(taken);
        const after = await has(anna);
        expect(after).toMatchObject({ rows: [{ status: "revoked", autoRenew: false }], events: ["grace", "revoke"] });
        expect(await plan(anna)).toBe("MANUAL_REVIEW");
        expect(await deliver(two!)).toMatchObject(refused);
        expect(await has(anna)).toEqual(after);
      });

      it("also when it had recorded the own grace time before", async () => {
        const { anna, ben, id } = await goesOn("in_grace_period");
        store.set(id, { state: "grace", ends: Date.now() - DAY, token: tokenOf(anna) });
        const own = notice(id, Date.now() - 1000);
        expect((await cut(anna, "activity_log", () => deliver(own))).status).toBe(503);
        await timePasses(anna, "in_grace_period");
        store.set(id, { state: "active", ends: later(), token: tokenOf(ben) });
        expect(await deliver(own)).toMatchObject(taken);
        expect((await has(anna)).rows).toMatchObject(closed);
        expect(await plan(anna)).toBe("MANUAL_REVIEW");
      });
    });

    it("a notice that was long on its way ends what was recorded after it was sent", async () => {
      const { anna, id } = await goesOn("in_grace_period");
      expect(await deliver(notice(id, Date.now() - 2 * DAY))).toMatchObject({ body: { ok: true } });
      expect(await plan(anna)).toBe("MANUAL_REVIEW");
    });

    it.each([false, true])("never over a purchase the buyer hands in at that moment, and the notice is not taken for one of an unknown purchase (kept deliveries: %s)", async (reliable) => {
      env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable;
      const bound = env.RLS_BIND_SYSTEM_SCOPE;
      const { anna, id } = await goesOn();
      const mine = new Date(later());
      const sent = notice(id);
      let said: ReturnType<typeof report>;
      env.RLS_BIND_SYSTEM_SCOPE = true;
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM mobile_subscriptions WHERE tenant_id = ${anna.tenantId} FOR UPDATE`;
        said = deliver(sent);
        await vi.waitFor(async () => {
          const [{ waiting }] = await db.$queryRaw<[{ waiting: boolean }]>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%UPDATE%mobile_subscriptions%') AS waiting`;
          expect(waiting).toBe(true);
        }, { timeout: 10_000, interval: 50 });
        await tx.mobileSubscription.updateMany({ where: { tenantId: anna.tenantId }, data: { status: "active", expiresAt: mine } });
      }, { timeout: 20_000 });
      expect((await said!.finally(() => { env.RLS_BIND_SYSTEM_SCOPE = bound; })).status).toBe(503);
      // Only its own delivery: other suites send theirs into the same database at the same time.
      const { notificationUUID } = JSON.parse(Buffer.from(sent.signedPayload.split(".")[1]!, "base64url").toString());
      expect(await db.iapWebhookDelivery.findMany({ where: { provider: "apple", deliveryId: notificationUUID }, select: { status: true, failureCode: true } }))
        .toEqual(reliable ? [{ status: "RETRYABLE", failureCode: "APPLE_PERSISTENCE_FAILED" }] : []);
      expect(await has(anna)).toMatchObject({ rows: [{ status: "active", expiresAt: mine, autoRenew: true }], events: ["purchase"] });
    });

    it.each(["active", "in_grace_period"])("and by the check that runs by the clock: %s", async (status) => {
      const { anna, sweep } = await goesOn(status);
      expect(await sweep()).toMatchObject({ closed: 1, updated: 0 });
      const after = await has(anna);
      expect(after.rows).toMatchObject(closed);
      expect(await sweep()).toMatchObject({ recovered: 0, closed: 0, updated: 0 });
      expect(await has(anna)).toEqual(after);
    });

    it("that check still renews the buyer's own purchase", async () => {
      const { anna, id, sweep } = await goesOn();
      store.set(id, { state: "active", ends: later(), token: tokenOf(anna) });
      expect(await sweep()).toMatchObject({ closed: 0, updated: 1 });
      expect((await has(anna)).rows).toMatchObject([{ status: "active", autoRenew: true }]);
    });

    it("the quiet restore brings back only the own one", async () => {
      const { anna, id } = await goesOn();
      const restore = () => lib.context.runWithTenant(anna.tenantId, () => lib.restore.restoreOwnedApple(anna.tenantId, anna.userId, { originalTransactionId: id, productId: PRODUCT }));
      const before = await has(anna);
      expect(await restore()).toBe(false);
      expect(await has(anna)).toEqual(before);
      store.set(id, { state: "active", ends: later(), token: tokenOf(anna) });
      expect(await restore()).toBe(true);
    });
  });

  it("Google: what counts is who bought what runs now, not who bought what it replaced", async () => {
    const [anna, ben] = [await workspace(), await workspace()];
    const first = purchase({ state: "expired", ends: Date.now() - DAY, token: tokenOf(ben) });
    const next = purchase({ state: "active", ends: soon(), token: tokenOf(anna), replaced: first });
    expect(await anna.handIn("google", next)).toMatchObject({ status: 200, body: { outcome: "granted" } });
    expect(await report("google", next)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("Google: the end of the own purchase still arrives after somebody else's replaced it", async () => {
    const [anna, ben] = [await workspace(), await workspace()];
    const first = purchase({ state: "active", ends: soon(), token: tokenOf(anna) });
    await anna.handIn("google", first);
    await report("google", purchase({ state: "active", ends: later(), token: tokenOf(ben), replaced: first }));
    store.set(first, { state: "expired", ends: Date.now() - 1000, token: tokenOf(anna) });
    expect(await report("google", first)).toMatchObject({ status: 200, body: { ok: true } });
    expect((await has(anna)).rows).toMatchObject([{ status: "expired" }]);
    expect(await plan(anna)).toBe("MANUAL_REVIEW");
  });
});
