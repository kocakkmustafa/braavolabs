import { createHash, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();
vi.mock("../../../middleware/rateLimit", async (original) => ({
  ...await original<typeof import("../../../middleware/rateLimit")>(),
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("EK1-06 grants per installation (Postgres, Redis)", () => {
  let db: PrismaClient;
  let server: Server;
  let base = "";
  const tenants: string[] = [];
  type Person = { id: string; tenantId: string; bearer: string };

  async function person(tenantId: string, role: "OWNER" | "ADMIN" | "MEMBER"): Promise<Person> {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId, role, email: id + "@example.invalid", emailVerifiedAt: new Date() } });
    return { id, tenantId, bearer: jwt.sign({ userId: id, tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "10m" }) };
  }
  type App = { computerId: string; keyId: string; key: CryptoKey };
  async function connect(p: Person): Promise<App> {
    const [computerId, keyId] = [randomUUID(), randomUUID()];
    const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
    await db.executorCredential.create({ data: { computerId, tenantId: p.tenantId, userId: p.id, keyId, publicKey } });
    return { computerId, keyId, key: k.privateKey };
  }
  const computer = async (p: Person) => "executor:" + (await connect(p)).computerId;
  /** What one of the person's apps sends beside a request. */
  async function proof(p: Person, by: App, operation: string, body: unknown = null) {
    const { callerStatement, sha256 } = await import("../caller-identity");
    const { canonical } = await import("../../run/executor-contract");
    const claim = { kind: "executor" as const, credentialId: by.computerId, keyId: by.keyId, requestId: randomUUID(), issuedAtMs: Date.now() };
    const text = callerStatement({ tenantId: p.tenantId, userId: p.id }, operation, claim, sha256(canonical(body)));
    const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, by.key, new TextEncoder().encode(text))).toString("base64url");
    return { "x-braavo-caller": ["1", claim.kind, claim.credentialId, claim.keyId, claim.requestId, claim.issuedAtMs, signature].join(".") };
  }
  // The app a person makes changes with, connected at the first change.
  const apps = new Map<string, Promise<App>>();
  const appOf = (p: Person) => apps.get(p.id) ?? apps.set(p.id, connect(p)).get(p.id)!;
  async function call(p: Person, method: string, path = "", body?: object, headers?: Record<string, string>) {
    const signed = headers ?? (method === "GET" ? {} : await proof(p, await appOf(p), `${method} /media/caller-grants${path}`, body));
    const res = await fetch(`${base}/api/v1/media/caller-grants${path}`, { method,
      headers: { authorization: `Bearer ${p.bearer}`, "content-type": "application/json", ...signed }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
  }
  const image = (applicationId: string) => ({ applicationId, operation: "media.generate", provider: "FAL", model: "fal-ai/flux/schnell" });

  beforeAll(async () => {
    db = makeClient();
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
    for (const on of ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"]) vi.stubEnv(on, "true");
    const { mediaRouter } = await import("../media.router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/api/v1/media", mediaRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, tenants);
    await db.$disconnect();
    (await import("../../../lib/redis")).redis.disconnect();
  });

  it("changes a grant only with the proof of one of the person's own apps, for exactly that request", async () => {
    const { tenantId } = await seedTenant(db, "ek106-grants-proof");
    tenants.push(tenantId);
    const [me, peer, member] = [await person(tenantId, "OWNER"), await person(tenantId, "ADMIN"), await person(tenantId, "MEMBER")];
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    const [app, theirs, target] = [await connect(me), await connect(peer), image(await computer(me))];
    const add = "POST /media/caller-grants";
    const live = () => db.callerModelGrant.count({ where: { tenantId, revokedAt: null } });
    const needed = { status: 403, body: { error: "Caller identity required", code: "CALLER_IDENTITY_REQUIRED" } };
    const { env } = await import("../../../config/env");
    const { webOrigins } = await import("../../../lib/cors");
    const [origin] = webOrigins(env.NODE_ENV, env.APP_URL, process.env.ALLOWED_ORIGINS);
    expect(origin).toBeTruthy();
    const other = { ...target, model: "fal-ai/flux/dev" };
    for (const headers of [{}, { origin }, { "x-braavo-caller": "1.executor" }, await proof(me, app, add, other), await proof(me, app, "POST /media/caller-grants/", target),
      await proof(me, app, "media.generate", target), await proof(me, theirs, add, target), await proof(peer, theirs, add, target)]) {
      expect(await call(me, "POST", "", target, headers)).toMatchObject(needed);
    }
    expect(await live()).toBe(0);
    // Somebody who may change none hears that, with a proof or without.
    for (const headers of [{}, undefined]) {
      const refused = await call(member, "POST", "", target, headers);
      expect([refused.status, refused.body.error, refused.body.code]).toEqual([403, "Not allowed", undefined]);
    }

    const once = await proof(me, app, add, target);
    const made = await call(me, "POST", "", target, once);
    expect(made.status).toBe(201);
    expect(await call(me, "POST", "", target, once)).toMatchObject(needed);
    const path = "/" + made.body.id as string;
    for (const headers of [{}, { origin }, await proof(me, app, "DELETE /media/caller-grants/" + randomUUID())]) {
      expect(await call(me, "DELETE", path, undefined, headers)).toMatchObject(needed);
    }
    expect(await live()).toBe(1);
    // Reading asks for none.
    expect((await call(me, "GET")).body.grants).toHaveLength(1);
    expect((await call(me, "DELETE", path, undefined, await proof(me, app, "DELETE /media/caller-grants" + path))).status).toBe(204);
    expect(await live()).toBe(0);
    // A removed app proves nothing any more.
    await db.executorCredential.updateMany({ where: { tenantId, computerId: app.computerId }, data: { revokedAt: new Date() } });
    expect(await call(me, "POST", "", target, await proof(me, app, add, target))).toMatchObject(needed);

    const log = await db.activityLog.findMany({ where: { tenantId, action: "caller.verified" }, orderBy: { createdAt: "asc" } });
    expect(log.map(r => [r.actor, r.resourceId, (r.details as { operation: string }).operation])).toEqual([
      [me.id, "executor:" + app.computerId, add], [me.id, "executor:" + app.computerId, "DELETE /media/caller-grants/:id"]]);
  });

  it("answers both lists and takes a grant back, but gives none, with only the proof on the other routes", async () => {
    const { tenantId } = await seedTenant(db, "ek106-grants-lists");
    tenants.push(tenantId);
    const [me, member] = [await person(tenantId, "OWNER"), await person(tenantId, "MEMBER")];
    const mine = await computer(me);
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    const { id } = (await call(me, "POST", "", image(mine))).body;
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "");
    for (const path of ["", "/installations"]) expect((await call(me, "GET", path)).status).toBe(404);
    vi.stubEnv("GENERATION_CALLER_IDENTITY", "true");
    try {
      const { status, body } = await call(me, "GET", "/installations");
      expect([status, body.installations.map((i: { applicationId: string }) => i.applicationId)]).toEqual([200, expect.arrayContaining([mine])]);
      expect((await call(me, "GET")).body.grants.map((g: { id: string }) => g.id)).toEqual([id]);
      for (const path of ["", "/installations"]) expect((await call(member, "GET", path)).status).toBe(403);
      // No 404 to a change while the grant is still in the list: the apps read that as "gone".
      const given = await call(me, "POST", "", { ...image(mine), model: "fal-ai/flux/dev" });
      expect([given.status, given.body.code]).toEqual([409, "CALLER_GRANTS_OFF"]);
      const unproven = await call(me, "DELETE", "/" + id, undefined, {});
      expect([unproven.status, unproven.body.code]).toEqual([403, "CALLER_IDENTITY_REQUIRED"]);
      expect((await call(me, "GET")).body.grants).toHaveLength(1);
      expect((await call(me, "DELETE", "/" + id)).status).toBe(204);
      expect((await call(me, "GET")).body.grants).toEqual([]);
      expect(await db.callerModelGrant.count({ where: { tenantId, revokedAt: null } })).toBe(0);
    } finally { vi.stubEnv("GENERATION_CALLER_IDENTITY", ""); }
  });

  it("grants one exact target to one's own live installation, once, and takes it back for good", async () => {
    const { tenantId } = await seedTenant(db, "ek106-grants");
    const other = await seedTenant(db, "ek106-grants-other");
    tenants.push(tenantId, other.tenantId);
    const owner = await person(tenantId, "OWNER");
    const admin = await person(tenantId, "ADMIN");
    const member = await person(tenantId, "MEMBER");
    const stranger = await person(other.tenantId, "OWNER");
    const mine = await computer(admin);

    vi.stubEnv("MEDIA_CALLER_IDENTITY", "");
    expect((await call(admin, "GET")).status).toBe(404);
    expect((await call(admin, "POST", "", image(mine))).status).toBe(404);
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");

    // Not a member, not somebody else's installation, not an unknown or a foreign one.
    expect((await call(member, "GET")).status).toBe(403);
    expect((await call(member, "POST", "", image(await computer(member)))).status).toBe(403);
    expect((await call(owner, "POST", "", image(mine))).status).toBe(404);
    expect((await call(admin, "POST", "", image("executor:" + randomUUID()))).status).toBe(404);
    expect((await call(stranger, "POST", "", image(mine))).status).toBe(404);
    // Nothing that the route could never ask for, and no wildcard.
    for (const wrong of [{ model: "*" }, { model: "unknown" }, { operation: "chat" }, { provider: "OPENAI" }, { voice: "alloy" },
      { provider: "ELEVENLABS", model: "eleven_v3" }, { provider: "GOOGLE_TTS", model: "a", voice: "b" }, { provider: "GOOGLE_TTS", model: "..", voice: ".." }]) {
      expect((await call(admin, "POST", "", { ...image(mine), ...wrong })).status).toBe(400);
    }

    const both = await Promise.all([call(admin, "POST", "", image(mine)), call(admin, "POST", "", image(mine))]);
    expect(both.map(r => r.status).sort()).toEqual([201, 409]);
    expect(both.find(r => r.status === 409)!.body.code).toBe("CALLER_GRANT_EXISTS");
    const id = both.find(r => r.status === 201)!.body.id as string;
    expect((await call(admin, "POST", "", { ...image(mine), provider: "ELEVENLABS", model: "eleven_v3", voice: "Rachel" })).status).toBe(201);

    const { hasCallerGrant } = await import("../caller-grants");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const may = (p: Person, applicationId: string, target: object) => runWithTenant(p.tenantId, () => hasCallerGrant(
      { tenantId: p.tenantId, userId: p.id, applicationId, claim: { keyId: "unused" } }, { operation: "media.generate", provider: "FAL", model: "fal-ai/flux/schnell", ...target }));
    expect(await may(admin, mine, {})).toBe(true);
    expect(await may(admin, mine, { voice: "Rachel" })).toBe(false);
    expect(await may(admin, mine, { operation: "chat" })).toBe(false);
    expect(await may(admin, mine, { provider: "ELEVENLABS", model: "eleven_v3" })).toBe(false);
    expect(await may(admin, mine, { provider: "ELEVENLABS", model: "eleven_v3", voice: "Rachel" })).toBe(true);
    expect(await may(admin, await computer(admin), {})).toBe(false);
    expect(await may(owner, mine, {})).toBe(false);

    // The owner sees and revokes everybody's, an administrator only their own, another workspace nothing.
    expect((await call(owner, "GET")).body.grants).toHaveLength(2);
    const second = await person(tenantId, "ADMIN");
    expect((await call(second, "GET")).body.grants).toEqual([]);
    expect((await call(stranger, "GET")).body.grants).toEqual([]);
    for (const p of [second, stranger]) expect((await call(p, "DELETE", `/${id}`)).status).toBe(404);
    expect((await call(owner, "DELETE", `/${id}`)).status).toBe(204);
    expect((await call(admin, "DELETE", `/${id}`)).status).toBe(404);
    expect(await may(admin, mine, {})).toBe(false);
    expect((await call(admin, "POST", "", image(mine))).status).toBe(201);

    const log = await db.activityLog.findMany({ where: { tenantId, resource: "caller_model_grant" }, orderBy: { createdAt: "asc" } });
    expect(log.map(r => r.action)).toEqual(["caller_grant.created", "caller_grant.created", "caller_grant.revoked", "caller_grant.created"]);
    // A session whose person was demoted in the meantime decides nothing.
    await db.user.update({ where: { id: admin.id }, data: { role: "MEMBER" } });
    expect((await call(admin, "GET")).status).toBe(403);
  });

  it("keeps the grant of a phone to the key that had its device id", async () => {
    const { tenantId } = await seedTenant(db, "ek106-grants-phone");
    tenants.push(tenantId);
    const me = await person(tenantId, "OWNER");
    const deviceId = randomUUID();
    const phone = "device:" + deviceId;
    const enroll = async (enrolledAt: Date) => {
      const keyId = randomUUID();
      await db.deviceCredential.create({ data: { tenantId, userId: me.id, sessionId: randomUUID(), phoneSession: randomUUID(), 
        publicKey: "04" + (randomUUID() + randomUUID() + randomUUID() + randomUUID()).replace(/-/g, ""),
        challengeHash: createHash("sha256").update(randomUUID()).digest("hex"), deviceId, keyId, authorizedAt: enrolledAt, validUntil: new Date(enrolledAt.getTime() + 60_000), enrolledAt } });
      return keyId;
    };
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    const { hasCallerGrant } = await import("../caller-grants");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const may = (keyId: string) => runWithTenant(tenantId, () => hasCallerGrant({ tenantId, userId: me.id, applicationId: phone, claim: { keyId } },
      { operation: "media.generate", provider: "FAL", model: "fal-ai/flux/schnell" }));

    expect((await call(me, "POST", "", image(phone))).status).toBe(404);
    const first = await enroll(new Date(Date.now() - 60_000));
    expect((await call(me, "POST", "", image(phone))).status).toBe(201);
    expect(await may(first)).toBe(true);
    expect(await may(randomUUID())).toBe(false);

    // A second key with the same id: neither while both live, nor alone afterwards.
    const second = await enroll(new Date(Date.now() + 60_000));
    expect(await may(first)).toBe(false);
    expect(await may(second)).toBe(false);
    expect((await call(me, "POST", "", { ...image(phone), model: "fal-ai/flux/dev" })).status).toBe(404);
    await db.deviceCredential.updateMany({ where: { tenantId, userId: me.id, keyId: first }, data: { revokedAt: new Date() } });
    expect(await may(second)).toBe(false);
  });

  it("lists one's own live installations to choose from, and nobody else's", async () => {
    const { tenantId } = await seedTenant(db, "ek106-installations");
    tenants.push(tenantId);
    const [me, peer, member] = [await person(tenantId, "OWNER"), await person(tenantId, "ADMIN"), await person(tenantId, "MEMBER")];
    const [mine, removed] = [await computer(me), await computer(me)];
    await computer(peer);
    await db.executorCredential.updateMany({ where: { tenantId, computerId: removed.slice("executor:".length) }, data: { revokedAt: new Date() } });
    const [phone, twice, pending] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [deviceId, enrolledAt] of [[phone, new Date()], [twice, new Date()], [twice, new Date()], [pending, null]] as const) {
      await db.deviceCredential.create({ data: { tenantId, userId: me.id, sessionId: randomUUID(), phoneSession: randomUUID(),
        publicKey: "04" + (randomUUID() + randomUUID() + randomUUID() + randomUUID()).replace(/-/g, ""),
        challengeHash: createHash("sha256").update(randomUUID()).digest("hex"), deviceId, keyId: randomUUID(),
        authorizedAt: new Date(), validUntil: new Date(Date.now() + 60_000), enrolledAt } });
    }
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "");
    expect((await call(me, "GET", "/installations")).status).toBe(404);
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    expect((await call(member, "GET", "/installations")).status).toBe(403);
    const { status, body } = await call(me, "GET", "/installations");
    expect(status).toBe(200);
    expect(body.installations.map((i: { applicationId: string }) => i.applicationId).sort()).toEqual([mine, "device:" + phone].sort());
    expect(Object.keys(body.installations[0]).sort()).toEqual(["app", "applicationId", "enrolledAt", "name"]);
  });

  it("counts every live grant, and frees the places of revoked installations", async () => {
    const { tenantId } = await seedTenant(db, "ek106-grants-limit");
    tenants.push(tenantId);
    const me = await person(tenantId, "OWNER");
    const old = await computer(me);
    const current = await computer(me);
    await db.callerModelGrant.createMany({ data: Array.from({ length: 200 }, (_, i) => ({ tenantId, userId: me.id, grantedBy: me.id,
      applicationId: i < 199 ? old : current, operation: "media.generate", provider: "ELEVENLABS", model: "m" + i, voice: "Rachel" })) });
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    const full = await call(me, "POST", "", image(current));
    expect([full.status, full.body.code]).toEqual([409, "CALLER_GRANT_LIMIT"]);
    await db.executorCredential.updateMany({ where: { tenantId, computerId: old.slice("executor:".length) }, data: { revokedAt: new Date() } });
    expect((await call(me, "POST", "", image(current))).status).toBe(201);
    const { grants } = (await call(me, "GET")).body;
    expect(grants.map((g: { applicationId: string }) => g.applicationId)).toEqual([current, current]);
    expect(await db.activityLog.count({ where: { tenantId, action: "caller_grant.revoked" } })).toBe(199);
  });
});
