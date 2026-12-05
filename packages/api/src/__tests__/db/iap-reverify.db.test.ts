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
 *  10. dry-run counts only; flag off does nothing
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
    storeEnvironment?: "production" | "sandbox";
  };

  /** Fake Apple: id → answer (function = computed at call time) or an Error to throw. */
  let answers: Map<string, Answer | Error | (() => Promise<Answer>)>;
  let asked: string[];
  const verify = async (otx: string) => {
    asked.push(otx);
    const a = answers.get(otx);
    // a row of another test in a shared database: an answer that is always held (never an error, never a write)
    if (!a) return { originalTransactionId: otx, status: "paused" as const, startedAt: new Date(), expiresAt: new Date(), autoRenew: false };
    if (a instanceof Error) throw a;
    const r = typeof a === "function" ? await a() : a;
    return {
      originalTransactionId: otx,
      status: r.status,
      startedAt: new Date(Date.now() - 60 * DAY),
      expiresAt: r.expiresAt,
      autoRenew: r.autoRenew ?? true,
      ...(r.storeEnvironment ? { storeEnvironment: r.storeEnvironment } : {}),
    };
  };
  const run = (extra: Record<string, unknown> = {}) =>
    tenantContext.runWithoutTenant("test:iap-reverify", () =>
      sweeper.sweepIapReverify({
        enabled: true,
        dryRun: false,
        configured: true,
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
    await db.mobileSubscription.updateMany({ where: { tenantId: { in: tenants } }, data: { status: "expired" } });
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
    expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
    expect((await eventTypes(s.tenantId)).map((e) => e.type)).not.toContain("revoke");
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
    ];
    for (const [label, answer] of cases) {
      const s = await seedSub(`unc-${label}`, { endsInMs: -2 * H });
      if (answer) answers.set(s.otx, answer);
      const before = (await eventTypes(s.tenantId)).length;
      await run({ tenantId: s.tenantId });
      const row = await rowOf(s.rowId);
      expect(row.status, label).toBe("active");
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
    const closed = await seedSub("ord-closed", { endsInMs: -2 * H });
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

  it("dry-run counts only (no Apple call, no write); flag off does nothing", async () => {
    await reset();
    const s = await seedSub("dry", { endsInMs: -2 * H });
    answers.set(s.otx, { status: "revoked", expiresAt: new Date(Date.now() - 2 * H) });
    const dry = await run({ dryRun: true });
    expect(dry.candidates.a_lapsed_recent).toBeGreaterThanOrEqual(1);
    expect(asked).toEqual([]);
    expect((await rowOf(s.rowId)).status).toBe("active");
    const off = await run({ enabled: false });
    expect(off.enabled).toBe(false);
    expect(asked).toEqual([]);
    expect(await planOf(s.tenantId)).toBe("INDIVIDUAL");
  });
});
