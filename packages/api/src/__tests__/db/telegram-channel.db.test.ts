/**
 * AJS-10 c (BRA-413) — Telegram intake and phone confirmation over HTTP on real Postgres and Redis
 * (TEST_DATABASE_URL and TEST_REDIS_URL, else skip). The routes run as the runtime role; phone
 * sessions go through the real aicos_pairing executor in the aicos_app run and through the owner
 * connection in the owner run. Synthetic Telegram updates. "/t" answers jobs/start itself; "/on" is the
 * production mount with its switch on, whose jobs really start and stop at the queue.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, holdSchema, makeClient } from "./db-harness";

const queue = vi.hoisted(() => ({ enqueue: vi.fn(async (_runId: string) => undefined) }));
vi.mock("../../modules/pipeline/runner", async original => ({ ...await original<object>(), enqueueRun: queue.enqueue }));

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
  let reply: typeof import("../../modules/telegram/replies").telegramReply;
  let confirmJob: typeof import("../../modules/telegram/confirm").confirmTelegramJob;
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
    ({ telegramReply: reply } = await import("../../modules/telegram/replies"));
    ({ confirmTelegramJob: confirmJob } = await import("../../modules/telegram/confirm"));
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
    for (const [key, value] of [["TELEGRAM_CHANNEL", "true"], ["TELEGRAM_BOT_ID", BOT], ["TELEGRAM_BOT_USERNAME", "synthetic_bot"],
      ["TELEGRAM_WEBHOOK_SECRET", SECRET]]) vi.stubEnv(key, value);
    app.use("/on", telegramRouter());
    app.use("/jobs", (await import("../../modules/jobs/router")).jobsRouter);
    app.use("/companies/:id/members", (await import("../../modules/company/members")).companyMembersRouter);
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
  beforeEach(() => { start.mockReset().mockResolvedValue(201); queue.enqueue.mockClear(); });

  async function phoneSession(tenantId: string, userId: string, password: string, side: "phone" | "owner" = "phone") {
    const handle = await ctx.runWithTenant(tenantId, () => auth.startPairingSession({ tenantId, userId }, side, password));
    const { id } = await db.pairingSession.findFirstOrThrow({ where: { tenantId, userId, side }, orderBy: { authenticatedAt: "desc" } });
    return { handle: handle!, sessionId: id };
  }

  async function seed(companies = 1, linked = true) {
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
    const link = linked && await db.telegramLink.create({ data: { tenantId, botId: BOT, chatId: String(chatId), senderId: String(chatId), userId,
      phoneSessionId: phone.sessionId, verifiedAt: new Date(Date.now() - 120_000), expiresAt: new Date(Date.now() + 600_000) } });
    routes.set(String(chatId), tenantId);
    return { tenantId, userId, password, chatId, companyId: companyIds[0], ...phone, linkId: link ? link.id : "" };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const update = (chatId: number, text = `/job ${TEXT}`, message: object = {}) => ({ update_id: nextUpdate++, message: {
    message_id: 1, date: Math.floor(Date.now() / 1000) - 1, text,
    chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false, first_name: "x" }, ...message } });
  const post = (body: unknown, secret: string | null = SECRET, prefix = "/t") => fetch(base + prefix + "/webhook", {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(secret === null ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret }) },
  });
  const deliver = async (body: unknown, secret: string | null = SECRET) => (await post(body, secret)).status;
  /** The text the bot answers with, or null for silence. */
  async function answer(body: unknown, prefix = "/on") {
    const res = await post(body, SECRET, prefix);
    expect(res.status).toBe(200);
    const text = await res.text();
    if (text === "OK") return null;
    const said = JSON.parse(text) as { method: string; chat_id: number; text: string };
    expect(Object.keys(said).sort()).toEqual(["chat_id", "method", "text"]);
    expect(said.method).toBe("sendMessage");
    return said.text;
  }
  const say = (chatId: number, text: string) => answer(update(chatId, text, { date: Math.floor(Date.now() / 1000) }));
  const stored = (s: Seeded) => db.telegramUpdate.findMany({ where: { tenantId: s.tenantId }, orderBy: { receivedAt: "asc" } });

  async function call(s: Pick<Seeded, "tenantId" | "userId" | "handle">, path: string, body: unknown = {}, handle = s.handle, prefix = "/t", method = "POST", more: Record<string, string> = {}) {
    const res = await fetch(base + prefix + path, { method, ...(method === "POST" ? { body: JSON.stringify(body) } : {}), headers: {
      "content-type": "application/json", "x-forwarded-proto": "https", ...(handle ? { "x-braavo-pairing-handle": handle } : {}), ...more,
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
  const actorOf = (s: Seeded) => ({ tenantId: s.tenantId, userId: s.userId, sessionId: s.sessionId });
  /** Stores the consent only, as when the process was busy or stopped before the start. */
  const consentOnly = (s: Seeded, updateId: string) =>
    ctx.runWithTenant(s.tenantId, () => confirmJob(BOT, pairing, actorOf(s), confirmation(s, updateId)));
  const unlinked = () => seed(1, false);
  const codeOf = async (s: Seeded, handle = s.handle) => (await call(s, "/link", {}, handle, "/on")).body.code as string;
  const links = (s: Seeded) => db.telegramLink.findMany({ where: { tenantId: s.tenantId }, orderBy: { expiresAt: "asc" } });
  const signOut = (s: Seeded) => ctx.runWithTenant(s.tenantId, () => auth.retirePairingSessions(s.userId));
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

  it("the default route resolves the live link in system scope, also as the restricted role", async () => {
    const s = await seed();
    expect(await webhook.routeTelegramChat(BOT, String(s.chatId))).toBe(s.tenantId);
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

  it("a consent whose start never ran waits, and the same person can ask for it again", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    expect(await consentOnly(s, updateId)).toBe(updateId);
    expect(await consents(s)).toMatchObject([{ updateId, consumedAt: null }]);
    expect((await call(s, "/pending")).body.jobs).toMatchObject([{ updateId }]);
    // Another plan cannot use it; a later session of the same person can.
    expect((await call(s, "/confirm", confirmation(s, updateId, { planHash: "v1:" + "e".repeat(64) }))).status).toBe(404);
    const later = await phoneSession(s.tenantId, s.userId, s.password);
    expect((await call(s, "/confirm", confirmation(s, updateId), later.handle)).status).toBe(201);
    expect(await consents(s)).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([[409, "start_refused"], [200, "start_replayed"], [503, "start_ambiguous"]])(
    "records a jobs/start answer of %i as %s and never starts again", async (status, recorded) => {
      const s = await seed();
      const updateId = await waitingJob(s);
      start.mockResolvedValue(status);
      expect(await call(s, "/confirm", confirmation(s, updateId))).toEqual(recorded === "start_refused"
        ? { status: 422, body: { status: "NOT_STARTED" } } : { status: 409, body: { status: "START_UNCONFIRMED" } });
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

  it("only a phone session of the linked person sees or confirms the message", async () => {
    const s = await seed();
    // The session that made the link lives five minutes, the link longer.
    const past = await db.pairingSession.create({ data: { id: sha(randomUUID()), tenantId: s.tenantId, userId: s.userId, side: "phone",
      authenticatedAt: new Date(Date.now() - 400_000), expiresAt: new Date(Date.now() - 100_000) } });
    await db.telegramLink.update({ where: { id: s.linkId }, data: { revokedAt: new Date() } });
    await db.telegramLink.create({ data: { tenantId: s.tenantId, botId: BOT, chatId: String(s.chatId), senderId: String(s.chatId),
      userId: s.userId, phoneSessionId: past.id, verifiedAt: new Date(Date.now() - 120_000), expiresAt: new Date(Date.now() + 600_000) } });
    const updateId = await waitingJob(s);
    const foreign = await seed();
    const ownerSide = await phoneSession(s.tenantId, s.userId, s.password, "owner");
    expect((await call(foreign, "/pending")).body.jobs).toEqual([]);
    expect((await call(foreign, "/confirm", confirmation(s, updateId))).status).toBe(404);
    for (const handle of [ownerSide.handle, foreign.handle, "", "0".repeat(64)]) {
      expect((await call(s, "/confirm", confirmation(s, updateId), handle)).status).toBe(404);
    }
    expect(await consents(s)).toEqual([]);
    expect((await call(s, "/pending")).body.jobs).toMatchObject([{ updateId }]);
    expect((await call(s, "/confirm", confirmation(s, updateId))).status).toBe(201);
    expect(start.mock.calls[0][0]).toMatchObject({ sessionId: s.sessionId });
    expect(await consents(s)).toMatchObject([{ phoneSessionId: past.id }]);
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
    expect(await consentOnly(s, updateId)).toBeNull();
    expect(await consents(s)).toEqual([]);
  });

  it("a phone that signs out after confirming starts nothing", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    await consentOnly(s, updateId);
    await ctx.runWithTenant(s.tenantId, () => auth.retirePairingSessions(s.userId));
    const { createTelegramJob } = await import("../../modules/telegram/jobs");
    const { telegramJobStore } = await import("../../modules/telegram/job-store");
    const { startWithLivePhone } = await import("../../modules/telegram/phone-session");
    const source = telegramJobStore({ botId: BOT, transaction: lib.tenantTx as never, start: startWithLivePhone(pairing, actorOf(s), start) });
    expect(await ctx.runWithTenant(s.tenantId, () => createTelegramJob(source, updateId))).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(await outcome(s, updateId)).toBe("start_refused");
  });

  it.each([true, false])("a confirmation refused as busy leaves one question (the phone keeps it: %s)", async keeps => {
    const seeds = [await seed(), await seed(), await seed()];
    const ids: string[] = [];
    for (const s of seeds) ids.push(await waitingJob(s));
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    start.mockImplementation(async () => { await held; return 201; });
    const confirm = (i: number, change: object = {}) => call(seeds[i], "/confirm", confirmation(seeds[i], ids[i], change), undefined, undefined, undefined,
      keeps ? { "x-braavo-keeps-question": "1" } : {});
    const running = [confirm(0), confirm(1)];
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    const busy = await confirm(2);
    release();
    expect((await Promise.all(running)).map(a => a.status)).toEqual([201, 201]);
    expect(await consents(seeds[2])).toEqual([]);
    if (!keeps) {
      // An older phone drops the card and says "ask again": the first question must not start a second job later.
      expect(busy).toEqual({ status: 422, body: { status: "NOT_STARTED" } });
      expect(await outcome(seeds[2], ids[2])).toBe("start_refused");
      expect((await call(seeds[2], "/pending")).body.jobs).toEqual([]);
      expect((await confirm(2)).status).toBe(404);
      expect(start).toHaveBeenCalledTimes(2);
      return;
    }
    expect(busy).toEqual({ status: 422, body: { status: "NOT_STARTED", open: true } });
    expect(await outcome(seeds[2], ids[2])).toBeNull();
    // Nothing was stored, so the next yes may be to the plan as it is then.
    expect((await confirm(2, { planHash: "v1:" + "e".repeat(64) })).status).toBe(201);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it("three confirmations at one moment, two places: the one that is not tried leaves no consent behind", async () => {
    const seeds = [await seed(), await seed(), await seed()];
    const ids: string[] = [];
    for (const s of seeds) ids.push(await waitingJob(s));
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    start.mockImplementation(async () => { await held; return 201; });
    const all = seeds.map((s, i) => call(s, "/confirm", confirmation(s, ids[i]), undefined, undefined, undefined, { "x-braavo-keeps-question": "1" }));
    const refused = await Promise.race(all.map(async (answer, i) => ({ i, answer: await answer })));
    expect(refused.answer).toEqual({ status: 422, body: { status: "NOT_STARTED", open: true } });
    expect(await consents(seeds[refused.i])).toEqual([]);
    release();
    expect((await Promise.all(all)).map(a => a.status).sort()).toEqual([201, 201, 422]);
    expect((await call(seeds[refused.i], "/confirm", confirmation(seeds[refused.i], ids[refused.i], { planHash: "v1:" + "e".repeat(64) }))).status).toBe(201);
  });

  it("a phone session that cannot be checked starts nothing", async () => {
    const { startWithLivePhone } = await import("../../modules/telegram/phone-session");
    const actor = { tenantId: randomUUID(), userId: randomUUID(), sessionId: randomUUID() };
    const down = async () => { throw new Error("pairing database unavailable"); };
    expect(await ctx.runWithTenant(actor.tenantId, () => startWithLivePhone(down, actor, start)(actor, {} as never))).toBe(403);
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

  it("a sign-out waits longer than the old five seconds of the pairing executor", async () => {
    const s = await seed();
    const updateId = await waitingJob(s);
    let out: Promise<unknown> | undefined;
    start.mockImplementation(async () => { out = signOut(s); await new Promise(r => setTimeout(r, 6_000)); return 201; });
    expect((await call(s, "/confirm", confirmation(s, updateId))).status).toBe(201);
    await out;
    expect((await db.pairingSession.findUniqueOrThrow({ where: { id: s.sessionId } })).revokedAt).toBeInstanceOf(Date);
  }, 30_000);

  it("a new OWNER and a closed account wait for a running creation, without a deadlock", async () => {
    const s = await seed();
    const peer = randomUUID();
    await db.user.create({ data: { id: peer, tenantId: s.tenantId, email: `${peer}@example.invalid`, role: "ADMIN" } });
    const updateId = await waitingJob(s);
    const order: string[] = [];
    const later: Promise<unknown>[] = [];
    const { closeAccount } = await import("../../modules/user/account-closure");
    start.mockImplementation(async () => {
      later.push(call(s, `/companies/${s.companyId}/members`, { userId: peer, role: "OWNER" }, "", "").then(r => { order.push(`owner ${r.status}`); }));
      await new Promise(r => setTimeout(r, 300));
      later.push(ctx.runWithTenant(s.tenantId, () => closeAccount({ tenantId: s.tenantId, userId: s.userId },
        { reference: "synthetic", adminId: randomUUID(), newOwnerEmail: `${peer}@example.invalid` })).then(() => { order.push("closed"); }));
      await new Promise(r => setTimeout(r, 700));
      // jobs/start writes rows that point at the held tenant, company and user from its own connection.
      await db.run.create({ data: { tenantId: s.tenantId, workspaceId: s.companyId, ownerUserId: s.userId, trigger: "manual", status: "COMPLETED",
        pipelineId: (await db.pipeline.create({ data: { companyId: s.companyId, name: "P", trigger: "MANUAL", steps: [] } })).id } });
      order.push("created");
      return 201;
    });
    expect((await call(s, "/confirm", confirmation(s, updateId))).status).toBe(201);
    await Promise.all(later);
    expect(order).toEqual(["created", "owner 201", "closed"]);
    expect(await db.telegramLink.count({ where: { tenantId: s.tenantId, revokedAt: null } })).toBe(0);
  }, 30_000);

  describe("a question waits until the person answers (APPROVALS_WAIT)", () => {
    beforeEach(() => { vi.stubEnv("APPROVALS_WAIT", "true"); });
    afterEach(() => { vi.stubEnv("APPROVALS_WAIT", "false"); });
    /** A message of `days` ago through a link of thirty days, as it would lie there. */
    async function old(days = 9) {
      const s = await seed(1, false);
      await db.agent.create({ data: { companyId: s.companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
      const link = await db.telegramLink.create({ data: { tenantId: s.tenantId, botId: BOT, chatId: String(s.chatId), senderId: String(s.chatId),
        userId: s.userId, phoneSessionId: s.sessionId, verifiedAt: new Date(Date.now() - 10 * 86_400_000), expiresAt: new Date(Date.now() + 20 * 86_400_000) } });
      const updateId = String(nextUpdate++);
      await db.telegramUpdate.create({ data: { tenantId: s.tenantId, botId: BOT, updateId, linkId: link.id, chatType: "private",
        issuedAt: new Date(Date.now() - days * 86_400_000), companyId: s.companyId, operation: "CREATE_JOB", message: TEXT, taskId: `telegram:${BOT}:${updateId}` } });
      return { ...s, linkId: link.id, updateId };
    }
    type Old = Awaited<ReturnType<typeof old>>;
    const opened = async (s: Old) => (await call(s, "/open", { updateId: s.updateId })).body as { shown: string; company: string; agent: string };
    const yes = async (s: Old, change: object = {}) => call(s, "/confirm", confirmation(s, s.updateId, { shown: (await opened(s)).shown, ...change }));
    const listed = async (s: Old, body: object = { waits: true }) => (await call(s, "/pending", body)).body as { waits?: boolean; more?: boolean; jobs: { updateId: string }[] };

    it("stays in the list for days, is opened, and its yes starts exactly one job", async () => {
      const s = await old();
      expect(await listed(s)).toMatchObject({ waits: true, more: false, jobs: [{ updateId: s.updateId, message: TEXT }] });
      expect(await opened(s)).toMatchObject({ updateId: s.updateId, message: TEXT, company: "C", agent: "Reader", shown: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(await consents(s)).toEqual([]);
      const { shown } = await opened(s);
      const answers = await Promise.all([1, 2].map(() => call(s, "/confirm", confirmation(s, s.updateId, { shown }))));
      expect(answers.filter(a => a.status === 201)).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(await consents(s)).toHaveLength(1);
      expect(await outcome(s, s.updateId)).toBe("started");
      expect((await listed(s)).jobs).toEqual([]);
      expect((await call(s, "/decline", { updateId: s.updateId })).status).toBe(404);
    });

    it("a phone that does not open questions keeps its ten minutes: it neither sees nor starts an old one", async () => {
      const s = await old();
      expect(await listed(s, {})).toEqual({ jobs: [], decisions: [] });
      expect((await call(s, "/confirm", confirmation(s, s.updateId))).status).toBe(404);
      expect(start).not.toHaveBeenCalled();
      const fresh = await seed();
      const id = await waitingJob(fresh);
      expect((await call(fresh, "/confirm", confirmation(fresh, id))).status).toBe(201);
    });

    it("a yes counts only for the company and the agent that were shown", async () => {
      const s = await old();
      const { shown } = await opened(s);
      const refused = { status: 422, body: { status: "NOT_STARTED", open: true } };
      for (const change of [() => db.agent.updateMany({ where: { companyId: s.companyId }, data: { systemPrompt: "Send" } }),
        () => db.agent.updateMany({ where: { companyId: s.companyId }, data: { tools: ["send_email"] } }),
        () => db.company.update({ where: { id: s.companyId }, data: { name: "Other" } })]) {
        const before = (await opened(s)).shown;
        await change();
        expect(await call(s, "/confirm", confirmation(s, s.updateId, { shown: before }))).toEqual(refused);
      }
      expect(await call(s, "/confirm", confirmation(s, s.updateId, { shown }))).toEqual(refused);
      expect(start).not.toHaveBeenCalled();
      expect(await consents(s)).toEqual([]);
      expect((await listed(s)).jobs).toHaveLength(1);
      expect((await yes(s)).status).toBe(201);
    });

    it("the agent that was shown cannot be changed while its job is being made", async () => {
      const s = await old();
      let edited = false;
      let edit: Promise<unknown> | undefined;
      start.mockImplementationOnce(async () => {
        edit = db.agent.updateMany({ where: { companyId: s.companyId }, data: { role: "other" } }).then(() => { edited = true; });
        await new Promise(done => setTimeout(done, 400));
        expect(edited).toBe(false);
        return 201;
      });
      expect((await yes(s)).status).toBe(201);
      await edit;
      expect(edited).toBe(true);
    });

    it("without an agent it can only be refused, and the refusal works", async () => {
      const s = await old();
      await db.agent.deleteMany({ where: { companyId: s.companyId } });
      expect(await opened(s)).toMatchObject({ company: "C", agent: null, shown: null });
      expect((await call(s, "/decline", { updateId: s.updateId })).status).toBe(200);
      expect((await listed(s)).jobs).toEqual([]);
    });

    it("a changed plan or another refusal of the start spends nothing; the next yes may name the new plan", async () => {
      const s = await old();
      start.mockResolvedValueOnce(409);
      expect(await yes(s)).toEqual({ status: 422, body: { status: "NOT_STARTED", open: true } });
      expect(await outcome(s, s.updateId)).toBeNull();
      expect(await consents(s)).toEqual([]);
      const other = "v1:" + "e".repeat(64);
      expect((await yes(s, { planHash: other })).status).toBe(201);
      expect(await consents(s)).toMatchObject([{ planHash: other }]);
    });

    it("while this process makes its most jobs a yes is told as not tried, but not when a run may exist", async () => {
      // Starts are held open here while others write: another file's DDL would make those writes give up.
      onTestFinished(await holdSchema(db));
      const [a, b, idle, made] = [await old(), await old(), await old(), await old()];
      const { telegramRunKey } = await import("../../modules/telegram/jobs");
      const pipeline = await db.pipeline.create({ data: { companyId: made.companyId, name: "P" } });
      await db.run.create({ data: { tenantId: made.tenantId, pipelineId: pipeline.id, idempotencyKey: telegramRunKey(BOT, made.updateId) } });
      const shown = (await opened(a)).shown;
      let release!: () => void;
      const held = new Promise<void>(r => { release = r; });
      start.mockImplementation(async () => { await held; return 201; });
      const running = [call(a, "/confirm", confirmation(a, a.updateId, { shown })), yes(b)];
      try {
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2), { timeout: 10_000 });
        const unknown = { status: 409, body: { status: "START_UNCONFIRMED" } };
        expect(await yes(idle)).toEqual({ status: 422, body: { status: "NOT_STARTED", open: true } });
        // The same yes a second time while its first one is starting, a run an earlier yes made, and a question of somebody else.
        expect(await call(a, "/confirm", confirmation(a, a.updateId, { shown }))).toEqual(unknown);
        expect(await yes(made)).toEqual(unknown);
        expect(await call(idle, "/confirm", confirmation(idle, b.updateId, { shown }))).toEqual(unknown);
      } finally { release(); }
      expect((await Promise.all(running)).map(r => r.status)).toEqual([201, 201]);
      expect(await consents(idle)).toEqual([]);
      expect((await yes(idle)).status).toBe(201);
      expect(start).toHaveBeenCalledTimes(3);
    }, 30_000);

    it("the same yes again is not told as open while its first one still checks the person", async () => {
      // Starts are held open here while others write: another file's DDL would make those writes give up.
      onTestFinished(await holdSchema(db));
      const [a, b] = [await old(), await old()];
      const { shown } = await opened(a);
      let release!: () => void;
      const held = new Promise<void>(r => { release = r; });
      start.mockImplementation(async () => { await held; return 201; });
      let running: ReturnType<typeof call>[] = [];
      const holder = db.$transaction(async tx => {
        // Its first yes waits here, before it has locked the message.
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${a.userId} FOR UPDATE`;
        running = [yes(b), call(a, "/confirm", confirmation(a, a.updateId, { shown }))];
        const { startsNow } = await import("../../modules/telegram/jobs");
        await vi.waitFor(() => expect([startsNow(a.tenantId, a.updateId), startsNow(b.tenantId, b.updateId)]).toEqual([true, true]), { timeout: 4_000 });
        expect(await call(a, "/confirm", confirmation(a, a.updateId, { shown }))).toEqual({ status: 409, body: { status: "START_UNCONFIRMED" } });
      }, { timeout: 20_000 });
      try { await holder; } finally { release(); }
      expect((await Promise.all(running)).map(r => r.status)).toEqual([201, 201]);
    }, 30_000);

    it("a start that may have happened is told as unknown and is not asked again", async () => {
      const s = await old();
      start.mockResolvedValueOnce(503);
      expect(await yes(s)).toEqual({ status: 409, body: { status: "START_UNCONFIRMED" } });
      expect(await outcome(s, s.updateId)).toBe("start_ambiguous");
      expect((await listed(s)).jobs).toEqual([]);
    });

    it("a no ends it once, starts nothing later, and is told to the chat", async () => {
      const s = await old();
      const { shown } = await opened(s);
      for (let i = 0; i < 2; i++) expect(await call(s, "/decline", { updateId: s.updateId })).toEqual({ status: 200, body: { status: "DECLINED" } });
      expect(await outcome(s, s.updateId)).toBe("declined");
      expect((await call(s, "/confirm", confirmation(s, s.updateId, { shown }))).status).toBe(404);
      expect((await call(s, "/open", { updateId: s.updateId })).status).toBe(404);
      expect(start).not.toHaveBeenCalled();
      expect(await say(s.chatId, "/status")).toBe(reply("jobNotStarted", "en"));
      expect(await db.activityLog.count({ where: { tenantId: s.tenantId, action: "telegram.job_declined" } })).toBe(1);
    });

    it("a no after a lost answer does not deny the job that was made", async () => {
      const s = await old();
      const { telegramRunKey } = await import("../../modules/telegram/jobs");
      const pipeline = await db.pipeline.create({ data: { companyId: s.companyId, name: "P" } });
      await db.run.create({ data: { tenantId: s.tenantId, pipelineId: pipeline.id, idempotencyKey: telegramRunKey(BOT, s.updateId) } });
      expect((await call(s, "/decline", { updateId: s.updateId })).status).toBe(409);
      expect(await outcome(s, s.updateId)).toBe("start_replayed");
    });

    it("who no longer owns the company alone can only refuse, and nobody else can do anything", async () => {
      const s = await old();
      const foreign = await seed();
      const { shown } = await opened(s);
      for (const path of ["/open", "/decline"]) expect((await call(foreign, path, { updateId: s.updateId })).status).toBe(404);
      await db.companyMember.updateMany({ where: { tenantId: s.tenantId }, data: { role: "MEMBER" } });
      expect((await opened(s)).shown).toBeNull();
      expect((await call(s, "/confirm", confirmation(s, s.updateId, { shown }))).status).toBe(404);
      expect(start).not.toHaveBeenCalled();
      expect((await call(s, "/decline", { updateId: s.updateId })).status).toBe(200);
    });

    it("the question goes with its link", async () => {
      const s = await old();
      const { shown } = await opened(s);
      await db.telegramLink.update({ where: { id: s.linkId }, data: { revokedAt: new Date() } });
      expect((await listed(s)).jobs).toEqual([]);
      for (const [path, body] of [["/open", { updateId: s.updateId }], ["/decline", { updateId: s.updateId }],
        ["/confirm", confirmation(s, s.updateId, { shown })]] as const) expect((await call(s, path, body)).status).toBe(404);
      expect(start).not.toHaveBeenCalled();
    });

    it("says that older ones follow when more than fifty wait, and a no makes room", async () => {
      const s = await old();
      await db.telegramUpdate.createMany({ data: Array.from({ length: 50 }, (_, i) => ({ tenantId: s.tenantId, botId: BOT, updateId: `${s.updateId}-${i}`,
        linkId: s.linkId, chatType: "private", issuedAt: new Date(Date.now() - 86_400_000), companyId: s.companyId, operation: "CREATE_JOB", message: TEXT, taskId: `t${i}` })) });
      const first = await listed(s);
      expect(first.more).toBe(true);
      expect(first.jobs).toHaveLength(50);
      await call(s, "/decline", { updateId: `${s.updateId}-3` });
      const next = await listed(s);
      expect([next.more, next.jobs.length, next.jobs.some(j => j.updateId === s.updateId)]).toEqual([false, 50, true]);
    });

    it("the chat is told that it waits, without a number of minutes, and with the switch off nothing of this exists", async () => {
      const s = await old();
      await db.telegramLink.update({ where: { id: s.linkId }, data: {} });
      expect(await say(s.chatId, "/status")).toBe(reply("jobWaits", "en"));
      expect(await say(s.chatId, `/job ${TEXT}`)).toBe(reply("jobWaits", "en"));
      const { shown } = await opened(s);
      vi.stubEnv("APPROVALS_WAIT", "false");
      for (const path of ["/open", "/decline"]) expect((await call(s, path, { updateId: s.updateId })).status).toBe(404);
      expect((await call(s, "/confirm", confirmation(s, s.updateId, { shown }))).status).toBe(404);
      const { jobs, ...rest } = await listed(s);
      expect(rest).toEqual({ decisions: [] });
      expect(jobs).toHaveLength(1);
    });
  });

  describe("links", () => {
    it("the whole path with the switch on: link, message, plan, confirmation, real job, status, unlink", async () => {
      const s = await unlinked();
      await db.agent.create({ data: { companyId: s.companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
      const issued = await call(s, "/link", {}, s.handle, "/on");
      expect(issued).toEqual({ status: 201, body: { code: expect.stringMatching(/^[\w-]{43}$/), expiresInSeconds: expect.any(Number),
        url: `https://t.me/synthetic_bot?start=${issued.body.code}` } });
      expect(issued.body.expiresInSeconds).toBeGreaterThan(280);
      expect(issued.body.expiresInSeconds).toBeLessThanOrEqual(300);
      expect(await links(s)).toEqual([]);
      expect(await answer(update(s.chatId, `/start ${issued.body.code}`, { date: Math.floor(Date.now() / 1000),
        from: { id: s.chatId, is_bot: false, language_code: "tr" } }))).toBe(reply("linked", "tr"));
      expect(await links(s)).toMatchObject([{ botId: BOT, chatId: String(s.chatId), senderId: String(s.chatId), userId: s.userId,
        phoneSessionId: s.sessionId, revokedAt: null }]);
      const shown = await call(s, "/link", {}, "", "/on", "GET");
      expect(shown.body).toEqual({ link: { linkedAt: expect.any(String), expiresAt: expect.any(String) }, bot: "synthetic_bot" });
      expect(Date.parse((shown.body.link as { expiresAt: string }).expiresAt)).toBeGreaterThan(Date.now() + 29 * 86_400_000);

      expect(await say(s.chatId, `/job ${TEXT}`)).toBe(reply("jobReceived", "en"));
      expect(await say(s.chatId, "/status")).toBe(reply("jobReceived", "en"));
      expect(await db.run.count({ where: { tenantId: s.tenantId } })).toBe(0);
      const [job] = (await call(s, "/pending", {}, s.handle, "/on")).body.jobs as { updateId: string; companyId: string; message: string }[];
      const plan = await call(s, "/plan", { workspaceId: job.companyId, message: job.message }, "", "/jobs");
      expect(plan.body).toMatchObject({ intent: "job", planHash: expect.stringMatching(/^v1:/) });
      const yes = { updateId: job.updateId, companyId: job.companyId, messageDigest: sha(job.message), planHash: plan.body.planHash, confirmed: true };
      expect(await call(s, "/confirm", yes, s.handle, "/on")).toEqual({ status: 201, body: { status: "STARTED" } });
      const runs = await db.run.findMany({ where: { tenantId: s.tenantId } });
      expect(runs).toMatchObject([{ ownerUserId: s.userId, workspaceId: s.companyId, status: "PENDING", input: { planHash: plan.body.planHash },
        idempotencyKey: expect.stringMatching(/^telegram:/) }]);
      expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith(runs[0].id);
      expect(await db.activityLog.count({ where: { tenantId: s.tenantId, actor: s.userId, action: "job.started" } })).toBe(1);
      expect((await call(s, "/confirm", yes, s.handle, "/on")).status).toBe(404);
      expect(await db.run.count({ where: { tenantId: s.tenantId } })).toBe(1);
      expect(await say(s.chatId, "/status")).toBe(reply("jobStarted", "en"));
      expect(await say(s.chatId, "merhaba")).toBe(reply("help", "en"));

      expect(await say(s.chatId, "/unlink")).toBe(reply("unlinked", "en"));
      for (const text of ["/unlink", `/job ${TEXT}`, "/status", "merhaba"]) expect(await say(s.chatId, text)).toBeNull();
      expect((await call(s, "/link", {}, "", "/on", "GET")).body.link).toBeNull();
      const log = await db.activityLog.findMany({ where: { tenantId: s.tenantId, action: { startsWith: "telegram." } }, orderBy: { createdAt: "asc" } });
      expect(log.map(l => l.action)).toEqual(["telegram.linked", "telegram.update_stored", "telegram.job_confirmed", "telegram.unlinked"]);
      for (const secret of [TEXT, String(s.chatId), String(issued.body.code)]) expect(JSON.stringify(log)).not.toContain(secret);
    });

    it("the real start refuses a plan that is not the current one", async () => {
      const s = await seed();
      await say(s.chatId, `/job ${TEXT}`);
      const [job] = (await call(s, "/pending", {}, s.handle, "/on")).body.jobs as { updateId: string }[];
      expect(await call(s, "/confirm", confirmation(s, job.updateId), s.handle, "/on")).toEqual({ status: 422, body: { status: "NOT_STARTED" } });
      expect(await outcome(s, job.updateId)).toBe("start_refused");
      expect(await say(s.chatId, "/status")).toBe(reply("jobNotStarted", "en"));
      expect(await db.run.count({ where: { tenantId: s.tenantId } })).toBe(0);
    });

    it("a code is good once, for the newest request, for a live phone and for a short time", async () => {
      const s = await unlinked();
      const old = await codeOf(s);
      const code = await codeOf(s);
      expect(await say(s.chatId, `/start ${old}`)).toBeNull();
      expect(await say(s.chatId, `/start ${randomUUID()}${randomUUID().slice(0, 7)}`)).toBeNull();
      expect(await links(s)).toEqual([]);
      const answers = await Promise.all([say(s.chatId, `/start ${code}`), say(chat++, `/start ${code}`)]);
      expect(answers.filter(Boolean)).toEqual([reply("linked", "en")]);
      expect(await links(s)).toHaveLength(1);
      const { redis } = await import("../../lib/redis");
      const late = await codeOf(s);
      const [key] = await redis.keys(`telegram:link:${BOT}:${sha(late)}`);
      expect(await redis.ttl(key)).toBeGreaterThan(280);
      expect(await redis.get(key)).not.toContain(late);
      await redis.del(key);
      expect(await say(s.chatId, `/start ${late}`)).toBeNull();
      const gone = await codeOf(s);
      await signOut(s);
      expect(await say(s.chatId, `/start ${gone}`)).toBeNull();
      expect((await links(s)).length).toBe(1);
    });

    it("a code from before a sign-out on all devices links nothing, also when its phone session is still there", async () => {
      vi.stubEnv("SIGN_OUT_EVERYWHERE", "true");
      try {
        const same = await unlinked();
        expect(await say(same.chatId, `/start ${await codeOf(same)}`)).toBe(reply("linked", "en"));
        const s = await unlinked();
        const code = await codeOf(s);
        await db.user.update({ where: { id: s.userId }, data: { tokenVersion: { increment: 1 } } });
        expect(await say(s.chatId, `/start ${code}`)).toBeNull();
        expect(await links(s)).toEqual([]);
        // A request that came in before the sign-out gets no code after it.
        const { issueLinkCode } = await import("../../modules/telegram/links");
        const issue = (signedIn: number) => ctx.runWithTenant(s.tenantId, () => issueLinkCode(BOT, pairing, actorOf(s), signedIn));
        expect(await issue(0)).toBeNull();
        expect(await issue(1)).toMatchObject({ code: expect.any(String) });
      } finally { vi.stubEnv("SIGN_OUT_EVERYWHERE", "false"); }
    });

    it("a code lives no longer than its phone session, and is still good after a failed store", async () => {
      const s = await unlinked();
      const { redis } = await import("../../lib/redis");
      const { issueLinkCode, redeemLinkCode } = await import("../../modules/telegram/links");
      // The database allows no change of an expiry: a session that has 40 seconds left is written as such.
      const sessionId = randomBytes(32).toString("hex");
      await db.pairingSession.create({ data: { id: sessionId, tenantId: s.tenantId, userId: s.userId, side: "phone",
        authenticatedAt: new Date(Date.now() - 260_000), expiresAt: new Date(Date.now() + 40_000) } });
      const issued = await ctx.runWithTenant(s.tenantId, () => issueLinkCode(BOT, pairing, { ...actorOf(s), sessionId }));
      if (!issued || issued === "company") throw new Error("no code");
      expect(issued.seconds).toBeLessThanOrEqual(40);
      const key = `telegram:link:${BOT}:${sha(issued.code)}`;
      expect(await redis.ttl(key)).toBeLessThanOrEqual(40);
      const down = async () => { throw new Error("pairing database unavailable"); };
      await expect(redeemLinkCode(BOT, down, issued.code, String(s.chatId), new Date(), nextUpdate++)).rejects.toThrow("unavailable");
      expect(await links(s)).toEqual([]);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(40);
      expect(await say(s.chatId, `/start ${issued.code}`)).toBe(reply("linked", "en"));
      expect(await links(s)).toMatchObject([{ phoneSessionId: sessionId }]);
    });

    it("a status that cannot be checked is not told as no approval", async () => {
      const s = await seed();
      const text = `/status p16_${randomUUID()}`;
      vi.stubEnv("PAIRED_PHONE_DECISIONS", "false");
      expect(await say(s.chatId, text)).toBe(reply("statusUnclear", "en"));
      vi.stubEnv("PAIRED_PHONE_DECISIONS", "true");
      expect(await say(s.chatId, text)).toBe(reply("statusNone", "en"));
    });

    it("only a live phone session of the sole owner of one company gets a code", async () => {
      const s = await unlinked();
      const ownerSide = await phoneSession(s.tenantId, s.userId, s.password, "owner");
      for (const handle of ["", ownerSide.handle, "0".repeat(64)]) expect((await call(s, "/link", {}, handle, "/on")).status).toBe(404);
      expect((await call(await seed(2), "/link", {}, undefined, "/on")).status).toBe(409);
      const code = await codeOf(s);
      await db.companyMember.updateMany({ where: { tenantId: s.tenantId }, data: { role: "MEMBER" } });
      expect((await call(s, "/link", {}, s.handle, "/on")).status).toBe(409);
      // The role is read again when the code is spent.
      expect(await say(s.chatId, `/start ${code}`)).toBeNull();
      expect(await links(s)).toEqual([]);
    });

    it("a chat that changes hands belongs to one account at a time", async () => {
      const first = await seed();
      const second = await unlinked();
      expect(await say(first.chatId, `/start ${await codeOf(second)}`)).toBe(reply("chatTaken", "en"));
      expect(await links(second)).toEqual([]);
      const asked = await say(first.chatId, `/job ${TEXT}`);
      expect(asked).toBe(reply("jobReceived", "en"));
      expect(await say(first.chatId, "/unlink")).toBe(reply("unlinked", "en"));
      expect(await say(first.chatId, `/start ${await codeOf(second)}`)).toBe(reply("linked", "en"));
      // What the first account asked for from this chat is gone for both.
      expect((await call(first, "/pending", {}, first.handle, "/on")).body).toEqual({ jobs: [], decisions: [] });
      expect((await call(second, "/pending", {}, second.handle, "/on")).body).toEqual({ jobs: [], decisions: [] });
      expect(await say(first.chatId, `/job ${TEXT}`)).toBe(reply("jobReceived", "en"));
      expect(await stored(first)).toHaveLength(1);
      expect(await stored(second)).toHaveLength(1);
      // A new chat of the same account replaces the old one.
      const moved = chat++;
      expect(await say(moved, `/start ${await codeOf(second)}`)).toBe(reply("linked", "en"));
      expect(await say(first.chatId, "/status")).toBeNull();
      expect((await links(second)).filter(l => !l.revokedAt)).toMatchObject([{ chatId: String(moved) }]);
    });

    it("a link ends with a sign-out and with the web's unlink, and an old message ends no newer link", async () => {
      const s = await seed();
      const before = Math.floor(Date.now() / 1000) - 300;
      expect(await answer(update(s.chatId, "/unlink", { date: before }))).toBeNull();
      expect(await say(s.chatId, "/status")).toBe(reply("help", "en"));
      const updateId = await waitingJob(s);
      await signOut(s);
      for (const text of [`/job ${TEXT}`, "/status", "x"]) expect(await say(s.chatId, text)).toBeNull();
      const back = await phoneSession(s.tenantId, s.userId, s.password);
      expect((await call(s, "/pending", {}, back.handle, "/on")).body.jobs).toEqual([]);
      expect((await call(s, "/confirm", confirmation(s, updateId), back.handle)).status).toBe(404);
      expect((await call(s, "/link", {}, "", "/on", "GET")).body.link).toBeNull();
      const web = await seed();
      const other = await seed();
      expect((await call(web, "/link", {}, "", "/on", "DELETE")).body).toEqual({ ended: true });
      expect((await call(web, "/link", {}, "", "/on", "DELETE")).body).toEqual({ ended: false });
      expect(await say(web.chatId, "/status")).toBeNull();
      expect(await say(other.chatId, "/status")).toBe(reply("help", "en"));
    });

    it("an unlink also ends a code that was not used yet, from the phone and from the chat", async () => {
      const s = await unlinked();
      const early = await codeOf(s);
      // No link yet: the code alone is ended.
      expect((await call(s, "/link", {}, "", "/on", "DELETE")).body).toEqual({ ended: false });
      expect(await say(s.chatId, `/start ${early}`)).toBeNull();
      expect(await say(s.chatId, `/start ${await codeOf(s)}`)).toBe(reply("linked", "en"));
      const next = await codeOf(s);
      expect(await say(s.chatId, "/unlink")).toBe(reply("unlinked", "en"));
      expect(await say(s.chatId, `/start ${next}`)).toBeNull();
      expect((await links(s)).filter(l => !l.revokedAt)).toEqual([]);
      expect(await say(s.chatId, `/start ${await codeOf(s)}`)).toBe(reply("linked", "en"));
    });

    it("an unlink wins over a code that is being spent, and over an older code message that comes later", async () => {
      const s = await unlinked();
      const { redeemLinkCode, unlink } = await import("../../modules/telegram/links");
      const code = await codeOf(s);
      // The person ends the link on the phone after the code was taken and before the link is written.
      const during: AuthorityTransaction = async work => {
        await ctx.runWithTenant(s.tenantId, () => unlink(BOT, s.tenantId, { userId: s.userId }));
        return pairing(work);
      };
      expect(await redeemLinkCode(BOT, during, code, String(s.chatId), new Date(), nextUpdate++)).toBeNull();
      expect(await links(s)).toEqual([]);
      // The chat says /unlink while its code message is still being worked on: it waits, then ends the link.
      let said: Promise<string | null> | undefined;
      const meanwhile: AuthorityTransaction = async work => {
        const live = await pairing(work);
        said ??= new Promise(r => setTimeout(r, 30)).then(() => say(s.chatId, "/unlink"));
        return live;
      };
      await redeemLinkCode(BOT, meanwhile, await codeOf(s), String(s.chatId), new Date(Math.floor(Date.now() / 1000) * 1000), nextUpdate++);
      await said;
      expect((await links(s)).filter(l => !l.revokedAt)).toEqual([]);
      const first = update(s.chatId, `/start ${await codeOf(s)}`, { date: Math.floor(Date.now() / 1000) });
      expect(await say(s.chatId, "/unlink")).toBeNull();
      expect(await answer(first)).toBeNull();
      expect((await links(s)).filter(l => !l.revokedAt)).toEqual([]);
      expect(await say(s.chatId, `/start ${await codeOf(s)}`)).toBe(reply("linked", "en"));
    });

    it("a refused second try does not deny the run of the first one", async () => {
      const s = await seed();
      const updateId = await waitingJob(s);
      const pipeline = await db.pipeline.create({ data: { companyId: s.companyId, name: "P", trigger: "MANUAL", steps: [] } });
      await db.run.create({ data: { tenantId: s.tenantId, pipelineId: pipeline.id,
        idempotencyKey: "telegram:" + sha(JSON.stringify([BOT, updateId])) } });
      start.mockResolvedValue(409);
      expect(await call(s, "/confirm", confirmation(s, updateId))).toEqual({ status: 409, body: { status: "START_UNCONFIRMED" } });
      expect(await outcome(s, updateId)).toBe("start_replayed");
      expect(await say(s.chatId, "/status")).toBe(reply("jobStarted", "en"));
    });

    it("a late repeat of a stored message gets its first answer and is stored once", async () => {
      const s = await seed();
      const u = update(s.chatId);
      expect(await answer(u)).toBe(reply("jobReceived", "en"));
      const old = { date: u.message.date - 90 };
      const late = { ...u, message: { ...u.message, ...old } };
      expect(await answer(late)).toBe(reply("jobReceived", "en"));
      expect(await answer(update(s.chatId, undefined, old))).toBe(reply("stale", "en"));
      // Once the job is settled, a repeat says so and not that it waits.
      start.mockResolvedValue(409);
      expect((await call(s, "/confirm", confirmation(s, String(u.update_id)))).status).toBe(422);
      expect(await answer(late)).toBe(reply("jobNotStarted", "en"));
      expect(await stored(s)).toHaveLength(1);
    });

    it("answers help and the last job only so often in a minute, and still takes a job", async () => {
      const s = await seed();
      const other = await seed();
      for (let i = 0; i < webhook.MAX_ANSWERS; i++) expect(await say(s.chatId, i % 2 ? "x" : "/status")).toBe(reply("help", "en"));
      expect(await say(s.chatId, "x")).toBeNull();
      expect(await say(s.chatId, "/status")).toBeNull();
      expect(await say(other.chatId, "x")).toBe(reply("help", "en"));
      expect(await say(s.chatId, `/job ${TEXT}`)).toBe(reply("jobReceived", "en"));
    });

    it("tells a linked chat why a message was not taken, and an unknown chat nothing", async () => {
      const s = await seed();
      const old = { date: Math.floor(Date.now() / 1000) - 90 };
      expect(await answer(update(s.chatId, undefined, old))).toBe(reply("stale", "en"));
      for (let i = 0; i < webhook.MAX_RECENT; i++) expect(await say(s.chatId, `/job ${TEXT}`)).toBe(reply("jobReceived", "en"));
      expect(await say(s.chatId, `/job ${TEXT}`)).toBe(reply("tooMany", "en"));
      const two = await seed(2);
      expect(await say(two.chatId, `/job ${TEXT}`)).toBe(reply("oneCompany", "en"));
      expect(await stored(two)).toEqual([]);
      const nobody = chat++;
      for (const text of ["/start", "/job x", "/status", `/status p16_${randomUUID()}`, "/unlink", "x"]) expect(await say(nobody, text)).toBeNull();
      expect(await answer(update(nobody, undefined, old))).toBeNull();
    });
  });
});
