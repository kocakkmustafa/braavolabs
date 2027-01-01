/**
 * An App Store chain that went on for another workspace: what a refund, a refund that is taken back and the end of the
 * other purchase do to the paid time of the first buyer (IAP_ACCOUNT_TOKEN_CHECK). Real routes and PostgreSQL (owner and
 * aicos_app); the App Store is a fake behind `fetch` with invented answers, no provider is called.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, changeSchema, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const DAY = 86_400_000;
const SMALL = "com.braavolabs.individual.monthly";
const TEAM = "com.braavolabs.team.monthly";
const APP = "com.example.plan";
const apple = vi.hoisted(() => ({ forged: false }));
vi.mock("../../modules/billing/iap/jws", async (original) => ({
  ...await original<typeof import("../../modules/billing/iap/jws")>(),
  verifyAppleJws: async (jws: string) => {
    if (apple.forged) throw new Error("not signed by Apple");
    return JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString());
  },
}));

type Person = { tenantId: string; userId: string };
/** One payment in the store account. */
interface Payment { productId: string; ends: number; token?: string; refunded?: boolean; environment?: string; bundleId?: string; chain?: string }

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("the first buyer's paid time in a chain that goes on for somebody else (Postgres)", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  /** A chain: its payments, the last one is what the subscription answer names. */
  const store = new Map<string, { status: number; payments: Payment[]; history?: number | "forged"; sandbox?: boolean }>();
  let asked: URL[] = [];
  let pageSize = 20;
  const signed = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${"A".repeat(86)}`;
  const transaction = (id: string, p: Payment) => ({
    originalTransactionId: p.chain ?? id, bundleId: p.bundleId ?? APP, productId: p.productId, originalPurchaseDate: Date.now() - 90 * DAY, expiresDate: p.ends,
    environment: p.environment ?? (store.get(id)?.sandbox ? "Sandbox" : "Production"),
    ...(p.token ? { appAccountToken: p.token.toUpperCase() } : {}), ...(p.refunded ? { revocationDate: Date.now() - 1000, revocationReason: 0 } : {}),
  });
  const renewal = (id: string, p: Payment) => ({ originalTransactionId: id, productId: p.productId, environment: "Production", autoRenewStatus: 1 });
  function appleServer(url: URL): Response {
    asked.push(url);
    const [, kind, id] = /\/(subscriptions|history)\/([^/]+)$/.exec(url.pathname)!;
    const chain = store.get(id!);
    if (!chain || url.host.includes("sandbox") !== !!chain.sandbox) return new Response("{}", { status: 404 });
    if (kind === "history") {
      apple.forged = chain.history === "forged";
      if (typeof chain.history === "number") return new Response("{}", { status: chain.history });
      // Newest change first, the products that were asked for, a page at a time.
      const all = chain.payments.filter(p => p.productId === url.searchParams.get("productId")).reverse();
      const from = Number(url.searchParams.get("revision") ?? 0);
      return Response.json({ revision: String(from + pageSize), hasMore: from + pageSize < all.length, signedTransactions: all.slice(from, from + pageSize).map(p => signed(transaction(id!, p))) });
    }
    const last = chain.payments.at(-1)!;
    return Response.json({ data: [{ subscriptionGroupIdentifier: "g", lastTransactions: [{ originalTransactionId: id, status: chain.status,
      signedTransactionInfo: signed(transaction(id!, last)), signedRenewalInfo: signed(renewal(id!, last)) }] }] });
  }

  let server: Server;
  let base = "";
  let env: typeof import("../../config/env").env;
  let tokenOf: (who: Person) => string;
  let besidePlan: typeof import("../../modules/billing/iap/beside-plan").besidePlan;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let sweep: (tenantId: string) => ReturnType<typeof import("../../modules/billing/iap/reverify-sweeper").sweepIapReverify>;
  beforeAll(async () => {
    for (const [name, value] of Object.entries({
      REDIS_URL: process.env.TEST_REDIS_URL!, JWT_SECRET: randomUUID(), APPLE_BUNDLE_ID: APP, APPLE_KEY_ID: "K1", APPLE_ISSUER_ID: randomUUID(), APPLE_ASN_ACCEPTED_ENVIRONMENTS: "Production,Sandbox",
      APPLE_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    })) vi.stubEnv(name, value);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => String(url).startsWith("https://api.storekit") ? appleServer(new URL(url)) : real(url, init));
    ({ env } = await import("../../config/env"));
    const { purchaseAccountToken } = await import("../../modules/billing/iap/purchase-account");
    tokenOf = ({ tenantId, userId }) => purchaseAccountToken(tenantId, userId);
    const { sweepIapReverify } = await import("../../modules/billing/iap/reverify-sweeper");
    const { runWithoutTenant, ...context } = await import("../../lib/tenant-context");
    ({ runWithTenant } = context);
    ({ besidePlan } = await import("../../modules/billing/iap/beside-plan"));
    sweep = (tenantId) => runWithoutTenant("test:purchase-account", () => sweepIapReverify({
      enabled: true, dryRun: false, configured: true, tenantId, claim: async () => true, pause: async () => undefined }));
    const { iapRouter } = await import("../../modules/billing/iap/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json(), iapRouter, errorHandler);
    await new Promise<void>((done) => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  beforeEach(async () => {
    await (await import("../../lib/redis")).redis.del("rl:iap:webhook:127.0.0.1");
    vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", "true");
    vi.stubEnv("TEAM_SEATS", "");
    env.IAP_DELIVERY_RELIABILITY_ENABLED = false;
    store.clear(); apple.forged = false; asked = []; pageSize = 20;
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

  const post = async (path: string, body: object, bearer = "push") => {
    const res = await fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  async function workspace() {
    const [tenantId, userId] = [randomUUID(), randomUUID()];
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "plan", slug: tenantId, plan: "FREE" } });
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    const session = jwt.sign({ userId, tenantId, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    return { tenantId, userId, handIn: (receipt: string, productId: string) => post("/verify", { provider: "apple", receipt, productId }, session) };
  }
  const has = async ({ tenantId }: { tenantId: string }) => ({
    rows: await db.mobileSubscription.findMany({ where: { tenantId }, select: { status: true, expiresAt: true, autoRenew: true, productId: true } }),
    events: (await db.entitlementEvent.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" }, select: { type: true } })).map(e => e.type),
    plan: (await db.tenant.findUniqueOrThrow({ where: { id: tenantId } })).plan,
    told: await db.activityLog.count({ where: { tenantId, action: "billing.iap.notification" } }),
  });
  /** What the App Store sends about one payment. Sent again it is the same notice. */
  const notice = (id: string, notificationType: string, about: Payment) => ({ signedPayload: signed({ notificationType, notificationUUID: randomUUID(), signedDate: Date.now(),
    data: { bundleId: APP, environment: store.get(id)!.sandbox ? "Sandbox" : "Production", signedTransactionInfo: signed(transaction(id, about)), signedRenewalInfo: signed(renewal(id, about)) } }) });
  const deliver = (sent: object) => post("/apple/notify", sent);
  async function cut<T>({ tenantId }: Person, table: "entitlement_events" | "tenants" | "activity_log", work: () => Promise<T>): Promise<T> {
    const name = `cut_${tenantId.replaceAll("-", "")}`;
    await changeSchema(db, `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cut'; END $$`,
      `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (NEW.${table === "tenants" ? "id" : "tenant_id"} = '${tenantId}') EXECUTE FUNCTION ${name}()`);
    try { return await work(); } finally { await changeSchema(db, `DROP FUNCTION ${name}() CASCADE`); }
  }

  /** Anna's paid time runs for 20 more days; then the same store account buys for Ben. */
  async function goesOn({ product = SMALL, next = TEAM, named = true, sandbox = false }: { product?: string; next?: string; named?: boolean; sandbox?: boolean } = {}) {
    const [anna, ben] = [await workspace(), await workspace()];
    const id = String(BigInt(`0x${randomBytes(8).toString("hex")}`));
    const past: Payment = { productId: product, ends: Date.now() - 10 * DAY, token: tokenOf(anna) };
    const own: Payment = { productId: product, ends: Date.now() + 20 * DAY, ...(named ? { token: tokenOf(anna) } : {}) };
    const other: Payment = { productId: next, ends: Date.now() + 30 * DAY, token: tokenOf(ben) };
    const chain = { status: 1, payments: [past, own], sandbox } as { status: number; payments: Payment[]; history?: number | "forged"; sandbox: boolean };
    store.set(id, chain);
    expect(await anna.handIn(id, product)).toMatchObject({ body: { outcome: "granted" } });
    chain.payments.push(other);
    const before = await has(anna);
    expect(before).toMatchObject({ rows: [{ status: "active", expiresAt: new Date(own.ends), productId: product }], events: ["purchase"] });
    asked = [];
    return { anna, ben, id, chain, past, own, other, before };
  }
  type Scene = Awaited<ReturnType<typeof goesOn>>;
  const refund = ({ id, own }: Scene) => { own.refunded = true; return notice(id, "REFUND", own); };
  const over = ({ own }: Scene, product = SMALL) => [{ status: "revoked", autoRenew: false, expiresAt: new Date(own.ends), productId: product }];
  const histories = () => asked.filter(url => url.pathname.includes("/history/"));

  describe.each([false, true])("kept deliveries: %s", (reliable) => {
    beforeEach(() => { env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable; });
    const taken = { status: 200, body: reliable ? { disposition: "processed" } : { ok: true } };
    const refused = { status: 200, body: reliable ? { disposition: "poisoned" } : { ok: false } };

    it.each([
      ["another product", {}], ["the same product", { next: SMALL }], ["a payment that names nobody", { named: false }], ["a test purchase", { sandbox: true }],
    ])("a refund ends the own paid time at once: %s", async (_what, kind) => {
      const s = await goesOn(kind);
      const sent = refund(s);
      expect(await deliver(sent)).toMatchObject(taken);
      const after = await has(s.anna);
      expect(after).toMatchObject({ rows: over(s), events: ["purchase", "revoke"], plan: "MANUAL_REVIEW", told: 1 });
      expect(await has(s.ben)).toMatchObject({ rows: [], events: [], plan: "FREE" });
      // Once: neither the same notice again nor what comes next in the chain changes it.
      await deliver(sent);
      await deliver(notice(s.id, "DID_RENEW", s.other));
      expect(await has(s.anna)).toEqual(after);
      const [url] = histories();
      expect(Object.fromEntries(url!.searchParams)).toEqual({ productType: "AUTO_RENEWABLE", productId: SMALL, sort: "DESCENDING" });
    });

    it.each(["entitlement_events", "tenants", "activity_log"] as const)("a refund that is cut short is finished when it comes again: %s", async (table) => {
      const s = await goesOn();
      const sent = refund(s);
      expect((await cut(s.anna, table, () => deliver(sent))).status).toBe(503);
      expect(await deliver(sent)).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: over(s), events: ["purchase", "revoke"], plan: "MANUAL_REVIEW", told: 1 });
    });

    it("also when the other purchase has ended meanwhile", async () => {
      const s = await goesOn();
      const sent = refund(s);
      expect((await cut(s.anna, "entitlement_events", () => deliver(sent))).status).toBe(503);
      s.chain.status = 2;
      s.other.ends = Date.now() - 1000;
      expect(await deliver(sent)).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: over(s), events: ["purchase", "revoke"], plan: "MANUAL_REVIEW" });
    });

    it("a refund of anything else leaves the own paid time alone", async () => {
      const s = await goesOn();
      s.past.refunded = true;
      expect(await deliver(notice(s.id, "REFUND", s.past))).toMatchObject(refused);
      // The notice says so, the history does not (any more).
      expect(await deliver(notice(s.id, "REFUND", { ...s.own, refunded: true }))).toMatchObject(refused);
      expect(histories()).toHaveLength(2);
      // What the other purchase does while it runs needs no history.
      expect(await deliver(notice(s.id, "DID_RENEW", s.other))).toMatchObject(refused);
      expect(histories()).toHaveLength(2);
      expect(await has(s.anna)).toEqual(s.before);
    });

    it.each([
      ["of another chain", { chain: "1" }], ["of another app", { bundleId: "com.example.other" }], ["of the test store", { environment: "Sandbox" }],
      ["with another end", { ends: Date.now() + 21 * DAY }], ["for somebody else", { token: "somebody" }],
    ])("a refunded payment %s in the history is not the own one", async (_what, change) => {
      const s = await goesOn();
      const sent = refund(s);
      Object.assign(s.own, change);
      expect(await deliver(sent)).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
    });

    it("seats bought later are payments of their own: the time ends when all are given back", async () => {
      const s = await goesOn({ product: TEAM, next: SMALL });
      const added: Payment = { ...s.own };
      s.chain.payments.splice(1, 0, added);
      expect(await deliver(refund(s))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
      added.refunded = true;
      expect(await deliver(notice(s.id, "REFUND", added))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: over(s, TEAM), plan: "MANUAL_REVIEW" });
    });

    it("the history is read page by page, and what was not read to its end decides nothing", async () => {
      const s = await goesOn();
      const sent = refund(s);
      const newer = (n: number) => Array.from({ length: n }, (_, i) => ({ productId: SMALL, ends: Date.now() + (40 + i) * DAY, token: "somebody" }));
      pageSize = 1;
      // The refunded payment is on the last page that is read, a seat of the same time that still pays behind it.
      s.chain.payments = [{ ...s.own, refunded: false }, s.own, ...newer(4), s.other];
      expect(await deliver(sent)).toMatchObject(refused);
      expect(histories().map(u => u.searchParams.get("revision"))).toEqual([null, "1", "2", "3", "4"]);
      expect(await has(s.anna)).toEqual(s.before);
      s.chain.payments.shift();
      expect(await deliver(notice(s.id, "REFUND", s.own))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: over(s) });
    });

    it("a store that does not answer, or whose answer is not signed, is asked again", async () => {
      const s = await goesOn();
      const sent = refund(s);
      for (const answer of [500, 429, "forged"] as const) {
        s.chain.history = answer;
        expect((await deliver(sent)).status).toBe(503);
      }
      s.chain.history = undefined;
      expect(await has(s.anna)).toEqual(s.before);
      apple.forged = false;
      expect(await deliver(sent)).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: over(s) });
    });

    it("a store that knows no history leaves everything as it is", async () => {
      const s = await goesOn();
      const sent = refund(s);
      s.chain.history = 404;
      expect(await deliver(sent)).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
    });

    it("a refund that is taken back gives the own paid time back, and no more", async () => {
      const s = await goesOn();
      const sent = refund(s);
      await deliver(sent);
      const closed = await has(s.anna);
      const reversed = notice(s.id, "REFUND_REVERSED", s.own);
      // The history has the last word here too.
      expect(await deliver(notice(s.id, "REFUND_REVERSED", s.own))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(closed);
      s.own.refunded = false;
      expect(await deliver(reversed)).toMatchObject(taken);
      const again = await has(s.anna);
      expect(again).toMatchObject({ rows: [{ status: "active", autoRenew: false, expiresAt: new Date(s.own.ends), productId: SMALL }], events: ["purchase", "revoke", "renewal"], plan: "INDIVIDUAL", told: 2 });
      await deliver(reversed);
      await deliver(notice(s.id, "REFUND", { ...s.own, refunded: true }));
      expect(await has(s.anna)).toEqual(again);
      expect(await has(s.ben)).toMatchObject({ rows: [], events: [] });
      // When it is over it is over.
      await db.mobileSubscription.updateMany({ where: { tenantId: s.anna.tenantId }, data: { status: "revoked", expiresAt: new Date(Date.now() - 1000) } });
      s.own.ends = (await has(s.anna)).rows[0]!.expiresAt.getTime();
      await deliver(notice(s.id, "REFUND_REVERSED", s.own));
      expect((await has(s.anna)).rows).toMatchObject([{ status: "revoked" }]);
    });

    it.each(["entitlement_events", "tenants", "activity_log"] as const)("and that too is finished when it comes again: %s", async (table) => {
      const s = await goesOn();
      await deliver(refund(s));
      s.own.refunded = false;
      const reversed = notice(s.id, "REFUND_REVERSED", s.own);
      expect((await cut(s.anna, table, () => deliver(reversed))).status).toBe(503);
      expect(await deliver(reversed)).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: [{ status: "active" }], events: ["purchase", "revoke", "renewal"], plan: "INDIVIDUAL", told: 2 });
    });

    it.each([["EXPIRED", 2], ["REFUND", 5]])("the end of the other purchase leaves the own paid time alone: %s", async (type, status) => {
      const s = await goesOn();
      s.chain.status = status;
      if (type === "REFUND") s.other.refunded = true; else s.other.ends = Date.now() - 1000;
      expect(await deliver(notice(s.id, type, s.other))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
      // And a refund of the own one still ends it.
      expect(await deliver(refund(s))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: over(s), plan: "MANUAL_REVIEW" });
    });

    /** The other purchase is over, too. */
    const otherOver = (s: Scene, type: string) => {
      s.chain.status = type === "REFUND" ? 5 : 2;
      if (type === "REFUND") s.other.refunded = true; else s.other.ends = Date.now() - 1000;
      return notice(s.id, type, s.other);
    };

    it.each([["EXPIRED", TEAM], ["EXPIRED", SMALL], ["REFUND", TEAM], ["REFUND", SMALL]])("a row whose own end is on record takes nothing of the other purchase when that is over (%s, %s)", async (type, next) => {
      const s = await goesOn({ next });
      await deliver(refund(s));
      const closed = await has(s.anna);
      expect(closed).toMatchObject({ rows: over(s) });
      expect(await deliver(otherOver(s, type))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(closed);
      // Nothing of it renews, also when the time is over and the store does not answer.
      const beside = () => runWithTenant(s.anna.tenantId, () => besidePlan(s.anna.tenantId, new Date(Date.now() + 40 * DAY)));
      const chain = store.get(s.id)!;
      store.delete(s.id);
      expect(await beside()).toMatchObject({ paymentRetry: null, storeHoldEndsAt: null });
      store.set(s.id, chain);
      s.own.refunded = false;
      expect(await deliver(notice(s.id, "REFUND_REVERSED", s.own))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: [{ status: "active", autoRenew: false, expiresAt: new Date(s.own.ends), productId: SMALL }], plan: "INDIVIDUAL" });
    });

    it.each([["EXPIRED", TEAM], ["EXPIRED", SMALL], ["REFUND", TEAM], ["REFUND", SMALL]])("the own time that is over is closed as its own when the other purchase is over too (%s, %s)", async (type, next) => {
      const s = await goesOn({ next });
      const ends = new Date(Date.now() - DAY);
      await db.mobileSubscription.updateMany({ where: { tenantId: s.anna.tenantId }, data: { expiresAt: ends } });
      expect(await deliver(otherOver(s, type))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: [{ status: "expired", autoRenew: false, expiresAt: ends, productId: SMALL }], events: ["purchase", "revoke"], plan: "MANUAL_REVIEW" });
      expect(histories()).toEqual([]);
    });

    it.each(["EXPIRED", "REFUND"])("where the store knows no history an end closes the own time, with its own data (%s)", async (type) => {
      const s = await goesOn();
      s.chain.history = 404;
      expect(await deliver(otherOver(s, type))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: over(s), events: ["purchase", "revoke"], plan: "MANUAL_REVIEW" });
      s.chain.history = undefined;
      expect(await deliver(notice(s.id, "REFUND_REVERSED", s.own))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: [{ status: "active" }], plan: "INDIVIDUAL" });
    });

    it.each([["the same product", SMALL], ["another product", TEAM]])("a refund of the other purchase that is taken back says nothing here: %s", async (_what, next) => {
      const s = await goesOn({ next });
      expect(await deliver(notice(s.id, "REFUND_REVERSED", s.other))).toMatchObject(refused);
      expect(await deliver(notice(s.id, "REFUND_REVERSED", { ...s.other, ends: s.own.ends, productId: TEAM }))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
      expect(histories()).toEqual([]);
    });

    it("the buyer's own chain is as before: a refund of the product before the change is not the one that runs", async () => {
      const s = await goesOn();
      s.other.token = tokenOf(s.anna);
      expect(await deliver(refund(s))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
      s.chain.status = 5;
      s.other.refunded = true;
      expect(await deliver(notice(s.id, "REFUND", s.other))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: [{ status: "revoked", productId: TEAM }], plan: "MANUAL_REVIEW" });
      expect(histories()).toEqual([]);
    });

    it("with the switch off nothing of this is asked or decided", async () => {
      vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", "false");
      const s = await goesOn();
      expect(await deliver(refund(s))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
      s.own.refunded = false;
      expect(await deliver(notice(s.id, "REFUND_REVERSED", s.own))).toMatchObject(refused);
      expect(await has(s.anna)).toEqual(s.before);
      s.chain.status = 2;
      s.other.ends = Date.now() - 1000;
      expect(await deliver(notice(s.id, "EXPIRED", s.other))).toMatchObject(taken);
      expect(await has(s.anna)).toMatchObject({ rows: [{ status: "expired", productId: TEAM }], plan: "MANUAL_REVIEW" });
      expect(histories()).toEqual([]);
    });
  });

  it("one notice can first end the paid time and give it back when it comes again", async () => {
    const s = await goesOn();
    s.own.refunded = true; // the history is behind the notice
    const reversed = notice(s.id, "REFUND_REVERSED", { ...s.own, refunded: false });
    expect(await deliver(reversed)).toMatchObject({ body: { ok: true } });
    expect(await has(s.anna)).toMatchObject({ rows: over(s), plan: "MANUAL_REVIEW" });
    s.own.refunded = false;
    expect(await deliver(reversed)).toMatchObject({ body: { ok: true } });
    expect(await has(s.anna)).toMatchObject({ rows: [{ status: "active" }], events: ["purchase", "revoke", "renewal"], plan: "INDIVIDUAL" });
  });

  it("the seats of the other purchase are not counted here", async () => {
    vi.stubEnv("TEAM_SEATS", "true");
    vi.stubEnv("TEAM_SINGLE_SEAT_SINCE", new Date(Date.now() - 365 * DAY).toISOString());
    const s = await goesOn({ product: TEAM, next: SMALL });
    const seats = () => db.activityLog.count({ where: { tenantId: s.anna.tenantId, action: { contains: "seat" } } });
    await deliver(refund(s));
    s.own.refunded = false;
    const before = await seats();
    expect(await deliver(notice(s.id, "REFUND_REVERSED", s.own))).toMatchObject({ body: { ok: true } });
    expect(await has(s.anna)).toMatchObject({ rows: [{ status: "active" }], plan: "TEAM" });
    expect(await seats()).toBe(before);
  });

  describe("the check that runs by the clock", () => {
    /** Looked at so long ago that its turn has come. */
    const due = async (s: Scene) => { await db.mobileSubscription.updateMany({ where: { tenantId: s.anna.tenantId }, data: { lastVerifiedAt: new Date(Date.now() - 8 * DAY) } }); };

    it.each([["another product", TEAM], ["the same product", SMALL]])("finds a refund whose notice never came: %s", async (_what, next) => {
      const s = await goesOn({ next });
      await due(s);
      expect(await sweep(s.anna.tenantId)).toMatchObject({ held: 1, closed: 0, updated: 0 });
      expect(await has(s.anna)).toEqual(s.before);
      s.own.refunded = true;
      expect(await sweep(s.anna.tenantId)).toMatchObject({ closed: 1 });
      const after = await has(s.anna);
      expect(after).toMatchObject({ rows: over(s), events: ["purchase", "revoke"], plan: "MANUAL_REVIEW" });
      expect(await sweep(s.anna.tenantId)).toMatchObject({ closed: 0, updated: 0, recovered: 0 });
      expect(await has(s.anna)).toEqual(after);
    });

    it.each([2, 5])("does not take the end of the other purchase for the own one: %s", async (status) => {
      const s = await goesOn({ next: SMALL });
      await due(s);
      s.chain.status = status;
      if (status === 2) s.other.ends = Date.now() - 1000;
      expect(await sweep(s.anna.tenantId)).toMatchObject({ held: 1, closed: 0 });
      expect(await has(s.anna)).toEqual(s.before);
      s.own.refunded = true;
      expect(await sweep(s.anna.tenantId)).toMatchObject({ closed: 1 });
      expect(await has(s.anna)).toMatchObject({ rows: over(s), plan: "MANUAL_REVIEW" });
    });

    it("changes nothing while the store knows no history", async () => {
      const s = await goesOn({ next: SMALL });
      await due(s);
      s.chain.history = 404;
      expect(await sweep(s.anna.tenantId)).toMatchObject({ held: 1, closed: 0, updated: 0 });
      s.chain.status = 5;
      expect(await sweep(s.anna.tenantId)).toMatchObject({ held: 1, closed: 0, updated: 0 });
      expect(await has(s.anna)).toEqual(s.before);
    });

    it("closes the own time that is over, also when another product runs or has ended", async () => {
      for (const status of [1, 2]) {
        const s = await goesOn();
        s.chain.status = status;
        if (status === 2) s.other.ends = Date.now() - 1000;
        const ends = new Date(Date.now() - DAY);
        await db.mobileSubscription.updateMany({ where: { tenantId: s.anna.tenantId }, data: { expiresAt: ends } });
        expect(await sweep(s.anna.tenantId)).toMatchObject({ closed: 1 });
        expect(await has(s.anna)).toMatchObject({ rows: [{ status: "expired", expiresAt: ends, productId: SMALL }], plan: "MANUAL_REVIEW" });
        expect(histories()).toEqual([]);
      }
    });

    it("waits when the history does not answer, and changes nothing about the buyer's own chain or with the switch off", async () => {
      const s = await goesOn();
      await due(s);
      s.own.refunded = true;
      s.chain.history = 500;
      expect(await sweep(s.anna.tenantId)).toMatchObject({ providerErrors: 1, closed: 0 });
      s.chain.history = undefined;
      asked = [];
      s.other.token = tokenOf(s.anna);
      expect(await sweep(s.anna.tenantId)).toMatchObject({ productMismatch: 1, closed: 0 });
      s.other.token = tokenOf(s.ben);
      vi.stubEnv("IAP_ACCOUNT_TOKEN_CHECK", "");
      expect(await sweep(s.anna.tenantId)).toMatchObject({ productMismatch: 1, closed: 0 });
      expect(await has(s.anna)).toEqual(s.before);
      expect(histories()).toEqual([]);
    });
  });
});
