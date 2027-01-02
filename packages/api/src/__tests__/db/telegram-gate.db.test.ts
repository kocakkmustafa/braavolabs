/**
 * ENT-05 b (BRA-412) — the durable Telegram owner check of telegramGate on real Postgres
 * (TEST_DATABASE_URL, else skip). telegramGateStore runs in the decision transaction as aicos_pairing
 * under tenant RLS (as the owner role in the owner run); revokes and relinks come from a second
 * connection. The paired review and the signed decision are stand-ins (the real ones run in
 * phone-permission.db.test.ts); the decision stand-in writes a real row, so a rollback is visible.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import type { TelegramAuthority } from "../../modules/telegram/gate";
import { LOCK_TIMEOUT_MS } from "../../modules/telegram/job-store";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient } from "./db-harness";

type Tx = Prisma.TransactionClient;
const paired = vi.hoisted(() => ({ review: vi.fn(), commit: vi.fn() }));
vi.mock("../../lib/paired-outbox", () => ({ readPairedReview: paired.review, commitPairedDecision: paired.commit }));

const woken = vi.hoisted(() => vi.fn());
vi.mock("../../lib/lock-wake", async (orig) => ({ ...await orig<object>(), wakeAfterClose: woken }));
bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;
const BOT = "7002";

d("telegramGate holds the durable channel link through commit (real Postgres)", () => {
  let db: PrismaClient;
  const tenants: string[] = [];
  let gate: typeof import("../../modules/telegram/gate");
  let store: typeof import("../../modules/telegram/gate-store");
  let lib: typeof import("../../lib/db");
  let ctx: typeof import("../../lib/tenant-context");
  const phones = new Map<string, string>();
  let pairing: AuthorityTransaction;
  let disconnect: (() => Promise<void>) | undefined;
  let chat = 5_000_000 + Math.floor(Math.random() * 1_000_000_000);

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    gate = await import("../../modules/telegram/gate");
    store = await import("../../modules/telegram/gate-store");
    lib = await import("../../lib/db");
    ctx = await import("../../lib/tenant-context");
    pairing = lib.tenantTx as AuthorityTransaction;
    if (hasRuntimeRoleDb) {
      vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
      vi.stubEnv("PAIRING_DATABASE_URL", process.env.TEST_PAIRING_DATABASE_URL!);
      const { bootstrapPairing } = await import("../../lib/pairing-bootstrap");
      const executor = (await bootstrapPairing())!;
      pairing = executor.transaction;
      disconnect = executor.disconnect;
    }
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
    await disconnect?.();
    await lib?.prisma.$disconnect();
  });
  beforeEach(() => { vi.stubEnv("PAIRED_PHONE_DECISIONS", "true"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

  async function seed(operation: "STATUS" | "APPROVED" | "REJECTED" = "APPROVED", sessionMs = 200_000) {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const sessionId = "phone-" + randomUUID();
    const updateId = "g-" + randomUUID();
    const chatId = String(chat++);
    const approvalId = "p16_" + randomUUID();
    tenants.push(tenantId);
    phones.set(updateId, sessionId);
    await db.tenant.create({ data: { id: tenantId, name: "T-tgg", slug: `t-tgg-${tenantId.slice(0, 8)}`, plan: "INDIVIDUAL" } });
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "OWNER" } });
    const now = Date.now();
    await db.pairingSession.create({ data: { id: sessionId, tenantId, userId, side: "phone",
      authenticatedAt: new Date(now - 70_000), expiresAt: new Date(now + sessionMs) } });
    const linkData = { tenantId, botId: BOT, chatId, senderId: chatId, userId, phoneSessionId: sessionId,
      verifiedAt: new Date(now - 60_000), expiresAt: new Date(now + 600_000) };
    const link = await db.telegramLink.create({ data: linkData });
    await db.telegramUpdate.create({ data: { tenantId, botId: BOT, updateId, linkId: link.id, chatType: "private",
      issuedAt: new Date(now - 2_000), message: "/status", operation, companyId: "c", approvalId } });
    paired.review.mockResolvedValue({ nonce: "a".repeat(32), deviceId: "device", keyId: "key",
      action: { toolName: "test", amountUsd: 1, input: null },
      binding: { approvalId, recipientUserId: userId, tenantId, phoneSessionId: sessionId, ownerSessionId: "owner",
        companyId: "c", pipelineId: "p", localActionId: "act", runId: "run", actionHash: "v1:" + "c".repeat(64),
        claimedAt: new Date(now - 5_000), expiresAt: new Date(now + 90_000), surface: "cli", revokedAt: null } });
    return { tenantId, userId, sessionId, updateId, linkId: link.id, linkData };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The signed write, observable from another connection only after commit. */
  function signedWrite(s: Seeded, during: () => Promise<unknown> = async () => undefined) {
    paired.commit.mockImplementation(async (tx: Tx) => {
      await tx.activityLog.create({ data: { tenantId: s.tenantId, actor: s.userId, action: "test.signed_decision", resource: "test" }, select: { id: true } });
      await during();
      return true;
    });
  }
  const outcome = async (s: Seeded) => (await db.telegramUpdate.findUniqueOrThrow({
    where: { tenantId_botId_updateId: { tenantId: s.tenantId, botId: BOT, updateId: s.updateId } } })).outcome;
  const state = async (s: Seeded) => ({
    decided: await db.activityLog.count({ where: { tenantId: s.tenantId, action: "test.signed_decision" } }),
    consumed: Boolean((await db.telegramUpdate.findUniqueOrThrow({
      where: { tenantId_botId_updateId: { tenantId: s.tenantId, botId: BOT, updateId: s.updateId } } })).consumedAt),
  });
  const revoke = (s: Seeded) => db.telegramLink.updateMany({
    where: { tenantId: s.tenantId, id: s.linkId, revokedAt: null }, data: { revokedAt: new Date() } });
  const relink = async (s: Seeded) => { await revoke(s); await db.telegramLink.create({ data: { ...s.linkData, verifiedAt: new Date() } }); };
  /** The real store; only the approval's phone session comes from here, because the paired approval is a stand-in. */
  const durable = (): TelegramAuthority => {
    const real = store.telegramGateStore({ botId: BOT, transaction: pairing });
    return { ...real, async peek(tx, updateId) {
      const seen = await real.peek(tx, updateId);
      return seen && { ...seen, sessionId: phones.get(updateId)! };
    } };
  };
  const run = (s: Seeded, source: TelegramAuthority, decision: "APPROVED" | "REJECTED" | null = "APPROVED") =>
    ctx.runWithTenant(s.tenantId, () => gate.telegramGate(source, s.updateId,
      decision ? { actor: { tenantId: s.tenantId, userId: s.userId, sessionId: s.sessionId },
        choice: { confirmed: true, decision, envelope: {} } } : undefined));

  /**
   * take without its own link lock, so that only current() stands between a revoke and the decision.
   * With the real take a revoke cannot commit in between at all (the waiting tests below).
   */
  function takeWithoutLinkLock(s: Seeded): TelegramAuthority {
    const real = durable();
    return { ...real, async take(tx, updateId) {
      const where = { tenantId_botId_updateId: { tenantId: s.tenantId, botId: BOT, updateId } };
      const u = await tx.telegramUpdate.findUniqueOrThrow({ where, include: { link: true } });
      await tx.telegramUpdate.update({ where, data: { consumedAt: new Date() } });
      const l = u.link;
      return {
        event: { updateId, botId: BOT, chatId: l.chatId, senderId: l.senderId, bindingId: l.id, chatType: "private",
          issuedAt: u.issuedAt, approvalId: u.approvalId!, operation: u.operation as "APPROVED" },
        owner: { bindingId: l.id, botId: BOT, chatId: l.chatId, senderId: l.senderId, verifiedAt: l.verifiedAt,
          expiresAt: l.expiresAt, revokedAt: null, phone: { tenantId: l.tenantId, userId: l.userId, sessionId: l.phoneSessionId } },
      };
    } };
  }

  it("commits one decision from the stored event and link; a replay finds nothing", async () => {
    const s = await seed();
    signedWrite(s);
    woken.mockClear();
    expect(await run(s, durable())).toMatchObject({ status: "APPROVED" });
    expect(await state(s)).toEqual({ decided: 1, consumed: true });
    expect(await run(s, durable())).toBeNull();
    expect(woken).toHaveBeenCalledOnce();
    expect(await state(s)).toEqual({ decided: 1, consumed: true });
    expect(await outcome(s)).toBe("approved");
  });

  it("a sign-out of the session that made the link rolls the decision back; its mere expiry does not", async () => {
    const s = await seed();
    signedWrite(s, () => db.pairingSession.update({ where: { id: s.sessionId }, data: { revokedAt: new Date() } }));
    expect(await run(s, durable())).toBeNull();
    expect(await state(s)).toEqual({ decided: 0, consumed: false });
    expect(await outcome(s)).toBeNull();
    const late = await seed("APPROVED", -1_000);
    signedWrite(late);
    expect(await run(late, durable())).toMatchObject({ status: "APPROVED" });
  });

  it("answers a status request from the stored event without any decision", async () => {
    woken.mockClear();
    const s = await seed("STATUS");
    expect(await run(s, durable(), null)).toMatchObject({ status: "PENDING" });
    expect(paired.commit).not.toHaveBeenCalled();
    expect(await outcome(s)).toBe("status_pending");
    expect(await state(s)).toEqual({ decided: 0, consumed: true });
    expect(woken).not.toHaveBeenCalled();
  });

  it.each([["revoked", revoke], ["relinked", relink]] as const)(
    "rolls the decision back when the link is %s by another connection during verification", async (_, change) => {
      const s = await seed();
      signedWrite(s, () => change(s));
      expect(await run(s, takeWithoutLinkLock(s))).toBeNull();
      // The change is committed; the signed write and the event's consumption are not.
      expect((await db.telegramLink.findUniqueOrThrow({ where: { id: s.linkId } })).revokedAt).toBeInstanceOf(Date);
      expect(await state(s)).toEqual({ decided: 0, consumed: false });
    });

  it("the same unlocked take commits when nothing changed (control)", async () => {
    const s = await seed();
    signedWrite(s);
    expect(await run(s, takeWithoutLinkLock(s))).toMatchObject({ status: "APPROVED" });
    expect(await state(s)).toEqual({ decided: 1, consumed: true });
  });

  it("a revoke after current() waits until the decision committed", async () => {
    const s = await seed();
    signedWrite(s);
    const seen: number[] = [];
    let revoked: Promise<unknown> | undefined;
    const base = takeWithoutLinkLock(s);
    const source: TelegramAuthority = { ...base, async current(tx, bindingId) {
      const owner = await base.current(tx, bindingId);
      // Reads the committed decision only once the revoke got through.
      revoked = revoke(s).then(async () => { seen.push((await state(s)).decided); });
      await new Promise(r => setTimeout(r, 400));
      expect(seen).toEqual([]);
      return owner;
    } };
    expect(await run(s, source)).toMatchObject({ status: "APPROVED" });
    await revoked;
    expect(seen).toEqual([1]);
  });

  it("with the durable take a revoke during verification waits for the decision too", async () => {
    const s = await seed();
    const seen: number[] = [];
    let revoked: Promise<unknown> | undefined;
    signedWrite(s, async () => {
      revoked = revoke(s).then(async () => { seen.push((await state(s)).decided); });
      await new Promise(r => setTimeout(r, 400));
      expect(seen).toEqual([]);
    });
    expect(await run(s, durable())).toMatchObject({ status: "APPROVED" });
    await revoked;
    expect(seen).toEqual([1]);
  });

  it("refuses a link revoked before, a job event, and another tenant, consuming nothing", async () => {
    const revokedFirst = await seed();
    await revoke(revokedFirst);
    signedWrite(revokedFirst);
    expect(await run(revokedFirst, durable())).toBeNull();
    expect(await state(revokedFirst)).toEqual({ decided: 0, consumed: false });

    const s = await seed();
    const other = await seed();
    expect(await ctx.runWithTenant(other.tenantId, () => gate.telegramGate(durable(), s.updateId,
      { actor: { tenantId: other.tenantId, userId: other.userId, sessionId: other.sessionId },
        choice: { confirmed: true, decision: "APPROVED", envelope: {} } }))).toBeNull();
    expect(await state(s)).toEqual({ decided: 0, consumed: false });

    const job = "g-" + randomUUID();
    await db.telegramUpdate.create({ data: { tenantId: s.tenantId, botId: BOT, updateId: job, linkId: s.linkId,
      chatType: "private", issuedAt: new Date(), message: "x", operation: "CREATE_JOB", companyId: "c", taskId: "t" } });
    expect(await ctx.runWithTenant(s.tenantId, () => gate.telegramGate(durable(), job))).toBeNull();
  });

  it("gives up after the lock limit without deciding or consuming", async () => {
    const s = await seed();
    signedWrite(s);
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
    const answer = await run(s, durable());
    const waited = Date.now() - began;
    release();
    await holder;
    expect(answer).toBeNull();
    expect(waited).toBeGreaterThanOrEqual(LOCK_TIMEOUT_MS - 100);
    expect(waited).toBeLessThan(LOCK_TIMEOUT_MS + 3_000);
    expect(await state(s)).toEqual({ decided: 0, consumed: false });
  }, 30_000);

  // The owner role bypasses RLS, so only the restricted role shows this.
  (hasRuntimeRoleDb ? it : it.skip)("RLS hides another tenant's link from current()", async () => {
    const s = await seed();
    const other = await seed();
    const visible = (tenantId: string) => ctx.runWithTenant(s.tenantId, () => pairing(async tx => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return durable().current(tx, s.linkId);
    }));
    expect(await visible(s.tenantId)).toMatchObject({ bindingId: s.linkId });
    expect(await visible(other.tenantId)).toBeNull();
  });
});
