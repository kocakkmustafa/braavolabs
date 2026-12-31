import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

type Key = { publicKey: string; sign(text: string): Promise<string> };
async function newKey(): Promise<Key> {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  return {
    publicKey: Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex"),
    sign: async text => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
      k.privateKey, new TextEncoder().encode(text))).toString("base64url"),
  };
}

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("EK1-06 the lasting key of a phone (Postgres, Redis)", () => {
  let db: PrismaClient;
  let pairingDb: PrismaClient;
  let executor: { disconnect: () => Promise<void> } | null = null;
  let server: Server;
  let base = "";
  let tenantId = "";
  let otherTenant = "";
  type Role = "OWNER" | "ADMIN" | "MEMBER";
  type Person = { id: string; tenantId: string; login: string; bearer: string };
  type Phone = { deviceId: string; keyId: string; key: Key; sessions: string[] };
  type Installation = { installationId: string; keyId: string; key: Key };

  // The same person in a new login; null = a login without the stable id.
  const login = (p: { id: string; tenantId: string }, pushSessionId: string | null = randomUUID()): Person => ({
    id: p.id, tenantId: p.tenantId, login: pushSessionId ?? "",
    bearer: jwt.sign({ userId: p.id, tenantId: p.tenantId, role: "OWNER", ...(pushSessionId ? { pushSessionId } : {}) },
      process.env.JWT_SECRET!, { expiresIn: "10m" }) });
  async function person(role: Role = "OWNER", tenant = tenantId): Promise<Person> {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: tenant, role, email: id + "@example.invalid", emailVerifiedAt: new Date() } });
    return login({ id, tenantId: tenant });
  }
  async function pair(p: Person, enrolled = true): Promise<Phone> {
    const key = await newKey();
    const [sessionId, phoneSession, deviceId, keyId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const at = new Date(Date.now() - 1000);
    const own = { tenantId: p.tenantId, userId: p.id };
    await db.pairingSession.createMany({ data: ([[sessionId, "owner"], [phoneSession, "phone"]] as const).map(([id, side]) => ({
      ...own, id, side, authenticatedAt: at, expiresAt: new Date(Date.now() + 300_000) })) });
    await db.deviceCredential.create({ data: { ...own, sessionId, phoneSession, deviceId, keyId, publicKey: key.publicKey,
      challengeHash: (randomUUID() + randomUUID()).replace(/-/g, ""), authorizedAt: at, validUntil: new Date(at.getTime() + 60_000),
      enrolledAt: enrolled ? at : null } });
    return { deviceId, keyId, key, sessions: [sessionId, phoneSession] };
  }
  async function enrollment(p: Person, phone: Phone, o: { key?: Key; approveWith?: Key; signWith?: Key; issuedAtMs?: number;
    installationId?: string; as?: { tenantId: string; userId: string } } = {}) {
    const { installationIdFor, phoneStatement } = await import("../phone-installations");
    const key = o.key ?? await newKey();
    const actor = o.as ?? { tenantId: p.tenantId, userId: p.id };
    const said = { installationId: o.installationId ?? installationIdFor(actor, key.publicKey), keyId: randomUUID(), publicKey: key.publicKey,
      deviceId: phone.deviceId, deviceKeyId: phone.keyId, issuedAtMs: o.issuedAtMs ?? Date.now() };
    const text = phoneStatement(actor, said);
    return { key, body: { ...said, approval: await (o.approveWith ?? phone.key).sign(text), signature: await (o.signWith ?? key).sign(text) } };
  }
  async function send(p: Person | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + "/api/v1" + path, { method, headers: { ...(p ? { authorization: `Bearer ${p.bearer}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
  }
  const post = (p: Person | null, body: unknown) => send(p, "POST", "/media/phone-installations", body);
  const remove = (p: Person, id: string) => send(p, "DELETE", "/media/phone-installations/" + id);
  const refusal = { status: 409, body: { error: "refused" } };
  async function enrolled(p: Person, phone: Phone): Promise<Installation> {
    const { key, body } = await enrollment(p, phone);
    expect(await post(p, body)).toEqual({ status: 201, body: { installationId: body.installationId, keyId: body.keyId } });
    return { installationId: body.installationId, keyId: body.keyId, key };
  }
  async function proof(p: Person, operation: string, body: unknown, by: Installation) {
    const { callerStatement, sha256 } = await import("../caller-identity");
    const { canonical } = await import("../../run/executor-contract");
    const claim = { kind: "phone" as const, credentialId: by.installationId, keyId: by.keyId, requestId: randomUUID(), issuedAtMs: Date.now() };
    const signature = await by.key.sign(callerStatement({ tenantId: p.tenantId, userId: p.id }, operation, claim, sha256(canonical(body))));
    return { "x-braavo-caller": ["1", claim.kind, claim.credentialId, claim.keyId, claim.requestId, claim.issuedAtMs, signature].join(".") };
  }
  // A chat message on a run: the case this key is for.
  async function chat(p: Person, by: Installation) {
    const path = `/runs/${randomUUID()}/chat`;
    const body = { text: randomUUID() };
    return (await send(p, "POST", path, body, await proof(p, "POST " + path, body, by))).status;
  }
  const row = (id: string) => db.phoneInstallation.findFirstOrThrow({ where: { installationId: id } });
  // CI's first pass runs before the runtime role exists; its second pass runs this file again with the role (TEST_RUNTIME_DATABASE_URL).
  let appRole = false;
  // One statement as a restricted role, whichever role the API runs as here.
  const as = <T,>(role: "aicos_app" | "aicos_pairing", tenant: string, work: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenant}, true)`;
      return work(tx);
    });

  beforeAll(async () => {
    db = makeClient();
    [{ there: appRole }] = await db.$queryRaw<[{ there: boolean }]>`SELECT to_regrole('aicos_app') IS NOT NULL AS there`;
    if (process.env.TEST_RUNTIME_DATABASE_URL) expect(appRole).toBe(true);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
    ({ tenantId } = await seedTenant(db, "ek106-phone"));
    otherTenant = (await seedTenant(db, "ek106-phone-other")).tenantId;
    // CI provides the login of the pairing executor; without it the owner takes its role per transaction.
    const url = process.env.TEST_PAIRING_DATABASE_URL;
    pairingDb = url ? new PrismaClient({ datasources: { db: { url } } }) : db;
    const { configureCredentialExecutor } = await import("../../../lib/device-credential-store");
    const { currentTenantId } = await import("../../../lib/tenant-context");
    // With both restricted logins: the executor exactly as the API starts it, with its own checks of its rights.
    if (url && process.env.TEST_RUNTIME_DATABASE_URL) {
      vi.stubEnv("PAIRING_DATABASE_URL", url);
      vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
      executor = await (await import("../../../lib/pairing-bootstrap")).bootstrapPairing();
    } else configureCredentialExecutor(action => pairingDb.$transaction(async tx => {
      if (!url) await tx.$executeRawUnsafe("SET LOCAL ROLE aicos_pairing");
      const [bound] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT current_user = 'aicos_pairing' AND set_config('app.tenant_id', ${currentTenantId()}, true) IS NOT NULL AS ok`;
      if (!bound?.ok) throw new Error("pairing executor unavailable");
      return action(tx);
    }, { timeout: 20_000 }));
    const { generationCallerGate } = await import("../generation-caller");
    const { mediaRouter } = await import("../media.router");
    const { errorHandler } = await import("../../../middleware/error");
    const web = express();
    web.use(express.json());
    const api = express.Router();
    api.use(generationCallerGate());
    api.use("/media", mediaRouter);
    api.use((_req, res) => { res.json({ served: true }); });
    web.use("/api/v1", api);
    web.use(errorHandler);
    await new Promise<void>(done => { server = web.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    vi.stubEnv("GENERATION_CALLER_IDENTITY", "true");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    const { redis } = await import("../../../lib/redis");
    redis.disconnect();
    await dropTenants(db, [tenantId, otherTenant]);
    await executor?.disconnect();
    if (pairingDb !== db) await pairingDb.$disconnect();
    await db.$disconnect();
  });

  it("signs the exact texts of the contract", async () => {
    const { installationIdFor, phoneStatement } = await import("../phone-installations");
    const a = { tenantId: "t", userId: "u" };
    const said = { installationId: "i", keyId: "k", publicKey: "p", deviceId: "d", deviceKeyId: "dk", issuedAtMs: 5 };
    expect(phoneStatement(a, said)).toBe('["braavo.phone-installation",1,"ES256","t","u","d","dk","i","k","p",5]');
    // First 16 bytes of SHA-256 of ["braavo.phone-installation",1,"id","t","u","p"], version 8, variant 10.
    const h = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode('["braavo.phone-installation",1,"id","t","u","p"]'))).toString("hex");
    const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
    expect(installationIdFor(a, "p")).toBe(`${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`);
  });

  it("does not exist while both switches are off, and with either on", async () => {
    const me = await person();
    const phone = await pair(me);
    const mine = await enrolled(me, phone);
    for (const off of ["", "false", "1", "TRUE"]) {
      vi.stubEnv("MEDIA_CALLER_IDENTITY", off);
      vi.stubEnv("GENERATION_CALLER_IDENTITY", off);
      expect((await post(me, (await enrollment(me, phone)).body)).status).toBe(404);
      expect((await remove(me, mine.installationId)).status).toBe(404);
      // The run routes ask nobody and look at no header.
      expect((await send(me, "POST", `/runs/${randomUUID()}/chat`, {}, { "x-braavo-caller": "1.phone.x" })).status).toBe(200);
    }
    expect((await row(mine.installationId)).revokedAt).toBeNull();
    vi.stubEnv("GENERATION_CALLER_IDENTITY", "true");
    await enrolled(me, phone);
    vi.stubEnv("GENERATION_CALLER_IDENTITY", "");
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    await enrolled(me, phone);
    expect((await post(null, {})).status).toBe(401);
  });

  it("enrolls with the paired phone, then signs run routes without a pairing session", async () => {
    const me = await person("ADMIN");
    const phone = await pair(me);
    const mine = await enrolled(me, phone);
    expect(await row(mine.installationId)).toMatchObject({ tenantId, userId: me.id, keyId: mine.keyId, publicKey: mine.key.publicKey,
      deviceKey: phone.key.publicKey, pushSession: me.login, revokedAt: null });
    expect(await chat(me, mine)).toBe(200);
    await db.pairingSession.updateMany({ where: { tenantId, id: { in: phone.sessions } }, data: { revokedAt: new Date() } });
    expect(await chat(me, mine)).toBe(200);
    // Only its own key, its own key id, and each proof once.
    expect(await chat(me, { ...mine, key: await newKey() })).toBe(403);
    expect(await chat(me, { ...mine, keyId: randomUUID() })).toBe(403);
    expect(await chat(me, { ...mine, installationId: randomUUID() })).toBe(403);
    const path = `/pipelines/${randomUUID()}/run`;
    const once = await proof(me, "POST " + path, {}, mine);
    expect((await send(me, "POST", path + "?x=1", {}, once)).status).toBe(403);
    expect((await send(me, "POST", path, {}, once)).status).toBe(200);
    expect((await send(me, "POST", path, {}, once)).status).toBe(403);
    expect((await send(me, "POST", path, {})).status).toBe(403);
    // A header with this kind and anything but UUIDs is no claim.
    const { parseCallerHeader } = await import("../caller-identity");
    const header = once["x-braavo-caller"].split(".");
    expect(parseCallerHeader(header.join("."))).toMatchObject({ kind: "phone", credentialId: mine.installationId });
    for (const at of [2, 3]) expect(parseCallerHeader(header.map((v, i) => i === at ? "phone-1" : v).join("."))).toBeNull();
    const log = await db.activityLog.findMany({ where: { tenantId, actor: me.id }, orderBy: { createdAt: "asc" } });
    expect(log.map(l => [l.action, l.resourceId])).toEqual([["phone_installation.enrolled", mine.installationId],
      ...[1, 2, 3].map(() => ["caller.verified", "phone:" + mine.installationId])]);
  });

  it("refuses a stolen session without the paired phone, and every wrong statement, with one answer", async () => {
    const me = await person();
    const phone = await pair(me);
    const thief = await newKey();
    const good = (await enrollment(me, phone)).body;
    const wrong: Array<[string, unknown]> = [
      ["approved by another key", (await enrollment(me, phone, { approveWith: thief })).body],
      ["approved by the new key itself", (await enrollment(me, phone, { key: thief, approveWith: thief })).body],
      ["no possession of the new key", (await enrollment(me, phone, { signWith: thief })).body],
      ["the paired key as its own lasting key", (await enrollment(me, phone, { key: phone.key })).body],
      ["an id of its own choice", (await enrollment(me, phone, { installationId: randomUUID() })).body],
      ["too old", (await enrollment(me, phone, { issuedAtMs: Date.now() - 31_000 })).body],
      ["from the future", (await enrollment(me, phone, { issuedAtMs: Date.now() + 60_000 })).body],
      ["changed after signing", { ...good, keyId: randomUUID() }],
      ["an unknown phone", { ...good, deviceId: randomUUID() }],
      ["an unknown field", { ...good, app: "ios" }],
      ["a missing field", { ...good, approval: undefined }],
      ["nothing", {}],
    ];
    for (const [why, body] of wrong) expect([why, await post(me, body)]).toEqual([why, refusal]);
    // A login without the stable id cannot enroll, even with the phone.
    expect(await post(login(me, null), good)).toEqual(refusal);
    expect(await db.phoneInstallation.count({ where: { tenantId, userId: me.id } })).toBe(0);
    expect(await db.activityLog.count({ where: { tenantId, actor: me.id } })).toBe(0);
    expect((await post(me, good)).status).toBe(201);
  });

  it("needs a paired key that is live with both its pairing sessions at that moment", async () => {
    const ends: Array<[string, (p: Person, f: Phone) => Promise<unknown>]> = [
      ["owner session revoked", (_p, f) => db.pairingSession.update({ where: { id: f.sessions[0] }, data: { revokedAt: new Date() } })],
      ["phone session revoked", (_p, f) => db.pairingSession.update({ where: { id: f.sessions[1] }, data: { revokedAt: new Date() } })],
      ["phone revoked", (_p, f) => db.deviceCredential.update({ where: { publicKey: f.key.publicKey }, data: { revokedAt: new Date() } })],
      ["demoted", p => db.user.update({ where: { id: p.id }, data: { role: "MEMBER" } })],
      ["address not verified", p => db.user.update({ where: { id: p.id }, data: { emailVerifiedAt: null } })],
    ];
    for (const [why, end] of ends) {
      const p = await person();
      const phone = await pair(p);
      await end(p, phone);
      expect([why, await post(p, (await enrollment(p, phone)).body)]).toEqual([why, refusal]);
    }
    const p = await person();
    expect(await post(p, (await enrollment(p, await pair(p, false))).body)).toEqual(refusal); // never confirmed
  });

  it("takes nobody else's phone, person or workspace", async () => {
    const [me, peer, stranger] = [await person(), await person(), await person("OWNER", otherTenant)];
    const phone = await pair(me);
    for (const p of [peer, stranger]) {
      // My phone vouches for my statement or for theirs: neither enrolls in their session.
      expect(await post(p, (await enrollment(me, phone)).body)).toEqual(refusal);
      expect(await post(p, (await enrollment(p, phone)).body)).toEqual(refusal);
    }
    const mine = await enrolled(me, phone);
    for (const p of [peer, stranger]) {
      expect(await chat(p, mine)).toBe(403);
      expect(await remove(p, mine.installationId)).toEqual(refusal);
    }
    expect((await row(mine.installationId)).revokedAt).toBeNull();
    // The same key is no second installation anywhere.
    const theirs = await pair(stranger);
    expect(await post(stranger, (await enrollment(stranger, theirs, { key: mine.key })).body)).toEqual(refusal);
  });

  it("takes an enrollment once, also after its revocation", async () => {
    const me = await person();
    const { body } = await enrollment(me, await pair(me));
    expect((await post(me, body)).status).toBe(201);
    expect(await post(me, body)).toEqual(refusal);
    expect((await row(body.installationId)).revokedAt).toBeNull(); // the refusal took nothing away
    expect((await remove(me, body.installationId)).status).toBe(200);
    expect(await post(me, body)).toEqual(refusal);
    expect((await row(body.installationId)).revokedAt).not.toBeNull();
  });

  it("belongs to its login, and a new key of that login replaces it", async () => {
    const me = await person();
    const phone = await pair(me);
    const first = await enrolled(me, phone);
    const later = login(me);
    expect(await chat(later, first)).toBe(403);
    expect(await chat(login(me, null), first)).toBe(403);
    // Another login keeps its own beside it.
    const other = await enrolled(later, phone);
    const second = await enrolled(me, phone);
    expect([await chat(me, first), await chat(me, second), await chat(later, other)]).toEqual([403, 200, 200]);
    const log = await db.activityLog.findMany({ where: { tenantId, actor: me.id, action: "phone_installation.revoked" } });
    expect(log.map(l => [l.resourceId, l.details])).toEqual([[first.installationId, { reason: "replaced" }]]);
    // Two at once: one stays.
    const both = await Promise.all([1, 2].map(async () => post(me, (await enrollment(me, phone)).body)));
    expect(both.map(r => r.status)).toContain(201);
    expect(await db.phoneInstallation.count({ where: { tenantId, userId: me.id, pushSession: me.login, revokedAt: null } })).toBe(1);
  });

  it("is removed by its person from any login, for good, and says so again", async () => {
    const me = await person();
    const mine = await enrolled(me, await pair(me));
    expect(await remove(login(me), mine.installationId)).toEqual({ status: 200, body: { status: "revoked" } });
    const { revokedAt } = await row(mine.installationId);
    expect(revokedAt).not.toBeNull();
    expect(await remove(me, mine.installationId)).toEqual({ status: 200, body: { status: "revoked" } });
    expect((await row(mine.installationId)).revokedAt).toEqual(revokedAt);
    expect(await chat(me, mine)).toBe(403);
    for (const id of [randomUUID(), "x", mine.installationId.toUpperCase()]) expect(await remove(me, id)).toEqual(refusal);
    expect(await db.activityLog.count({ where: { tenantId, actor: me.id, action: "phone_installation.revoked" } })).toBe(1);
    // Neither the owner of the table nor the runtime role brings it back, changes it or deletes it.
    const where = { tenantId, installationId: mine.installationId };
    await expect(db.phoneInstallation.updateMany({ where, data: { revokedAt: null } })).rejects.toThrow("immutable phone installation");
    if (appRole) await expect(as("aicos_app", tenantId, tx => tx.phoneInstallation.updateMany({ where, data: { revokedAt: null } }))).rejects.toThrow();
    await expect(db.phoneInstallation.updateMany({ where, data: { pushSession: randomUUID() } })).rejects.toThrow("immutable phone installation");
    if (appRole) await expect(as("aicos_app", tenantId, tx => tx.phoneInstallation.deleteMany({ where }))).rejects.toThrow("retained ledger row");
  });

  it("ends with the paired phone that vouched for it, also in the middle of an enrollment", async () => {
    const me = await person();
    const phone = await pair(me);
    const other = await pair(me);
    const mine = await enrolled(me, phone);
    const later = login(me);
    const kept = await enrolled(later, other);
    // As the pairing executor does it (deviceCredentialStore.revoke).
    await as("aicos_pairing", tenantId, tx => tx.deviceCredential.updateMany({
      where: { tenantId, userId: me.id, publicKey: phone.key.publicKey }, data: { revokedAt: new Date() } }));
    expect((await row(mine.installationId)).revokedAt).not.toBeNull();
    expect([await chat(me, mine), await chat(later, kept)]).toEqual([403, 200]);
    const log = await db.activityLog.findMany({ where: { tenantId, actor: me.id, action: "phone_installation.revoked" } });
    expect(log.map(l => [l.resourceId, l.details])).toEqual([[mine.installationId, { reason: "paired phone revoked" }]]);

    const { body } = await enrollment(me, other);
    let answer!: ReturnType<typeof post>;
    await db.$transaction(async tx => {
      await tx.deviceCredential.updateMany({ where: { tenantId, publicKey: other.key.publicKey }, data: { revokedAt: new Date() } });
      answer = post(me, body);
      await vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%phone_installations%'`;
        expect(n).toBe(1);
      }, { timeout: 10_000, interval: 50 });
    }, { timeout: 20_000 });
    expect(await answer).toEqual(refusal);
    expect(await db.phoneInstallation.count({ where: { tenantId, userId: me.id, revokedAt: null } })).toBe(0);
  });

  it("waits for the locks of an account closure and of a revocation without a deadlock", async () => {
    const waiting = (like: string) => vi.waitFor(async () => {
      const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${like}`;
      expect(n).toBe(1);
    }, { timeout: 10_000, interval: 50 });
    const me = await person();
    const phone = await pair(me);
    await enrolled(me, phone);
    // Closure: workspace and person first, then the phone. The enrollment holds nothing it needs.
    const { body } = await enrollment(me, phone);
    let answer!: ReturnType<typeof post>;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${me.id} FOR UPDATE`;
      answer = post(me, body);
      await waiting("%phone_installations%");
      await tx.deviceCredential.updateMany({ where: { tenantId, publicKey: phone.key.publicKey }, data: { revokedAt: new Date() } });
    }, { timeout: 20_000 });
    expect(await answer).toEqual(refusal);
    expect(await db.phoneInstallation.count({ where: { tenantId, userId: me.id, revokedAt: null } })).toBe(0);

    // A removal in the same moment: it waits for the closure, which can still end the key itself.
    const third = await pair(me);
    const leaving = await enrolled(me, third);
    let removed!: ReturnType<typeof remove>;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${me.id} FOR UPDATE`;
      removed = remove(me, leaving.installationId);
      await waiting("%FROM tenants%FOR KEY SHARE%");
      await tx.deviceCredential.updateMany({ where: { tenantId, publicKey: third.key.publicKey }, data: { revokedAt: new Date() } });
    }, { timeout: 20_000 });
    expect(await removed).toEqual({ status: 200, body: { status: "revoked" } });
    const ends = await db.activityLog.findMany({ where: { tenantId, action: "phone_installation.revoked", resourceId: leaving.installationId } });
    expect(ends.map(l => l.details)).toEqual([{ reason: "paired phone revoked" }]);

    // A revocation that comes while a key is being replaced ends the new one too.
    const next = await pair(me);
    await enrolled(me, next);
    let revoked!: Promise<unknown>;
    await as("aicos_pairing", tenantId, async tx => {
      await tx.phoneInstallation.create({ data: { installationId: randomUUID(), tenantId, userId: me.id, keyId: randomUUID(),
        publicKey: (await newKey()).publicKey, deviceKey: next.key.publicKey, pushSession: me.login } });
      revoked = db.deviceCredential.updateMany({ where: { tenantId, publicKey: next.key.publicKey }, data: { revokedAt: new Date() } }).then(r => r);
      await waiting("%device_credentials%");
    });
    await revoked;
    expect(await db.phoneInstallation.count({ where: { tenantId, userId: me.id, revokedAt: null } })).toBe(0);
  });

  it("stops with the role or the verified address", async () => {
    const me = await person();
    const mine = await enrolled(me, await pair(me));
    const { liveCallerKey } = await import("../caller-identity");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const key = () => runWithTenant(tenantId, () => liveCallerKey({ tenantId, userId: me.id, pushSessionId: me.login },
      { kind: "phone", credentialId: mine.installationId, keyId: mine.keyId }));
    expect(await key()).toBe(mine.key.publicKey);
    await db.user.update({ where: { id: me.id }, data: { role: "MEMBER" } });
    // Without the role nobody is asked for a proof on these routes, and this key proves nothing.
    expect([await key(), await chat(me, mine)]).toEqual([null, 200]);
    await db.user.update({ where: { id: me.id }, data: { role: "OWNER", emailVerifiedAt: null } });
    expect([await key(), await chat(me, mine)]).toEqual([null, 403]);
  });

  it("takes part in a sealed session only while its login, its key and its person are live (ONY-15)", async () => {
    const { livePhoneKeys } = await import("../caller-identity");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { cleanupPushSession } = await import("../../../lib/pushCleanup");
    // The sign-in writes this row; its id is the stable id of the login.
    const signedIn = (p: Person) => db.pushSession.create({ data: { id: p.login, userId: p.id, tenantId: p.tenantId, expiresAt: new Date(Date.now() + 600_000) } });
    const live = async (p: { id: string; tenantId: string }, take = 8) =>
      (await runWithTenant(p.tenantId, () => livePhoneKeys({ tenantId: p.tenantId, userId: p.id }, take))).map(k => k.installationId);
    const one = async (role: Role = "OWNER", tenant = tenantId) => {
      const p = await person(role, tenant), paired = await pair(p);
      await signedIn(p);
      return { p, paired, mine: await enrolled(p, paired) };
    };

    const { p: me, paired, mine } = await one();
    expect(await runWithTenant(tenantId, () => livePhoneKeys({ tenantId, userId: me.id }, 8))).toEqual([
      { installationId: mine.installationId, keyId: mine.keyId, publicKey: mine.key.publicKey, pushSession: me.login }]);
    // The five minutes of the pairing do not matter; that is what the lasting key is for.
    await db.pairingSession.updateMany({ where: { tenantId, id: { in: paired.sessions } }, data: { revokedAt: new Date() } });
    expect(await live(me)).toEqual([mine.installationId]);

    // Nobody else's: neither a colleague's nor another workspace's, in both directions.
    const elsewhere = (await seedTenant(db, "ony15-elsewhere")).tenantId;
    const peer = await one("ADMIN"), stranger = await one("OWNER", elsewhere);
    expect(await live(peer.p)).toEqual([peer.mine.installationId]);
    expect(await live(stranger.p)).toEqual([stranger.mine.installationId]);
    expect(await live({ id: me.id, tenantId: elsewhere })).toEqual([]);
    expect(await live({ id: stranger.p.id, tenantId })).toEqual([]);
    await dropTenants(db, [elsewhere]);

    // A second phone stands beside it, newest first and never more than asked for. The real sign-out of one ends that one.
    const second = login(me);
    await signedIn(second);
    const newer = await enrolled(second, await pair(me));
    expect(await live(me)).toEqual([newer.installationId, mine.installationId]);
    expect(await live(me, 1)).toEqual([newer.installationId]);
    await cleanupPushSession({ headers: { authorization: `Bearer ${second.bearer}` }, body: {} });
    expect(await live(me)).toEqual([mine.installationId]);
    // Signing in again gives the ended key nothing back.
    await signedIn(login(me));
    expect(await live(me)).toEqual([mine.installationId]);

    const ends: Array<[string, (x: Awaited<ReturnType<typeof one>>) => Promise<unknown>]> = [
      ["removed", x => remove(x.p, x.mine.installationId)],
      ["paired phone revoked", x => db.deviceCredential.update({ where: { publicKey: x.paired.key.publicKey }, data: { revokedAt: new Date() } })],
      ["login run out", x => db.pushSession.update({ where: { id: x.p.login }, data: { expiresAt: new Date(Date.now() - 1) } })],
      ["login of another person", x => db.pushSession.update({ where: { id: x.p.login }, data: { userId: peer.p.id } })],
      ["demoted", x => db.user.update({ where: { id: x.p.id }, data: { role: "MEMBER" } })],
      ["address not verified", x => db.user.update({ where: { id: x.p.id }, data: { emailVerifiedAt: null } })],
    ];
    for (const [why, end] of ends) {
      const x = await one();
      expect([why, await live(x.p)]).toEqual([why, [x.mine.installationId]]);
      await end(x);
      expect([why, await live(x.p)]).toEqual([why, []]);
    }
  });

  it("can be made, listed and removed with only sealed sessions on, and opens nothing else (ONY-15)", async () => {
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "");
    vi.stubEnv("GENERATION_CALLER_IDENTITY", "");
    const me = await person();
    const list = async () => {
      const { status, body } = await send(me, "GET", "/media/caller-grants/installations");
      return status === 200 ? body.installations.map((i: { applicationId: string }) => i.applicationId) : status;
    };
    expect(await list()).toBe(404);
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "true");
    try {
      const mine = await enrolled(me, await pair(me));
      const applicationId = "phone:" + mine.installationId;
      expect(await list()).toContain(applicationId);
      expect((await send(me, "GET", "/media/caller-grants")).status).toBe(404);
      expect((await send(me, "POST", "/media/caller-grants/installations", {})).status).toBe(404);
      expect((await send(me, "POST", "/media/caller-grants",
        { applicationId, operation: "media.generate", provider: "FAL", model: "fal-ai/flux/schnell" })).status).toBe(404);
      expect((await remove(me, mine.installationId)).status).toBe(200);
      expect(await list()).not.toContain(applicationId);
    } finally { vi.stubEnv("RELAY_SEALED_ENVELOPE", ""); }
  });

  it("can be made, listed and removed with only the proof on the other routes", async () => {
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "");
    const me = await person();
    const phone = await pair(me);
    const mine = await enrolled(me, phone);
    const list = async () => {
      const { status, body } = await send(me, "GET", "/media/caller-grants/installations");
      return [status, body.installations?.map((i: { applicationId: string }) => i.applicationId)];
    };
    expect(await list()).toEqual([200, ["device:" + phone.deviceId, "phone:" + mine.installationId]]);
    expect(await send(me, "GET", "/media/caller-grants")).toEqual({ status: 200, body: { grants: [] } });
    expect((await remove(me, mine.installationId)).status).toBe(200);
    expect(await list()).toEqual([200, ["device:" + phone.deviceId]]);
  });

  it("gets grants like the other apps, only while it is live", async () => {
    const [me, peer] = [await person(), await person("ADMIN")];
    const theirs = await enrolled(peer, await pair(peer));
    const phone = await pair(me);
    const mine = await enrolled(me, phone);
    const applicationId = "phone:" + mine.installationId;
    const grant = async (p: Person, by: Installation, id: string, model = "fal-ai/flux/schnell") => {
      const wanted = { applicationId: id, operation: "media.generate", provider: "FAL", model };
      return send(p, "POST", "/media/caller-grants", wanted, await proof(p, "POST /media/caller-grants", wanted, by));
    };
    const { body } = await send(me, "GET", "/media/caller-grants/installations");
    expect(body.installations).toEqual(expect.arrayContaining([
      { applicationId, app: "phone", name: null, enrolledAt: expect.any(String) }, expect.objectContaining({ applicationId: "device:" + phone.deviceId })]));
    expect(body.installations).toHaveLength(2);
    expect((await grant(me, mine, "phone:not-an-id")).status).toBe(400);
    for (const [p, by, id] of [[me, mine, "phone:" + randomUUID()], [peer, theirs, applicationId]] as const) expect((await grant(p, by, id)).status).toBe(404);

    // Generation itself: the proof of the phone, and then the grant for exactly this model.
    const { requireVerifiedCaller, callerHeader, mediaGenerateOperation } = await import("../caller-identity");
    const { requireMediaAccess } = await import("../media-access");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const target = { provider: "FAL" as const, model: "fal-ai/flux/schnell" };
    const generates = async (pushSessionId = me.login, between = async () => {}) => {
      const wanted = { prompt: "a red bicycle" };
      const req = { auth: { tenantId, userId: me.id, role: "OWNER", pushSessionId }, body: wanted,
        headers: { [callerHeader]: (await proof(me, mediaGenerateOperation, wanted, mine))["x-braavo-caller"] } } as any;
      return runWithTenant(tenantId, async () => {
        let error: unknown;
        await requireVerifiedCaller(mediaGenerateOperation)(req, {} as any, (e?: unknown) => { error = e; });
        if (error) return false;
        await between();
        return requireMediaAccess(req, target, wanted.prompt).then(() => true, () => false);
      });
    };
    expect(await generates()).toBe(false);
    expect((await grant(me, mine, applicationId)).status).toBe(201);
    expect(await generates()).toBe(true);
    expect(await generates(randomUUID())).toBe(false);
    // Removed between the proof and the use.
    expect(await generates(me.login, async () => { await remove(me, mine.installationId); })).toBe(false);
    // It changes no grant itself any more, and none can be made for it from another login either.
    expect((await grant(me, mine, applicationId, "fal-ai/flux/dev")).body.code).toBe("CALLER_IDENTITY_REQUIRED");
    const elsewhere = login(me);
    const spare = await enrolled(elsewhere, phone);
    expect((await grant(elsewhere, spare, applicationId, "fal-ai/flux/dev")).status).toBe(404);
    expect((await send(me, "GET", "/media/caller-grants/installations")).body.installations.map((i: { applicationId: string }) => i.applicationId))
      .toEqual(["device:" + phone.deviceId, "phone:" + spare.installationId]);

    // At the limit the grants of a removed phone make room, those of a live one do not.
    const current = await enrolled(me, phone);
    await db.callerModelGrant.createMany({ data: Array.from({ length: 199 }, (_, i) => ({ tenantId, userId: me.id, grantedBy: me.id,
      applicationId: "phone:" + current.installationId, operation: "media.generate", provider: "ELEVENLABS", model: "m" + i, voice: "Rachel" })) });
    expect((await grant(me, current, "phone:" + current.installationId)).status).toBe(201);
    expect(await db.callerModelGrant.count({ where: { tenantId, userId: me.id, applicationId, revokedAt: null } })).toBe(0);
    expect((await grant(me, current, "phone:" + current.installationId, "fal-ai/flux/dev")).body.code).toBe("CALLER_GRANT_LIMIT");
  });

  it("limits the attempts of one person, and still lets that person remove a key", async () => {
    const [me, peer] = [await person(), await person()];
    const mine = await enrolled(me, await pair(me));
    const answers = [];
    for (let i = 0; i < 20; i++) answers.push((await post(me, {})).status);
    expect(answers).toEqual([...Array(19).fill(409), 429]);
    expect((await post(peer, {})).status).toBe(409);
    expect((await remove(me, mine.installationId)).status).toBe(200);
  });

  it("is hidden from another workspace, and only the pairing executor adds one", async () => {
    const me = await person();
    const phone = await pair(me);
    const mine = await enrolled(me, phone);
    const where = { installationId: mine.installationId };
    for (const role of appRole ? ["aicos_app", "aicos_pairing"] as const : ["aicos_pairing"] as const) {
      expect(await as(role, tenantId, tx => tx.phoneInstallation.count({ where }))).toBe(1);
      expect(await as(role, otherTenant, tx => tx.phoneInstallation.count())).toBe(0);
      expect(await as(role, "", tx => tx.phoneInstallation.count())).toBe(0);
    }
    const revoke = (role: "aicos_app" | "aicos_pairing", tenant: string) =>
      as(role, tenant, tx => tx.phoneInstallation.updateMany({ where, data: { revokedAt: new Date() } }));
    if (appRole) expect((await revoke("aicos_app", otherTenant)).count).toBe(0);
    await expect(revoke("aicos_pairing", tenantId)).rejects.toThrow("permission denied");
    const fresh = async () => ({ installationId: randomUUID(), tenantId, userId: me.id, keyId: randomUUID(), publicKey: (await newKey()).publicKey,
      deviceKey: phone.key.publicKey, pushSession: randomUUID() });
    const one = await fresh();
    if (appRole) await expect(as("aicos_app", tenantId, tx => tx.phoneInstallation.create({ data: one }))).rejects.toThrow("row-level security");
    await expect(as("aicos_pairing", otherTenant, tx => tx.phoneInstallation.create({ data: one }))).rejects.toThrow("row-level security");
    await expect(as("aicos_pairing", tenantId, tx => tx.phoneInstallation.deleteMany({ where }))).rejects.toThrow("permission denied");
    await as("aicos_pairing", tenantId, tx => tx.phoneInstallation.create({ data: one }));
  });
});
