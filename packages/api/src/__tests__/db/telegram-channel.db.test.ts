/**
 * AJS-10 c (BRA-413) — Telegram intake and phone confirmation over HTTP on real Postgres and Redis
 * (TEST_DATABASE_URL and TEST_REDIS_URL, else skip). The routes run as the runtime role; phone
 * sessions go through the real aicos_pairing executor in the aicos_app run and through the owner
 * connection in the owner run. Synthetic Telegram updates and jobs/start only.
 */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb && process.env.TEST_REDIS_URL ? describe : describe.skip;
const BOT = "7003";
const SECRET = "synthetic_webhook_secret_0123456789abcdef";
const PLAN = "v1:" + "d".repeat(64);
const TEXT = "Haftalık raporu hazırla";
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

d("Telegram intake and phone confirmation (real Postgres)", () => {
  let db: PrismaClient;
  let base: string;
  let close: () => void;
  let pairing: AuthorityTransaction;
  let disconnect: (() => Promise<void>) | undefined;
  let lib: typeof import("../../lib/db");
  let ctx: typeof import("../../lib/tenant-context");
  let auth: typeof import("../../modules/auth/pairing-sessions");
  let webhook: typeof import("../../modules/telegram/webhook");
  let hashPassword: typeof import("../../modules/auth/password-hash").hashPassword;
  let shutdownPasswordPool: typeof import("../../modules/auth/password-hash").shutdownPasswordPool;
  const tenants: string[] = [];
  const routes = new Map<string, string>();
  const start = vi.fn<(actor: unknown, body: unknown) => Promise<number>>();
  let chat = 9_000_000 + Math.floor(Math.random() * 1_000_000_000);
  let nextUpdate = 1 + Math.floor(Math.random() * 1_000_000_000);

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
    vi.stubEnv("RLS_BIND_SYSTEM_SCOPE", "true");
    db = makeClient();
    await db.$connect();
    lib = await import("../../lib/db");
    ctx = await import("../../lib/tenant-context");
    auth = await import("../../modules/auth/pairing-sessions");
    webhook = await import("../../modules/telegram/webhook");
    ({ hashPassword, shutdownPasswordPool } = await import("../../modules/auth/password-hash"));
    const credentials = await import("../../lib/device-credential-store");
    if (hasRuntimeRoleDb) {
      vi.stubEnv("PAIRING_DATABASE_URL", process.env.TEST_PAIRING_DATABASE_URL!);
      const { bootstrapPairing } = await import("../../lib/pairing-bootstrap");
      const executor = (await bootstrapPairing())!;
      pairing = executor.transaction;
      disconnect = executor.disconnect;
    } else {
      pairing = lib.tenantTx as AuthorityTransaction;
      auth.configurePairingSessions(pairing);
      credentials.configureCredentialExecutor(pairing);
    }
    const { capturePairingHandle } = await import("../../modules/device-pairing/handle");
    const { telegramRouter } = await import("../../modules/telegram/router");
    // Routing goes through the injected port; the default lookup has its own test below.
    const route = async (_bot: string, chatId: string) => routes.get(chatId) ?? null;
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(capturePairingHandle, express.json());
    app.use("/t", telegramRouter({ botId: BOT, secret: SECRET, route, start: () => start }));
    app.use("/consent-only", telegramRouter({ botId: BOT, secret: SECRET, route }));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(async () => {
    close?.();
    await dropTenants(db, tenants);
    await db.$disconnect();
    await disconnect?.();
    await lib?.prisma.$disconnect();
    (await import("../../lib/redis")).redis.disconnect();
    await shutdownPasswordPool?.();
    vi.unstubAllEnvs();
  });
  beforeEach(() => { start.mockReset().mockResolvedValue(201); });

  async function phoneSession(tenantId: string, userId: string, password: string, side: "phone" | "owner" = "phone") {
    const handle = await ctx.runWithTenant(tenantId, () => auth.startPairingSession({ tenantId, userId }, side, password));
    const { id } = await db.pairingSession.findFirstOrThrow({ where: { tenantId, userId, side }, orderBy: { authenticatedAt: "desc" } });
    return { handle: handle!, sessionId: id };
  }

  async function seed(companies = 1) {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const password = randomUUID();
    const chatId = chat++;
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "T-tgc", slug: `t-tgc-${tenantId.slice(0, 8)}`, plan: "INDIVIDUAL" } });
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "OWNER",
      emailVerifiedAt: new Date(), passwordHash: await hashPassword(password, 4) } });
    const companyIds = Array.from({ length: companies }, () => randomUUID());
    for (const id of companyIds) {
      await db.company.create({ data: { id, tenantId, name: "C", slug: `c-${id.slice(0, 8)}`, status: "ACTIVE",
        members: { create: { tenantId, userId, role: "OWNER" } } } });
    }
    const phone = await phoneSession(tenantId, userId, password);
    const link = await db.telegramLink.create({ data: { tenantId, botId: BOT, chatId: String(chatId), senderId: String(chatId), userId,
      phoneSessionId: phone.sessionId, verifiedAt: new Date(Date.now() - 120_000), expiresAt: new Date(Date.now() + 600_000) } });
    routes.set(String(chatId), tenantId);
    return { tenantId, userId, password, chatId, companyId: companyIds[0], ...phone, linkId: link.id };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const update = (chatId: number, text = `/job ${TEXT}`, message: object = {}) => ({ update_id: nextUpdate++, message: {
    message_id: 1, date: Math.floor(Date.now() / 1000) - 1, text,
    chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false, first_name: "x" }, ...message } });
  const deliver = async (body: unknown, secret: string | null = SECRET, prefix = "/t") => (await fetch(base + prefix + "/webhook", {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(secret === null ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret }) },
  })).status;
  const stored = (s: Seeded) => db.telegramUpdate.findMany({ where: { tenantId: s.tenantId }, orderBy: { receivedAt: "asc" } });

  async function call(s: Seeded, path: string, body: unknown = {}, handle = s.handle, prefix = "/t") {
    const res = await fetch(base + prefix + path, { method: "POST", body: JSON.stringify(body), headers: {
      "content-type": "application/json", "x-forwarded-proto": "https", ...(handle ? { "x-braavo-pairing-handle": handle } : {}),
      authorization: "Bearer " + jwt.sign({ tenantId: s.tenantId, userId: s.userId, role: "OWNER" }, process.env.JWT_SECRET!) } });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }
  const confirmation = (s: Seeded, updateId: string, change: object = {}) => ({
    updateId, companyId: s.companyId, messageDigest: sha(TEXT), planHash: PLAN, confirmed: true, ...change });
  async function waitingJob(s: Seeded) {
    const u = update(s.chatId);
    expect(await deliver(u)).toBe(200);
    return String(u.update_id);
  }
  const consents = (s: Seeded) => db.telegramJobConsent.findMany({ where: { tenantId: s.tenantId } });
  const outcome = async (s: Seeded, updateId: string) => (await db.telegramUpdate.findUniqueOrThrow({
    where: { tenantId_botId_updateId: { tenantId: s.tenantId, botId: BOT, updateId } } })).outcome;

  it("stores a verified job message once, whatever Telegram repeats, and logs no text", async () => {
    const s = await seed();
    const u = update(s.chatId);
    expect(await Promise.all([deliver(u), deliver(u), deliver(u)])).toEqual([200, 200, 200]);
    const rows = await stored(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ botId: BOT, updateId: String(u.update_id), linkId: s.linkId, chatType: "private",
      message: TEXT, operation: "CREATE_JOB", companyId: s.companyId, taskId: `telegram:${BOT}:${u.update_id}`,
      approvalId: null, consumedAt: null, outcome: null });
    const log = await db.activityLog.findMany({ where: { tenantId: s.tenantId, action: "telegram.update_stored" } });
    expect(log).toHaveLength(1);
    expect(JSON.stringify(log)).not.toContain(TEXT);
    expect(JSON.stringify(log)).not.toContain(String(s.chatId));
  });

  it("stores a status request with its approval id", async () => {
    const s = await seed();
    const approvalId = "p16_" + randomUUID();
    expect(await deliver(update(s.chatId, `/status ${approvalId}`))).toBe(200);
    expect(await stored(s)).toMatchObject([{ operation: "STATUS", approvalId, taskId: null }]);
  });

  it("refuses a missing or wrong secret before reading the message", async () => {
    const s = await seed();
    for (const secret of [null, "", SECRET.slice(1), SECRET + "x"]) expect(await deliver(update(s.chatId), secret)).toBe(401);
    expect(await stored(s)).toEqual([]);
  });

  it("acknowledges but does not store anything else", async () => {
    const s = await seed();
    const now = Math.floor(Date.now() / 1000);
    for (const body of [
      update(s.chatId, "merhaba"), update(s.chatId, "/job   "), update(s.chatId, "/jobs x"), update(s.chatId, "/job a\0b"),
      update(s.chatId, "/status p16_x"), update(chat++),
      update(s.chatId, undefined, { chat: { id: -100123, type: "supergroup" } }),
      update(s.chatId, undefined, { from: { id: s.chatId + 1, is_bot: false } }),
      update(s.chatId, undefined, { from: { id: s.chatId, is_bot: true } }),
      update(s.chatId, undefined, { forward_origin: { type: "user" } }),
      update(s.chatId, undefined, { via_bot: { id: 1 } }),
      update(s.chatId, undefined, { date: now - 61 }), update(s.chatId, undefined, { date: now + 120 }),
      update(s.chatId, undefined, { date: now - 300 }), update(s.chatId, undefined, { date: Number.MAX_SAFE_INTEGER }),
      { update_id: nextUpdate++, edited_message: update(s.chatId).message }, { ...update(s.chatId), update_id: "1" }, [], {},
    ]) expect(await deliver(body)).toBe(200);
    expect(await stored(s)).toEqual([]);
  });

  it("does not store for a revoked link, an expired link or an ambiguous company", async () => {
    const revoked = await seed();
    await db.telegramLink.update({ where: { id: revoked.linkId }, data: { revokedAt: new Date() } });
    const two = await seed(2);
    const expired = await seed();
    await db.telegramLink.update({ where: { id: expired.linkId }, data: { revokedAt: new Date() } });
    await db.telegramLink.create({ data: { tenantId: expired.tenantId, botId: BOT, chatId: String(expired.chatId), senderId: String(expired.chatId),
      userId: expired.userId, phoneSessionId: expired.sessionId, verifiedAt: new Date(Date.now() - 120_000), expiresAt: new Date(Date.now() - 1) } });
    for (const s of [revoked, two, expired]) {
      expect(await deliver(update(s.chatId))).toBe(200);
      expect(await stored(s)).toEqual([]);
    }
  });

  it("does not store a message written before the account was linked", async () => {
    const s = await seed();
    await db.telegramLink.update({ where: { id: s.linkId }, data: { revokedAt: new Date() } });
    await db.telegramLink.create({ data: { tenantId: s.tenantId, botId: BOT, chatId: String(s.chatId), senderId: String(s.chatId),
      userId: s.userId, phoneSessionId: s.sessionId, verifiedAt: new Date(), expiresAt: new Date(Date.now() + 600_000) } });
    expect(await deliver(update(s.chatId, undefined, { date: Math.floor(Date.now() / 1000) - 5 }))).toBe(200);
    expect(await stored(s)).toEqual([]);
  });

  it("a wrong route stores nothing in the other tenant", async () => {
    const s = await seed();
    const other = await seed();
    routes.set(String(s.chatId), other.tenantId);
    expect(await deliver(update(s.chatId))).toBe(200);
    expect(await stored(s)).toEqual([]);
    expect(await stored(other)).toEqual([]);
  });

  it("keeps at most five recent messages of one chat", async () => {
    const s = await seed();
    for (let i = 0; i < 7; i++) expect(await deliver(update(s.chatId))).toBe(200);
    expect(await stored(s)).toHaveLength(webhook.MAX_RECENT);
  });

  it("the default route resolves the live link only where the database allows the system lookup", async () => {
    const s = await seed();
    // Until schema batch 4 adds a system-scope read policy the restricted role sees no link: messages are dropped, not misrouted.
    const [{ allowed }] = await db.$queryRaw<{ allowed: boolean }[]>`SELECT EXISTS (SELECT FROM pg_policies
      WHERE tablename = 'telegram_links' AND qual LIKE '%app.system_scope%') AS allowed`;
    const found = !hasRuntimeRoleDb || allowed;
    expect(await webhook.routeTelegramChat(BOT, String(s.chatId))).toBe(found ? s.tenantId : null);
    expect(await webhook.routeTelegramChat("7004", String(s.chatId))).toBeNull();
    await db.telegramLink.update({ where: { id: s.linkId }, data: { revokedAt: new Date() } });
    expect(await webhook.routeTelegramChat(BOT, String(s.chatId))).toBeNull();
  });

  it("the phone lists its message, confirms it once, and one job starts", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    const listed = await call(s, "/pending");
    expect(listed.status).toBe(200);
    expect(listed.body.jobs).toMatchObject([{ updateId, companyId: s.companyId, message: TEXT }]);
    expect(await call(s, "/confirm", confirmation(s, updateId))).toEqual({ status: 201, body: { status: "STARTED" } });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]).toMatchObject([{ tenantId: s.tenantId, userId: s.userId, sessionId: s.sessionId },
      { message: TEXT, workspaceId: s.companyId, planHash: PLAN }]);
    expect(await outcome(s, updateId)).toBe("started");
    const [consent] = await consents(s);
    expect(consent).toMatchObject({ phoneUserId: s.userId, phoneSessionId: s.sessionId, planHash: PLAN, messageDigest: sha(TEXT) });
    expect(consent.consumedAt).toBeInstanceOf(Date);
    expect((await call(s, "/pending")).body.jobs).toEqual([]);
    expect((await call(s, "/confirm", confirmation(s, updateId))).status).toBe(404);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("two parallel confirmations store one consent and start one job", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    const answers = await Promise.all([1, 2, 3].map(() => call(s, "/confirm", confirmation(s, updateId))));
    // A loser either finds the consent consumed (404) or shares it and starts nothing (409).
    expect(answers.filter(a => a.status === 201)).toHaveLength(1);
    expect(answers.every(a => [201, 404, 409].includes(a.status))).toBe(true);
    expect(await consents(s)).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("without a start the consent is stored and waits unconsumed", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    expect(await call(s, "/confirm", confirmation(s, updateId), s.handle, "/consent-only"))
      .toEqual({ status: 202, body: { status: "CONFIRMED" } });
    expect(start).not.toHaveBeenCalled();
    expect(await consents(s)).toMatchObject([{ updateId, consumedAt: null }]);
    // A start that never ran can be asked for again: same consent, one job. Another plan or phone cannot use it.
    expect((await call(s, "/pending")).body.jobs).toMatchObject([{ updateId }]);
    const later = await phoneSession(s.tenantId, s.userId, s.password);
    expect((await call(s, "/confirm", confirmation(s, updateId), later.handle)).status).toBe(404);
    expect((await call(s, "/confirm", confirmation(s, updateId, { planHash: "v1:" + "e".repeat(64) }))).status).toBe(404);
    expect((await call(s, "/confirm", confirmation(s, updateId))).status).toBe(201);
    expect(await consents(s)).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([[409, "start_refused"], [200, "start_replayed"], [503, "start_ambiguous"]])(
    "records a jobs/start answer of %i as %s and never starts again", async (status, recorded) => {
      const s = await seed();
      const updateId = await waitingJob(s);
      start.mockResolvedValue(status);
      expect(await call(s, "/confirm", confirmation(s, updateId))).toEqual({ status: 409, body: { status: "START_UNCONFIRMED" } });
      expect(await outcome(s, updateId)).toBe(recorded);
      expect((await call(s, "/confirm", confirmation(s, updateId))).status).toBe(404);
      expect(start).toHaveBeenCalledTimes(1);
    });

  it("refuses a changed message, company, plan format or unconfirmed body", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    for (const change of [{ messageDigest: sha("başka") }, { companyId: randomUUID() }, { planHash: "v1:x" }, { confirmed: false },
      { updateId: "1" }, { tenantId: s.tenantId }]) {
      expect((await call(s, "/confirm", confirmation(s, updateId, change))).status).toBe(404);
    }
    expect(await consents(s)).toEqual([]);
  });

  it("only the linked phone session sees or confirms the message", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    const foreign = await seed();
    const later = await phoneSession(s.tenantId, s.userId, s.password);
    const ownerSide = await phoneSession(s.tenantId, s.userId, s.password, "owner");
    expect((await call(foreign, "/pending")).body.jobs).toEqual([]);
    expect((await call(s, "/pending", {}, later.handle)).body.jobs).toEqual([]);
    expect((await call(foreign, "/confirm", confirmation(s, updateId))).status).toBe(404);
    for (const handle of [later.handle, ownerSide.handle, foreign.handle, "", "0".repeat(64)]) {
      expect((await call(s, "/confirm", confirmation(s, updateId), handle)).status).toBe(404);
    }
    expect(await consents(s)).toEqual([]);
  });

  it("refuses a former owner and a signed-out phone", async () => {
    const demoted = await seed();
    const a = await waitingJob(demoted);
    await db.companyMember.updateMany({ where: { tenantId: demoted.tenantId }, data: { role: "MEMBER" } });
    expect((await call(demoted, "/confirm", confirmation(demoted, a))).status).toBe(404);
    const out = await seed();
    const b = await waitingJob(out);
    await ctx.runWithTenant(out.tenantId, () => auth.retirePairingSessions(out.userId));
    expect((await call(out, "/confirm", confirmation(out, b))).status).toBe(404);
    expect([...await consents(demoted), ...await consents(out)]).toEqual([]);
  });

  it("a phone that signed out after its request was authenticated confirms nothing", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    await ctx.runWithTenant(s.tenantId, () => auth.retirePairingSessions(s.userId));
    const { confirmTelegramJob } = await import("../../modules/telegram/confirm");
    const actor = { tenantId: s.tenantId, userId: s.userId, sessionId: s.sessionId };
    expect(await ctx.runWithTenant(s.tenantId, () => confirmTelegramJob(BOT, pairing, actor, confirmation(s, updateId)))).toBeNull();
    expect(await consents(s)).toEqual([]);
  });

  it("a phone that signs out after confirming starts nothing", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    await call(s, "/confirm", confirmation(s, updateId), s.handle, "/consent-only");
    await ctx.runWithTenant(s.tenantId, () => auth.retirePairingSessions(s.userId));
    const { createTelegramJob } = await import("../../modules/telegram/jobs");
    const { telegramJobStore } = await import("../../modules/telegram/job-store");
    const { startWithLivePhone } = await import("../../modules/telegram/phone-session");
    const source = telegramJobStore({ botId: BOT, transaction: lib.tenantTx as never, start: startWithLivePhone(pairing, start) });
    expect(await ctx.runWithTenant(s.tenantId, () => createTelegramJob(source, updateId))).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(await outcome(s, updateId)).toBe("start_refused");
  });

  it("a confirmation refused as busy starts its job on a second try", async () => {
    const seeds = [await seed(), await seed(), await seed()];
    const ids: string[] = [];
    for (const s of seeds) ids.push(await waitingJob(s));
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    start.mockImplementation(async () => { await held; return 201; });
    const confirm = (i: number) => call(seeds[i], "/confirm", confirmation(seeds[i], ids[i]));
    const running = [confirm(0), confirm(1)];
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    const busy = await confirm(2);
    release();
    expect((await Promise.all(running)).map(a => a.status)).toEqual([201, 201]);
    expect(busy.status).toBe(409);
    expect(await outcome(seeds[2], ids[2])).toBeNull();
    expect((await confirm(2)).status).toBe(201);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it("a phone session that cannot be checked starts nothing", async () => {
    const { startWithLivePhone } = await import("../../modules/telegram/phone-session");
    const actor = { tenantId: randomUUID(), userId: randomUUID(), sessionId: randomUUID() };
    const down = async () => { throw new Error("pairing database unavailable"); };
    expect(await ctx.runWithTenant(actor.tenantId, () => startWithLivePhone(down, start)(actor, {} as never))).toBe(403);
    expect(start).not.toHaveBeenCalled();
  });

  it("a sign-out during jobs/start waits until the job was created", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    const order: string[] = [];
    let out: Promise<unknown> | undefined;
    start.mockImplementation(async () => {
      out = ctx.runWithTenant(s.tenantId, () => auth.retirePairingSessions(s.userId)).then(() => { order.push("signed out"); });
      await new Promise(r => setTimeout(r, 400));
      order.push("created");
      return 201;
    });
    expect((await call(s, "/confirm", confirmation(s, updateId))).status).toBe(201);
    await out;
    expect(order).toEqual(["created", "signed out"]);
  });
});
