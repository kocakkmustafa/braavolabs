/**
 * AJS-10 (BRA-413) — production Telegram job store on real Postgres (TEST_DATABASE_URL, else skip).
 * telegramJobStore.take runs in the authority transaction as the runtime role (aicos_app when
 * TEST_RUNTIME_DATABASE_URL is set) under tenant RLS: it locks the stored private CREATE_JOB update
 * and its consent, holds the live link FOR SHARE, and consumes both once, even when jobs/start
 * refuses. Synthetic rows and start only; no route, bot or provider call.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;
const BOT = "7001";
const MESSAGE = "Haftalık raporu hazırla";
const PLAN = "v1:" + "b".repeat(64);

d("Telegram job store consumes the stored update and consent once (real Postgres)", () => {
  let db: PrismaClient;
  const tenants: string[] = [];
  let mod: typeof import("../../modules/telegram/jobs");
  let store: typeof import("../../modules/telegram/job-store");
  let lib: typeof import("../../lib/db");
  let ctx: typeof import("../../lib/tenant-context");
  let chat = 100_000 + Math.floor(Math.random() * 1_000_000);

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    mod = await import("../../modules/telegram/jobs");
    store = await import("../../modules/telegram/job-store");
    lib = await import("../../lib/db");
    ctx = await import("../../lib/tenant-context");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
    await lib?.prisma.$disconnect();
  });

  async function seed(opts: { consent?: boolean; message?: string; chatType?: string } = {}) {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const companyId = randomUUID();
    const sessionId = "phone-" + randomUUID();
    const updateId = "u-" + randomUUID();
    const chatId = String(chat++);
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "T-tg", slug: `t-tgs-${tenantId.slice(0, 8)}`, plan: "INDIVIDUAL" } });
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "OWNER" } });
    await db.company.create({ data: { id: companyId, tenantId, name: "C", slug: `c-${companyId.slice(0, 8)}`, status: "ACTIVE",
      members: { create: { tenantId, userId, role: "OWNER" } } } });
    const now = Date.now();
    const link = await db.telegramLink.create({ data: { tenantId, botId: BOT, chatId, senderId: chatId, userId,
      phoneSessionId: sessionId, verifiedAt: new Date(now - 60_000), expiresAt: new Date(now + 600_000) } });
    await db.telegramUpdate.create({ data: { tenantId, botId: BOT, updateId, linkId: link.id, chatType: opts.chatType ?? "private",
      issuedAt: new Date(now - 2_000), message: opts.message ?? MESSAGE, operation: "CREATE_JOB", companyId, taskId: "task-1" } });
    if (opts.consent !== false) {
      await db.telegramJobConsent.create({ data: { tenantId, linkId: link.id, botId: BOT, updateId, companyId, taskId: "task-1",
        phoneUserId: userId, phoneSessionId: sessionId, messageDigest: createHash("sha256").update(MESSAGE).digest("hex"),
        planHash: PLAN, confirmedAt: new Date(now - 1_000), expiresAt: new Date(now + 60_000) } });
    }
    return { tenantId, userId, companyId, sessionId, updateId, linkId: link.id };
  }

  const consumed = async (s: { tenantId: string; updateId: string }) => {
    const u = await db.telegramUpdate.findUnique({ where: { tenantId_botId_updateId: { tenantId: s.tenantId, botId: BOT, updateId: s.updateId } } });
    const c = await db.telegramJobConsent.findFirst({ where: { tenantId: s.tenantId, botId: BOT, updateId: s.updateId } });
    return { update: u?.consumedAt ?? null, consent: c?.consumedAt ?? null };
  };
  const outcome = async (s: { tenantId: string; updateId: string }) => (await db.telegramUpdate.findUniqueOrThrow({
    where: { tenantId_botId_updateId: { tenantId: s.tenantId, botId: BOT, updateId: s.updateId } } })).outcome;

  function source(answer: () => Promise<number>) {
    const calls: unknown[] = [];
    const s = store.telegramJobStore({ botId: BOT, transaction: lib.tenantTx as never,
      start: async (actor, body) => { calls.push({ actor, body }); return answer(); } });
    return { s, calls };
  }

  it("creates once from the stored rows, consumes both, and a replay cannot start again", async () => {
    const s = await seed();
    const { s: src, calls } = source(async () => 201);
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ actor: { tenantId: s.tenantId, userId: s.userId, sessionId: s.sessionId },
      body: { message: MESSAGE, workspaceId: s.companyId, planHash: PLAN } });
    const after = await consumed(s);
    expect(after.update).toBeInstanceOf(Date);
    expect(after.consent?.getTime()).toBe(after.update?.getTime());
    expect(await outcome(s)).toBe("started");
    // The outcome is written once.
    await expect(ctx.runWithTenant(s.tenantId, () => lib.tenantTx(tx => src.settle!(tx as never, s.tenantId, s.updateId, "start_refused"))))
      .rejects.toThrow("Telegram outcome not recorded");
    expect(await outcome(s)).toBe("started");
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("keeps the consumption when jobs/start refuses", async () => {
    const s = await seed();
    const { s: src, calls } = source(async () => 409);
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(false);
    expect(calls).toHaveLength(1);
    expect(await outcome(s)).toBe("start_refused");
    const after = await consumed(s);
    expect(after.update).toBeInstanceOf(Date);
    expect(after.consent).toBeInstanceOf(Date);
  });

  it("two concurrent takes of one update start exactly once", async () => {
    const s = await seed();
    const { s: src, calls } = source(async () => { await new Promise(r => setTimeout(r, 200)); return 201; });
    const results = await Promise.all([1, 2].map(() => ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))));
    expect(results.sort()).toEqual([false, true]);
    expect(calls).toHaveLength(1);
  });

  it("without a consent, or for a group chat, nothing starts and nothing is consumed", async () => {
    for (const opts of [{ consent: false }, { chatType: "group" }]) {
      const s = await seed(opts);
      const { s: src, calls } = source(async () => 201);
      expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(false);
      expect(calls).toHaveLength(0);
      expect(await consumed(s)).toEqual({ update: null, consent: null });
    }
  });

  it("a revoked link or consent refuses without consuming", async () => {
    const a = await seed();
    await db.telegramLink.updateMany({ where: { tenantId: a.tenantId, id: a.linkId }, data: { revokedAt: new Date() } });
    const b = await seed();
    await db.telegramJobConsent.updateMany({ where: { tenantId: b.tenantId, updateId: b.updateId }, data: { revokedAt: new Date() } });
    for (const s of [a, b]) {
      const { s: src, calls } = source(async () => 201);
      expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(false);
      expect(calls).toHaveLength(0);
      expect(await consumed(s)).toEqual({ update: null, consent: null });
    }
  });

  it("another tenant's transaction cannot see or consume the update", async () => {
    const s = await seed();
    const other = await seed();
    const { s: src, calls } = source(async () => 201);
    expect(await ctx.runWithTenant(other.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(false);
    expect(calls).toHaveLength(0);
    expect(await consumed(s)).toEqual({ update: null, consent: null });
  });

  // Row-level security itself (not only the tenant filter): another tenant's
  // transaction passes the victim's tenant id to take. Only the restricted
  // runtime role is subject to RLS (the owner bypasses it), so aicos_app only.
  (hasRuntimeRoleDb ? it : it.skip)("RLS hides another tenant's update even when take is asked for it", async () => {
    const s = await seed();
    const other = await seed();
    const { s: src } = source(async () => 201);
    const taken = await ctx.runWithTenant(other.tenantId, () => lib.tenantTx(tx => src.take(tx as never, s.tenantId, s.updateId)));
    expect(taken).toBeNull();
    expect(await consumed(s)).toEqual({ update: null, consent: null });
  });

  it("a stored message that differs from the confirmed digest is consumed and refused", async () => {
    const s = await seed({ message: "Başka bir iş" });
    const { s: src, calls } = source(async () => 201);
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(false);
    expect(calls).toHaveLength(0);
    const after = await consumed(s);
    expect(after.update).toBeInstanceOf(Date);
    expect(after.consent).toBeInstanceOf(Date);
  });

  it("records an ambiguous start and a message refused after consumption", async () => {
    const a = await seed();
    const thrown = source(async () => { throw new Error("connection lost"); });
    expect(await ctx.runWithTenant(a.tenantId, () => mod.createTelegramJob(thrown.s, a.updateId))).toBe(false);
    expect(await outcome(a)).toBe("start_ambiguous");
    const b = await seed({ message: "Başka bir iş" });
    const refused = source(async () => 201);
    expect(await ctx.runWithTenant(b.tenantId, () => mod.createTelegramJob(refused.s, b.updateId))).toBe(false);
    expect(await outcome(b)).toBe("authority_refused");
  });

  it("gives up after the lock limit, consuming nothing, and the limit ends with the transaction", async () => {
    const s = await seed();
    const { s: src, calls } = source(async () => 201);
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let locked!: () => void;
    const ready = new Promise<void>(r => { locked = r; });
    const holder = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM telegram_links WHERE id = ${s.linkId}::uuid FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 20_000 });
    await ready;
    const began = Date.now();
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(false);
    const waited = Date.now() - began;
    release();
    await holder;
    expect(waited).toBeGreaterThanOrEqual(store.LOCK_TIMEOUT_MS - 100);
    expect(waited).toBeLessThan(store.LOCK_TIMEOUT_MS + 5_000);
    expect(calls).toHaveLength(0);
    expect(await consumed(s)).toEqual({ update: null, consent: null });
    // Still usable: the next attempt starts it.
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(true);
    const [after] = await ctx.runWithTenant(s.tenantId, () => lib.tenantTx(tx => tx.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`));
    expect(after.lock_timeout).not.toBe("5s");
  }, 30_000);

  it("a third simultaneous creation is refused before its consent is spent", async () => {
    const seeds = [await seed(), await seed(), await seed()];
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const { s: src, calls } = source(async () => { await held; return 201; });
    const create = (s: { tenantId: string; updateId: string }) => ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId));
    const first = seeds.slice(0, mod.MAX_STARTING).map(create);
    await expect.poll(() => calls.length).toBe(mod.MAX_STARTING);
    await expect(create(seeds[2])).rejects.toThrow(mod.NotTried);
    expect(await consumed(seeds[2])).toEqual({ update: null, consent: null });
    release();
    expect(await Promise.all(first)).toEqual([true, true]);
    expect(await create(seeds[2])).toBe(true);
  });

  it("a link revoke waits until jobs/start answered and the transaction committed", async () => {
    const s = await seed();
    const order: string[] = [];
    let revoke: Promise<unknown> | undefined;
    const { s: src } = source(async () => {
      revoke = db.telegramLink.updateMany({ where: { tenantId: s.tenantId, id: s.linkId }, data: { revokedAt: new Date() } })
        .then(() => { order.push("revoked"); }, (e: unknown) => { order.push(`failed ${String(e)}`); });
      await new Promise(r => setTimeout(r, 400));
      order.push("created");
      return 201;
    });
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(src, s.updateId))).toBe(true);
    await revoke;
    // Without FOR SHARE OF the link the revoke finishes within milliseconds, before "created".
    expect(order).toEqual(["created", "revoked"]);
  });

  it("refuses an invalid bot id at construction", () => {
    expect(() => store.telegramJobStore({ botId: "0", transaction: lib.tenantTx as never, start: async () => 201 })).toThrow();
  });
});
