/**
 * BRA-297a (md.31) — periodic Apple re-verification sweeper on a REAL Postgres (skips unless TEST_DATABASE_URL is set;
 * db-harness.ts). In CI this file runs twice: as the schema owner and as the restricted runtime role `aicos_app`
 * (row-level security applies to the sweeper's cross-tenant read and its per-tenant writes).
 * Apple is a fake `verify` function (no network); the entitlement ledger, projection and tables are real.
 *
 *   1. MANDATORY: a subscription Apple renewed BEFORE its end never closes (row stays active with the new end, plan kept, no revoke event)
 *   2. a lapsed-but-open row closes ONLY on an explicit Apple expired/revoked: row closed, revoke event, plan drops (MANUAL_REVIEW = no entitlement)
 *   3. every uncertain answer (throw / 404 / 5xx / contradictory) changes nothing: row, plan and event count identical
 *   4. sandbox rows are closing-only: a renewal answer writes nothing; an expired answer closes
 *   5. candidate order: new lapse first, then ending-soon, then old lapse, then stale; non-candidates (far end, closed, Google) never asked
 *   6. a row that moved between listing and writing (renewed by /verify meanwhile) is not touched
 *   7. a stale "revoked" read can never outrank a fresher renewal in the ledger (event stamped BEFORE the Apple read)
 *   8. a second sweep over an unchanged answer writes no second event (deterministic event id)
 *   9. tenant isolation: closing tenant A's row never touches tenant B's row or plan
 *  10. count mode (dry-run) counts only; flag off does nothing
 *  11. an answer is applied only when it is signed-for-us: foreign / missing bundle id, other transaction id and a
 *      production row answered by sandbox change nothing, whatever they say
 *  12. 404 / 400 are permanent per row (own buckets): three of them in a row never cut the tick, a later renewed row is still processed
 *  13. candidate window edges (2 h before the end, 24 h after) land in the right category
 *  14. shadow mode asks Apple and writes nothing (no row, no event, no audit row)
 *  15. the sweeper never writes latestReceipt; the Apple read carries the 10 s timeout and signature verification
 *
 * BRA-297b (Orchestration md.36 c, md.41):
 *  16. K1/K2 recovery group: selection in real SQL (apple, expired, ≤ 60 days, environment not sandbox, unknown = real); only a signed,
 *      rule-passing Apple "active" reopens the row (renewal + plan); every other answer leaves row, plan and ledger untouched;
 *      asked after all other groups; tenant A never touches tenant B; shadow/count write nothing
 *  17. K3 autoRenew off → on → off in one period = three different event ids; a re-delivery is one event; old plain ids are reused
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;
const H = 3_600_000;
const DAY = 24 * H;
const PRODUCT = "com.braavolabs.individual.monthly";
const BUNDLE = "test-bundle-id";

d("Apple re-verification sweeper (real Postgres)", () => {
  let db: PrismaClient;
  const tenants: string[] = [];
  let sweeper: typeof import("../../modules/billing/iap/reverify-sweeper");
  let ledger: typeof import("../../modules/billing/entitlement-ledger.service");
  let mapping: typeof import("../../modules/billing/entitlement-mapping");
  let tenantContext: typeof import("../../lib/tenant-context");

  type Answer = {
    status: "active" | "in_grace_period" | "expired" | "revoked" | "paused";
    expiresAt: Date;
    autoRenew?: boolean;
    storeEnvironment?: "production" | "sandbox" | "other";
    /** default = our bundle id; null = the answer carries none (unproven) */
    bundleId?: string | null;
    originalTransactionId?: string;
  };

  /** Fake Apple: id → answer (function = computed at call time) or an Error to throw. */
  let answers: Map<string, Answer | Error | (() => Promise<Answer>)>;
  let asked: string[];
  let askedWith: unknown[];
  const verify = async (otx: string, _product: string, options: unknown) => {
    asked.push(otx);
    askedWith.push(options);
    const a = answers.get(otx);
    // a row of another test in a shared database: an answer that is always held (never an error, never a write)
    if (!a) return { originalTransactionId: otx, status: "paused" as const, startedAt: new Date(), expiresAt: new Date(), autoRenew: false };
    if (a instanceof Error) throw a;
    const r = typeof a === "function" ? await a() : a;
    return {
      originalTransactionId: r.originalTransactionId ?? otx,
      status: r.status,
      startedAt: new Date(Date.now() - 60 * DAY),
      expiresAt: r.expiresAt,
      autoRenew: r.autoRenew ?? true,
      ...(r.storeEnvironment ? { storeEnvironment: r.storeEnvironment } : {}),
      ...(r.bundleId === null ? {} : { bundleId: r.bundleId ?? BUNDLE }),
    };
  };
  const run = (extra: Record<string, unknown> = {}) =>
    tenantContext.runWithoutTenant("test:iap-reverify", () =>
      sweeper.sweepIapReverify({
        enabled: true,
        dryRun: false,
        configured: true,
        bundleId: BUNDLE,
        verify,
        claim: async () => true,
        pause: async () => undefined,
        ...extra,
      }));

  const planOf = async (tenantId: string) => (await db.tenant.findUniqueOrThrow({ where: { id: tenantId } })).plan;
  const eventTypes = async (tenantId: string) =>
    (await db.$queryRaw<{ type: string; source_event_id: string }[]>`SELECT type, source_event_id FROM entitlement_events WHERE tenant_id = ${tenantId} ORDER BY created_at, id`);

  /**
   * One Apple subscription: tenant + mobile row + the purchase event in the real ledger (so the tenant plan is
   * what production would show). `endsInMs` relative to now (negative = already ended but still open).
   */
  async function seedSub(label: string, opts: {
    endsInMs: number;
    status?: "active" | "in_grace_period";
    storeEnvironment?: string | null;
    lastVerifiedAgoMs?: number;
    provider?: string;
    tenantId?: string;
    productId?: string;
  }) {
    const tenantId = opts.tenantId ?? randomUUID();
    if (!opts.tenantId) {
      await db.tenant.create({ data: { id: tenantId, name: `T-${label}`, slug: `t-${label}-${tenantId.slice(0, 8)}`, plan: "FREE" } });
      tenants.push(tenantId);
    }
    // a Google row's identity must be `google:` + 64 hex (check constraint)
    const hex = () => randomUUID().replaceAll("-", "");
    const otx = (opts.provider ?? "apple") === "google" ? `google:${hex()}${hex()}` : `otx-${label}-${hex().slice(0, 8)}`;
    const expiresAt = new Date(Date.now() + opts.endsInMs);
    const row = await db.mobileSubscription.create({
      data: {
        tenantId,
        provider: opts.provider ?? "apple",
        productId: opts.productId ?? PRODUCT,
        originalTransactionId: otx,
        status: opts.status ?? "active",
        planTier: "CREATOR",
        startedAt: new Date(Date.now() - 20 * DAY),
        expiresAt,
        autoRenew: true,
        storeEnvironment: opts.storeEnvironment === undefined ? "production" : opts.storeEnvironment,
        lastVerifiedAt: new Date(Date.now() - (opts.lastVerifiedAgoMs ?? 2 * H)),
      },
    });
    if ((opts.provider ?? "apple") === "apple") {
      // the ledger purchase event: stamped 20 days ago. Its end is kept in the future so the tenant plan is granted at
      // seed time and STAYS granted after the row's own end passed: exactly the stale state the sweeper exists to fix
      // (the plan is only recomputed when an event is written).
      const ledgerEnd = new Date(Math.max(expiresAt.getTime(), Date.now() + H));
      const ev = mapping.mapIapVerify(
        "apple",
        { originalTransactionId: otx, status: "active", startedAt: new Date(Date.now() - 20 * DAY), expiresAt: ledgerEnd, autoRenew: true },
        "CREATOR",
      );
      await tenantContext.runWithTenant(tenantId, () =>
        ledger.recordEntitlementEvent({ tenantId, ...ev, planTier: "CREATOR", sourceTimestamp: new Date(Date.now() - 20 * DAY) }));
    }
    return { tenantId, otx, rowId: row.id, expiresAt };
  }
  const rowOf = (id: string) => db.mobileSubscription.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    sweeper = await import("../../modules/billing/iap/reverify-sweeper");
    ledger = await import("../../modules/billing/entitlement-ledger.service");
    mapping = await import("../../modules/billing/entitlement-mapping");
    tenantContext = await import("../../lib/tenant-context");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });
  /** Fresh fake Apple, and every row an earlier test of this file left open is closed so it cannot be a candidate again. */
  const reset = async () => {
    answers = new Map();
    asked = [];
    askedWith = [];
    // "revoked" (not "expired"): an "expired" row is a BRA-297b recovery candidate and would be asked again
    await db.mobileSubscription.updateMany({ where: { tenantId: { in: tenants } }, data: { status: "revoked" } });
  };

  it("MANDATORY: a row ending in 1 h that Apple already renewed is never closed (end moves, plan kept, no revoke)", async () => {
    await reset();
    const s = await seedSub("renewed", { endsInMs: H });
    expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
    const newEnd = new Date(Date.now() + 31 * DAY);
    answers.set(s.otx, { status: "active", expiresAt: newEnd });
    const r = await run({ tenantId: s.tenantId });
    expect(r.updated).toBe(1);
    expect(r.closed).toBe(0);
    const row = await rowOf(s.rowId);
    expect(row.status).toBe("active");
    expect(row.expiresAt.getTime()).toBe(newEnd.getTime());
    expect(row.latestReceipt).toBeNull(); // the sweeper never writes it
    expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
    expect((await eventTypes(s.tenantId)).map((e) => e.type)).not.toContain("revoke");
    // the ledger projection now carries the renewed end (not just the row mirror)
    const projection = await tenantContext.runWithTenant(s.tenantId, () => ledger.getEntitlementProjection(s.tenantId));
    expect(projection.effectiveTier).toBe("INDIVIDUAL");
    expect(projection.expiresAt?.getTime()).toBe(newEnd.getTime());
  });

  it("a lapsed-but-open row closes on an explicit Apple 'expired': row closed, revoke event, plan drops (MANUAL_REVIEW = no entitlement)", async () => {
    await reset();
    const s = await seedSub("lapsed", { endsInMs: -3 * H });
    answers.set(s.otx, { status: "expired", expiresAt: new Date(Date.now() - 3 * H) });
    const r = await run({ tenantId: s.tenantId });
    expect(r.closed).toBe(1);
    expect((await rowOf(s.rowId)).status).toBe("expired");
    expect(await planOf(s.tenantId)).toBe("MANUAL_REVIEW");
    const events = await eventTypes(s.tenantId);
    expect(events.map((e) => e.type)).toContain("revoke");
    expect(events.some((e) => e.source_event_id.startsWith("reverify:"))).toBe(true);
    const audit = await db.activityLog.count({ where: { tenantId: s.tenantId, action: "billing.iap.reverify" } });
    expect(audit).toBe(1);
  });

  it("an explicit Apple 'revoked' (refund) closes even before the end", async () => {
    await reset();
    const s = await seedSub("revoked", { endsInMs: 1 * H });
    answers.set(s.otx, { status: "revoked", expiresAt: new Date(Date.now() + 1 * H) });
    await run({ tenantId: s.tenantId });
    expect((await rowOf(s.rowId)).status).toBe("revoked");
    expect(await planOf(s.tenantId)).toBe("MANUAL_REVIEW");
  });

  it("uncertain answers change nothing: throw, 404, 5xx, paused, expired-with-future-end, wrong id", async () => {
    await reset();
    const cases: Array<[string, Answer | Error | undefined]> = [
      ["throw", new Error("network down")],
      ["notfound", Object.assign(new Error("apple 404"), { statusCode: 404 })],
      ["fivexx", Object.assign(new Error("apple 502"), { statusCode: 502 })],
      ["paused", { status: "paused", expiresAt: new Date(Date.now() - 2 * H) }],
      ["futureexpired", { status: "expired", expiresAt: new Date(Date.now() + 5 * H) }],
      // signed-for-us checks: each of these says "revoked" and still changes nothing
      ["foreignbundle", { status: "revoked", expiresAt: new Date(Date.now() - 2 * H), bundleId: "other.app" }],
      ["nobundle", { status: "revoked", expiresAt: new Date(Date.now() - 2 * H), bundleId: null }],
      ["wrongid", { status: "revoked", expiresAt: new Date(Date.now() - 2 * H), originalTransactionId: "otx-OTHER" }],
      ["sandboxanswer", { status: "revoked", expiresAt: new Date(Date.now() - 2 * H), storeEnvironment: "sandbox" }],
    ];
    for (const [label, answer] of cases) {
      const s = await seedSub(`unc-${label}`, { endsInMs: -2 * H });
      if (answer) answers.set(s.otx, answer);
      const before = (await eventTypes(s.tenantId)).length;
      await run({ tenantId: s.tenantId });
      const row = await rowOf(s.rowId);
      expect(row.status, label).toBe("active");
      expect(row.latestReceipt, label).toBeNull();
      expect(row.expiresAt.getTime(), label).toBe(s.expiresAt.getTime());
      expect(await planOf(s.tenantId), label).toBe("INDIVIDUAL");
      expect((await eventTypes(s.tenantId)).length, label).toBe(before);
    }
  });

  it("sandbox rows are closing-only: a renewal answer writes nothing, an expired answer closes", async () => {
    await reset();
    const a = await seedSub("sbx-renew", { endsInMs: H, storeEnvironment: "sandbox" });
    answers.set(a.otx, { status: "active", expiresAt: new Date(Date.now() + 31 * DAY), storeEnvironment: "sandbox" });
    const b = await seedSub("sbx-expired", { endsInMs: -3 * H, storeEnvironment: "sandbox" });
    answers.set(b.otx, { status: "expired", expiresAt: new Date(Date.now() - 3 * H), storeEnvironment: "sandbox" });
    await run({ tenantId: a.tenantId });
    await run({ tenantId: b.tenantId });
    const rowA = await rowOf(a.rowId);
    expect(rowA.expiresAt.getTime()).toBe(a.expiresAt.getTime());
    expect((await eventTypes(a.tenantId)).length).toBe(1);
    expect(await planOf(a.tenantId)).toBe("INDIVIDUAL");
    expect((await rowOf(b.rowId)).status).toBe("expired");
    expect(await planOf(b.tenantId)).toBe("MANUAL_REVIEW");
  });

  it("candidate order: new lapse, ending-soon, old lapse, stale; non-candidates are never asked", async () => {
    await reset();
    // one dedicated tenant scope would hide the order, so seed several tenants and filter nothing
    const recent = await seedSub("ord-recent", { endsInMs: -2 * H });
    const soon = await seedSub("ord-soon", { endsInMs: 90 * 60_000 });
    const old = await seedSub("ord-old", { endsInMs: -3 * DAY });
    const stale = await seedSub("ord-stale", { endsInMs: 20 * DAY, lastVerifiedAgoMs: 8 * DAY });
    const far = await seedSub("ord-far", { endsInMs: 20 * DAY, lastVerifiedAgoMs: 2 * H });
    // closed long ago (outside the 60-day recovery window): never a candidate
    const closed = await seedSub("ord-closed", { endsInMs: -70 * DAY });
    await db.mobileSubscription.update({ where: { id: closed.rowId }, data: { status: "expired" } });
    const google = await seedSub("ord-google", { endsInMs: -2 * H, provider: "google" });
    for (const s of [recent, soon, old, stale, far, closed, google]) {
      answers.set(s.otx, { status: "active", expiresAt: s.expiresAt }); // unchanged → noop; only the order matters
    }
    await run({ batch: 200 });
    const ours = [recent, soon, old, stale].map((s) => s.otx);
    const askedOurs = asked.filter((x) => ours.includes(x));
    expect(askedOurs).toEqual(ours);
    for (const s of [far, closed, google]) expect(asked).not.toContain(s.otx);
  });

  it("a row that moved between listing and writing (renewed by /verify meanwhile) is not touched", async () => {
    await reset();
    const s = await seedSub("race", { endsInMs: -2 * H });
    const renewedEnd = new Date(Date.now() + 30 * DAY);
    answers.set(s.otx, async () => {
      // while Apple is being asked, the user's app renews through /verify
      await db.mobileSubscription.update({ where: { id: s.rowId }, data: { expiresAt: renewedEnd } });
      return { status: "revoked", expiresAt: new Date(Date.now() - 2 * H) };
    });
    const before = (await eventTypes(s.tenantId)).length;
    const r = await run({ tenantId: s.tenantId });
    expect(r.skippedChanged).toBe(1);
    expect(r.closed).toBe(0);
    expect((await rowOf(s.rowId)).status).toBe("active");
    expect((await eventTypes(s.tenantId)).length).toBe(before);
  });

  it("the ledger event is stamped before the Apple read: a fresher renewal always outranks a stale 'revoked' read", async () => {
    await reset();
    const s = await seedSub("order", { endsInMs: -2 * H });
    const observedAt = new Date(Date.now() - 1_000);
    const stale = mapping.mapAppleReverify(
      { originalTransactionId: s.otx, status: "revoked", startedAt: new Date(), expiresAt: new Date(), autoRenew: false },
      "CREATOR",
      observedAt,
    );
    await tenantContext.runWithTenant(s.tenantId, () => ledger.recordEntitlementEvent({ tenantId: s.tenantId, ...stale }));
    expect(await planOf(s.tenantId)).toBe("MANUAL_REVIEW");
    // the user renews AFTER that read (/verify stamps "now" = later than observedAt)
    const renewal = mapping.mapIapVerify(
      "apple",
      { originalTransactionId: s.otx, status: "active", startedAt: new Date(), expiresAt: new Date(Date.now() + 30 * DAY), autoRenew: true },
      "CREATOR",
    );
    await tenantContext.runWithTenant(s.tenantId, () =>
      ledger.recordEntitlementEvent({ tenantId: s.tenantId, ...renewal, planTier: "CREATOR" }));
    expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
  });

  it("a second sweep over an unchanged answer writes no second event", async () => {
    await reset();
    const s = await seedSub("idem", { endsInMs: -2 * H });
    answers.set(s.otx, { status: "revoked", expiresAt: new Date(Date.now() - 2 * H) });
    await run({ tenantId: s.tenantId });
    const first = (await eventTypes(s.tenantId)).length;
    await run({ tenantId: s.tenantId }); // closed rows are no longer candidates
    expect((await eventTypes(s.tenantId)).length).toBe(first);

    // the update path: same renewal answer twice → one reverify event
    const u = await seedSub("idem-up", { endsInMs: H });
    answers.set(u.otx, { status: "active", expiresAt: new Date(Date.now() + 31 * DAY) });
    await run({ tenantId: u.tenantId });
    const afterFirst = (await eventTypes(u.tenantId)).filter((e) => e.source_event_id.startsWith("reverify:")).length;
    await db.mobileSubscription.update({ where: { id: u.rowId }, data: { expiresAt: new Date(Date.now() + H) } }); // re-open the window
    await run({ tenantId: u.tenantId });
    const afterSecond = (await eventTypes(u.tenantId)).filter((e) => e.source_event_id.startsWith("reverify:")).length;
    expect(afterFirst).toBe(1);
    expect(afterSecond).toBe(1);
  });

  it("tenant isolation: closing tenant A's row never touches tenant B's row or plan", async () => {
    await reset();
    const a = await seedSub("iso-a", { endsInMs: -2 * H });
    const b = await seedSub("iso-b", { endsInMs: -2 * H });
    answers.set(a.otx, { status: "revoked", expiresAt: new Date(Date.now() - 2 * H) });
    answers.set(b.otx, new Error("apple down for b"));
    await run({ batch: 200 });
    expect(await planOf(a.tenantId)).toBe("MANUAL_REVIEW");
    expect(await planOf(b.tenantId)).toBe("INDIVIDUAL");
    expect((await rowOf(b.rowId)).status).toBe("active");
    expect((await eventTypes(b.tenantId)).length).toBe(1);
  });

  it("count mode (dry-run) counts only (no Apple call, no write); flag off does nothing", async () => {
    await reset();
    const s = await seedSub("dry", { endsInMs: -2 * H });
    answers.set(s.otx, { status: "revoked", expiresAt: new Date(Date.now() - 2 * H) });
    const dry = await run({ dryRun: true, shadow: false });
    expect(dry.candidates.a_lapsed_recent).toBeGreaterThanOrEqual(1);
    expect(asked).toEqual([]);
    expect((await rowOf(s.rowId)).status).toBe("active");
    const off = await run({ enabled: false });
    expect(off.enabled).toBe(false);
    expect(asked).toEqual([]);
    expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
  });

  it("404 and 400 are permanent per row: three in a row never cut the tick, a later renewed row is still processed", async () => {
    await reset();
    const a = await seedSub("perm-a", { endsInMs: -1 * H });
    const b = await seedSub("perm-b", { endsInMs: -2 * H });
    const c = await seedSub("perm-c", { endsInMs: -3 * H });
    const d4 = await seedSub("perm-d", { endsInMs: -4 * H }); // listed last (newest lapse first)
    answers.set(a.otx, Object.assign(new Error("apple 404"), { statusCode: 404 }));
    answers.set(b.otx, Object.assign(new Error("apple 400"), { statusCode: 400 }));
    answers.set(c.otx, Object.assign(new Error("apple 404"), { statusCode: 404 }));
    const newEnd = new Date(Date.now() + 31 * DAY);
    answers.set(d4.otx, { status: "active", expiresAt: newEnd });
    const r = await run({ batch: 200 });
    expect(r.aborted).toBe(false);
    expect(r.notFound).toBeGreaterThanOrEqual(2);
    expect(r.productMismatch).toBeGreaterThanOrEqual(1);
    expect(r.providerErrors).toBe(0);
    expect(asked).toContain(d4.otx);
    expect((await rowOf(d4.rowId)).expiresAt.getTime()).toBe(newEnd.getTime());
    for (const s of [a, b, c]) {
      expect((await rowOf(s.rowId)).status).toBe("active");
      expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
    }
  });

  it("candidate window edges: ending in <2 h is 'expiring', >2 h is not; lapsed <24 h is 'recent', >24 h is 'old'", async () => {
    await reset();
    const count = async (s: { tenantId: string }) =>
      (await run({ tenantId: s.tenantId, dryRun: true, shadow: false })).candidates;
    const expSoon = await seedSub("edge-soon", { endsInMs: 2 * H - 5 * 60_000 });
    expect(await count(expSoon)).toEqual({ a_lapsed_recent: 0, a_expiring: 1, a_lapsed_old: 0, c_stale: 0, d_recovery: 0 });
    const expLater = await seedSub("edge-later", { endsInMs: 2 * H + 5 * 60_000 });
    expect(await count(expLater)).toEqual({ a_lapsed_recent: 0, a_expiring: 0, a_lapsed_old: 0, c_stale: 0, d_recovery: 0 });
    const lapsedRecent = await seedSub("edge-recent", { endsInMs: -(24 * H - 5 * 60_000) });
    expect(await count(lapsedRecent)).toEqual({ a_lapsed_recent: 1, a_expiring: 0, a_lapsed_old: 0, c_stale: 0, d_recovery: 0 });
    const lapsedOld = await seedSub("edge-old", { endsInMs: -(24 * H + 5 * 60_000) });
    expect(await count(lapsedOld)).toEqual({ a_lapsed_recent: 0, a_expiring: 0, a_lapsed_old: 1, c_stale: 0, d_recovery: 0 });
  });

  it("shadow mode asks Apple and decides but writes nothing: no row change, no event, no audit row", async () => {
    await reset();
    const closeMe = await seedSub("shadow-close", { endsInMs: -2 * H });
    const renewMe = await seedSub("shadow-renew", { endsInMs: H });
    answers.set(closeMe.otx, { status: "revoked", expiresAt: new Date(Date.now() - 2 * H) });
    answers.set(renewMe.otx, { status: "active", expiresAt: new Date(Date.now() + 31 * DAY) });
    const before = [(await eventTypes(closeMe.tenantId)).length, (await eventTypes(renewMe.tenantId)).length];
    const r = await run({ batch: 200, dryRun: true, shadow: true });
    expect(r.mode).toBe("shadow");
    expect(asked).toEqual(expect.arrayContaining([closeMe.otx, renewMe.otx]));
    expect(r.closed).toBeGreaterThanOrEqual(1);
    expect(r.updated).toBeGreaterThanOrEqual(1);
    expect((await rowOf(closeMe.rowId)).status).toBe("active");
    expect((await rowOf(renewMe.rowId)).expiresAt.getTime()).toBe(renewMe.expiresAt.getTime());
    expect([(await eventTypes(closeMe.tenantId)).length, (await eventTypes(renewMe.tenantId)).length]).toEqual(before);
    expect(await planOf(closeMe.tenantId)).toBe("INDIVIDUAL");
    expect(await db.activityLog.count({ where: { tenantId: { in: [closeMe.tenantId, renewMe.tenantId] }, action: "billing.iap.reverify" } })).toBe(0);
  });

  it("the Apple read carries the explicit timeout and signature verification", async () => {
    await reset();
    const s = await seedSub("opts", { endsInMs: H });
    answers.set(s.otx, { status: "active", expiresAt: s.expiresAt });
    await run({ tenantId: s.tenantId });
    expect(askedWith).toContainEqual({ timeoutMs: 10_000, verifySignature: true });
  });

  // -------------------------------------------------------------------------------------------------------------------
  // BRA-297b (a) — K1/K2: recovery of rows closed as "expired" in the last 60 days
  // -------------------------------------------------------------------------------------------------------------------
  /**
   * A row an earlier (buggy or unlucky) tick closed: row "expired", a revoke event in the ledger, tenant plan MANUAL_REVIEW.
   * `endedAgoMs` = how long ago the row's own end was.
   */
  async function seedClosed(label: string, opts: { endedAgoMs: number; storeEnvironment?: string | null; provider?: string; status?: string }) {
    const s = await seedSub(label, { endsInMs: -opts.endedAgoMs, storeEnvironment: opts.storeEnvironment, provider: opts.provider });
    if ((opts.provider ?? "apple") === "apple") {
      const revoke = mapping.mapAppleReverify(
        { originalTransactionId: s.otx, status: "expired", startedAt: new Date(), expiresAt: s.expiresAt, autoRenew: false },
        "CREATOR",
        new Date(s.expiresAt.getTime() + 60_000),
      );
      await tenantContext.runWithTenant(s.tenantId, () => ledger.recordEntitlementEvent({ tenantId: s.tenantId, ...revoke }));
    }
    await db.mobileSubscription.update({ where: { id: s.rowId }, data: { status: opts.status ?? "expired" } });
    return s;
  }
  const lastVerifiedOf = async (id: string) => (await rowOf(id)).lastVerifiedAt.getTime();

  it("K1 selection (real SQL): apple + expired + ended within 60 days + environment not sandbox (unknown = real); nothing else", async () => {
    await reset();
    const count = async (s: { tenantId: string }) => (await run({ tenantId: s.tenantId, dryRun: true, shadow: false })).candidates.d_recovery;
    expect(await count(await seedClosed("rec-prod", { endedAgoMs: 3 * DAY, storeEnvironment: "production" }))).toBe(1);
    expect(await count(await seedClosed("rec-null", { endedAgoMs: 3 * DAY, storeEnvironment: null }))).toBe(1);
    expect(await count(await seedClosed("rec-other", { endedAgoMs: 3 * DAY, storeEnvironment: "other" }))).toBe(1);
    expect(await count(await seedClosed("rec-sandbox", { endedAgoMs: 3 * DAY, storeEnvironment: "sandbox" }))).toBe(0);
    expect(await count(await seedClosed("rec-edge-in", { endedAgoMs: 60 * DAY - 5 * 60_000 }))).toBe(1);
    expect(await count(await seedClosed("rec-edge-out", { endedAgoMs: 60 * DAY + 5 * 60_000 }))).toBe(0);
    expect(await count(await seedClosed("rec-revoked", { endedAgoMs: 3 * DAY, status: "revoked" }))).toBe(0);
    expect(await count(await seedClosed("rec-google", { endedAgoMs: 3 * DAY, provider: "google" }))).toBe(0);
    expect(await count(await seedSub("rec-open", { endsInMs: -3 * DAY }))).toBe(0); // still open: other groups' business
  });

  it("K1: Apple 'active' and every right-rule passes → renewal written, row reopened, plan restored (renewal event + audit row)", async () => {
    await reset();
    const s = await seedClosed("rec-win", { endedAgoMs: 3 * DAY });
    expect(await planOf(s.tenantId)).toBe("MANUAL_REVIEW");
    const before = (await eventTypes(s.tenantId)).length;
    const newEnd = new Date(Date.now() + 28 * DAY);
    answers.set(s.otx, { status: "active", expiresAt: newEnd, storeEnvironment: "production" }); // A1: recovery needs a production answer
    const r = await run({ tenantId: s.tenantId });
    expect(r.recovered).toBe(1);
    expect(r.closed).toBe(0);
    const row = await rowOf(s.rowId);
    expect(row.status).toBe("active");
    expect(row.expiresAt.getTime()).toBe(newEnd.getTime());
    expect(row.latestReceipt).toBeNull(); // K4: the sweeper never writes it
    expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
    const events = await eventTypes(s.tenantId);
    expect(events.length).toBe(before + 1);
    expect(events[events.length - 1].type).toBe("renewal");
    expect(events[events.length - 1].source_event_id.startsWith("reverify:")).toBe(true);
    expect(await db.activityLog.count({ where: { tenantId: s.tenantId, action: "billing.iap.reverify" } })).toBe(1);
    // a second sweep: the row is open again and far from its end, so it is nobody's candidate and nothing more is written
    await run({ tenantId: s.tenantId });
    expect((await eventTypes(s.tenantId)).length).toBe(before + 1);
  });

  it("K2: every uncertain or non-granting answer leaves the closed row, its plan and the ledger exactly as they were", async () => {
    await reset();
    const gone = new Date(Date.now() - 3 * DAY);
    const future = new Date(Date.now() + 28 * DAY);
    const cases: Array<[string, Answer | Error]> = [
      ["expired", { status: "expired", expiresAt: gone }],
      ["revoked", { status: "revoked", expiresAt: gone }],
      ["grace", { status: "in_grace_period", expiresAt: new Date(Date.now() + DAY) }],
      ["paused", { status: "paused", expiresAt: gone }],
      ["activepast", { status: "active", expiresAt: gone }],
      ["throw", new Error("network down")],
      ["notfound", Object.assign(new Error("apple 404"), { statusCode: 404 })],
      ["badrequest", Object.assign(new Error("apple 400"), { statusCode: 400 })],
      ["fivexx", Object.assign(new Error("apple 502"), { statusCode: 502 })],
      ["foreignbundle", { status: "active", expiresAt: future, bundleId: "other.app" }],
      ["nobundle", { status: "active", expiresAt: future, bundleId: null }],
      ["wrongid", { status: "active", expiresAt: future, originalTransactionId: "otx-OTHER" }],
      ["sandboxanswer", { status: "active", expiresAt: future, storeEnvironment: "sandbox" }],
    ];
    for (const [label, answer] of cases) {
      const s = await seedClosed(`rec-unc-${label}`, { endedAgoMs: 3 * DAY });
      answers.set(s.otx, answer);
      const before = (await eventTypes(s.tenantId)).length;
      const lv = await lastVerifiedOf(s.rowId);
      const r = await run({ tenantId: s.tenantId });
      expect(r.recovered, label).toBe(0);
      const row = await rowOf(s.rowId);
      expect(row.status, label).toBe("expired");
      expect(row.expiresAt.getTime(), label).toBe(s.expiresAt.getTime());
      expect(row.latestReceipt, label).toBeNull();
      expect(row.lastVerifiedAt.getTime(), label).toBe(lv);
      expect(await planOf(s.tenantId), label).toBe("MANUAL_REVIEW");
      expect((await eventTypes(s.tenantId)).length, label).toBe(before);
      expect(await db.activityLog.count({ where: { tenantId: s.tenantId, action: "billing.iap.reverify" } }), label).toBe(0);
    }
  });

  it("K1/K2: a sandbox row is never asked; a row of unknown environment is asked but never granted from a sandbox answer", async () => {
    await reset();
    const sbx = await seedClosed("rec-sbx", { endedAgoMs: 3 * DAY, storeEnvironment: "sandbox" });
    const unk = await seedClosed("rec-unk", { endedAgoMs: 3 * DAY, storeEnvironment: null });
    answers.set(sbx.otx, { status: "active", expiresAt: new Date(Date.now() + 28 * DAY) });
    answers.set(unk.otx, { status: "active", expiresAt: new Date(Date.now() + 28 * DAY), storeEnvironment: "sandbox" });
    await run({ batch: 200 });
    expect(asked).not.toContain(sbx.otx);
    expect(asked).toContain(unk.otx);
    expect((await rowOf(sbx.rowId)).status).toBe("expired");
    expect((await rowOf(unk.rowId)).status).toBe("expired");
    expect(await planOf(unk.tenantId)).toBe("MANUAL_REVIEW");
  });

  it("A4/R2+A1: a closed row is never recovered from an answer that is not from production (missing, other), whatever the row's environment", async () => {
    await reset();
    const future = new Date(Date.now() + 28 * DAY);
    for (const [label, rowEnv, answerEnv] of [
      ["null-missing", null, undefined],
      ["null-other", null, "other"],
      ["other-other", "other", "other"],
      ["production-other", "production", "other"],
    ] as const) {
      const s = await seedClosed(`rec-env-${label}`, { endedAgoMs: 3 * DAY, storeEnvironment: rowEnv });
      answers.set(s.otx, { status: "active", expiresAt: future, ...(answerEnv ? { storeEnvironment: answerEnv } : {}) });
      const before = (await eventTypes(s.tenantId)).length;
      const r = await run({ tenantId: s.tenantId });
      expect(r.recovered, label).toBe(0);
      expect(r.recoveryHeld, label).toBe(1);
      expect((await rowOf(s.rowId)).status, label).toBe("expired");
      expect(await planOf(s.tenantId), label).toBe("MANUAL_REVIEW");
      expect((await eventTypes(s.tenantId)).length, label).toBe(before);
    }
    // and the clean cases still recover
    for (const [label, rowEnv] of [["null-production", null], ["production-production", "production"]] as const) {
      const s = await seedClosed(`rec-env-ok-${label}`, { endedAgoMs: 3 * DAY, storeEnvironment: rowEnv });
      answers.set(s.otx, { status: "active", expiresAt: future, storeEnvironment: "production" });
      expect((await run({ tenantId: s.tenantId })).recovered, label).toBe(1);
      expect((await rowOf(s.rowId)).status, label).toBe("active");
    }
  });

  it("A4/R4+A3: an event written while Apple was being read is fresher: no new event, and the row mirror is not written either", async () => {
    await reset();
    const s = await seedSub("r4", { endsInMs: H });
    const flip = async (autoRenew: boolean) => {
      answers.set(s.otx, { status: "active", expiresAt: s.expiresAt, autoRenew });
      await run({ tenantId: s.tenantId });
    };
    await flip(false); // plain id A (off)
    await flip(true); // plain id B (on)
    const before = (await eventTypes(s.tenantId)).length;
    // Apple says "off" again (plain id A exists); WHILE it is read, a fresher "on" event lands in the ledger
    answers.set(s.otx, async () => {
      const fresh = mapping.mapIapVerify(
        "apple",
        { originalTransactionId: s.otx, status: "active", startedAt: new Date(), expiresAt: new Date(s.expiresAt.getTime() + 1_000), autoRenew: true },
        "CREATOR",
      );
      await tenantContext.runWithTenant(s.tenantId, () => ledger.recordEntitlementEvent({ tenantId: s.tenantId, ...fresh, planTier: "CREATOR" }));
      return { status: "active", expiresAt: s.expiresAt, autoRenew: false };
    });
    const r = await run({ tenantId: s.tenantId });
    expect(r.skippedChanged).toBe(1);
    expect(r.updated).toBe(0);
    expect((await eventTypes(s.tenantId)).length).toBe(before + 1); // only the fresher /verify event
    expect((await reverifyIds(s.tenantId)).length).toBe(2); // no third sweeper event
    const row = await rowOf(s.rowId);
    expect(row.autoRenew).toBe(true); // row and ledger agree: both still "on"
  });

  // NOTE: this case exercises the fresh tenant-scoped read BEFORE the compare-and-set, not the CAS's own autoRenew term
  // (that one is pinned in reverify-sweeper-297b.test.ts, "R5": the mocked updateMany sees where.autoRenew).
  it("A4/R5: a row whose autoRenew flipped while Apple was being read is not overwritten (skippedChanged)", async () => {
    await reset();
    const s = await seedSub("r5", { endsInMs: H });
    answers.set(s.otx, async () => {
      await db.mobileSubscription.updateMany({ where: { id: s.rowId, tenantId: s.tenantId }, data: { autoRenew: false } }); // the user's own flip
      return { status: "active", expiresAt: s.expiresAt, autoRenew: true, storeEnvironment: "production" };
    });
    const before = (await eventTypes(s.tenantId)).length;
    const r = await run({ tenantId: s.tenantId });
    expect(r.skippedChanged).toBe(1);
    expect((await rowOf(s.rowId)).autoRenew).toBe(false);
    expect((await eventTypes(s.tenantId)).length).toBe(before);
  });

  it("BRA-297b CAS: a /verify write that only moved lastVerifiedAt while Apple was being read wins: the mirror keeps /verify's row", async () => {
    await reset();
    const s = await seedSub("cas-lv", { endsInMs: H });
    const verifiedAt = new Date(Date.now() - 1000);
    answers.set(s.otx, async () => {
      // /verify re-reads the purchase and stamps the row: same status, end and autoRenew, newer lastVerifiedAt
      await db.mobileSubscription.updateMany({ where: { id: s.rowId, tenantId: s.tenantId }, data: { lastVerifiedAt: verifiedAt } });
      return { status: "active", expiresAt: new Date(Date.now() + 30 * DAY), autoRenew: true, storeEnvironment: "production" };
    });
    const before = (await eventTypes(s.tenantId)).length;
    const r = await run({ tenantId: s.tenantId });
    expect(r.skippedChanged).toBe(1);
    expect(r.updated).toBe(0);
    const after = await rowOf(s.rowId);
    expect(after.expiresAt.getTime()).toBe(s.expiresAt.getTime());
    expect(after.lastVerifiedAt.getTime()).toBe(verifiedAt.getTime());
    expect((await eventTypes(s.tenantId)).length).toBe(before);
  });

  it("K1: recovery is asked after every other group (shared budget), and tenant A's recovery never touches tenant B", async () => {
    await reset();
    const recent = await seedSub("rec-ord-recent", { endsInMs: -2 * H });
    const stale = await seedSub("rec-ord-stale", { endsInMs: 20 * DAY, lastVerifiedAgoMs: 8 * DAY });
    const a = await seedClosed("rec-iso-a", { endedAgoMs: 3 * DAY });
    const b = await seedClosed("rec-iso-b", { endedAgoMs: 3 * DAY });
    for (const s of [recent, stale]) answers.set(s.otx, { status: "active", expiresAt: s.expiresAt });
    answers.set(a.otx, { status: "active", expiresAt: new Date(Date.now() + 28 * DAY), storeEnvironment: "production" });
    answers.set(b.otx, new Error("apple down for b"));
    await run({ batch: 200 });
    const order = [recent.otx, stale.otx, a.otx].map((o) => asked.indexOf(o));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect((await rowOf(a.rowId)).status).toBe("active");
    expect(await planOf(a.tenantId)).toBe("INDIVIDUAL");
    expect((await rowOf(b.rowId)).status).toBe("expired");
    expect(await planOf(b.tenantId)).toBe("MANUAL_REVIEW");
  });

  it("K1: shadow counts a recovery (would_recovered) and writes nothing; count mode does not ask Apple", async () => {
    await reset();
    const s = await seedClosed("rec-shadow", { endedAgoMs: 3 * DAY });
    answers.set(s.otx, { status: "active", expiresAt: new Date(Date.now() + 28 * DAY), storeEnvironment: "production" });
    const before = (await eventTypes(s.tenantId)).length;
    const dry = await run({ tenantId: s.tenantId, dryRun: true, shadow: false });
    expect(dry.candidates.d_recovery).toBe(1);
    expect(asked).toEqual([]);
    const r = await run({ tenantId: s.tenantId, dryRun: true, shadow: true });
    expect(r.mode).toBe("shadow");
    expect(r.recovered).toBe(1);
    expect(asked).toEqual([s.otx]);
    expect((await rowOf(s.rowId)).status).toBe("expired");
    expect((await eventTypes(s.tenantId)).length).toBe(before);
    expect(await planOf(s.tenantId)).toBe("MANUAL_REVIEW");
    expect(await db.activityLog.count({ where: { tenantId: s.tenantId, action: "billing.iap.reverify" } })).toBe(0);
  });

  // -------------------------------------------------------------------------------------------------------------------
  // BRA-297b (b) — K3: autoRenew off → on → off in one period
  // -------------------------------------------------------------------------------------------------------------------
  const reverifyIds = async (tenantId: string) =>
    (await eventTypes(tenantId)).filter((e) => e.source_event_id.startsWith("reverify:")).map((e) => e.source_event_id);

  it("K3: autoRenew off → on → off in the same period gives three events with three different ids (the third is not the first)", async () => {
    await reset();
    const s = await seedSub("cycle", { endsInMs: H }); // ending soon → a candidate on every run; the end never changes
    const flip = async (autoRenew: boolean) => {
      answers.set(s.otx, { status: "active", expiresAt: s.expiresAt, autoRenew });
      await run({ tenantId: s.tenantId });
      expect((await rowOf(s.rowId)).autoRenew).toBe(autoRenew);
    };
    await flip(false);
    await flip(true);
    await flip(false);
    const ids = await reverifyIds(s.tenantId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    // the first event kept the plain (pre-change) id
    expect(ids[0]).toBe(
      mapping.mapAppleReverify(
        { originalTransactionId: s.otx, status: "active", startedAt: new Date(), expiresAt: s.expiresAt, autoRenew: false },
        "CREATOR",
        new Date(),
      ).sourceEventId,
    );
    // and it keeps going: another full turn is again two NEW events, never a repeat
    await flip(true);
    await flip(false);
    const more = await reverifyIds(s.tenantId);
    expect(more).toHaveLength(5);
    expect(new Set(more).size).toBe(5);
    // the ledger agrees with the row after the last flip
    const events = await db.entitlementEvent.findMany({ where: { tenantId: s.tenantId, source: "apple" }, orderBy: [{ sourceTimestamp: "desc" }, { id: "desc" }], take: 1 });
    expect(events[0].autoRenew).toBe(false);
  });

  it("K3: a re-delivery of the third change (row mirror lost after the ledger write) is still ONE event", async () => {
    await reset();
    const s = await seedSub("redeliver", { endsInMs: H });
    const flip = async (autoRenew: boolean) => {
      answers.set(s.otx, { status: "active", expiresAt: s.expiresAt, autoRenew });
      await run({ tenantId: s.tenantId });
    };
    await flip(false);
    await flip(true);
    await flip(false);
    expect(await reverifyIds(s.tenantId)).toHaveLength(3);
    // simulate the lost mirror: the row still says "on" while the ledger already holds the third event
    await db.mobileSubscription.update({ where: { id: s.rowId }, data: { autoRenew: true } });
    await run({ tenantId: s.tenantId });
    await run({ tenantId: s.tenantId });
    expect(await reverifyIds(s.tenantId)).toHaveLength(3);
    expect((await rowOf(s.rowId)).autoRenew).toBe(false);
  });

  it("K3: events written before this change are never doubled: an old plain-id event of the same state is reused, not rewritten", async () => {
    await reset();
    const s = await seedSub("oldid", { endsInMs: H });
    // an older sweeper already wrote the "off" event (plain id) and the row mirror was lost
    const old = mapping.mapAppleReverify(
      { originalTransactionId: s.otx, status: "active", startedAt: new Date(), expiresAt: s.expiresAt, autoRenew: false },
      "CREATOR",
      new Date(Date.now() - 60_000),
    );
    await tenantContext.runWithTenant(s.tenantId, () => ledger.recordEntitlementEvent({ tenantId: s.tenantId, ...old, planTier: "CREATOR" }));
    answers.set(s.otx, { status: "active", expiresAt: s.expiresAt, autoRenew: false });
    await run({ tenantId: s.tenantId });
    expect(await reverifyIds(s.tenantId)).toEqual([old.sourceEventId]);
    expect((await rowOf(s.rowId)).autoRenew).toBe(false);
  });
});
